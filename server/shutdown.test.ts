// 종료 절차 테스트.
//
// 진짜 프로세스를 죽이지 않는다. exit을 가짜로 받고, HTTP 서버는 임시 포트에
// 실제로 띄워서 "요청이 끝날 때까지 기다리는가 / 상한에서 끊는가"를 본다.
// 여기서 지키려는 동작은 전부 배포 순간에만 드러나는 것들이라, 테스트가 없으면
// 깨져도 다음 배포 때 사용자가 먼저 안다.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { createShutdown, trackConnections, waitUntil } from "./shutdown.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

// --- 절차(순서·상한·종료 코드) ---

test("단계를 넘겨준 순서대로 실행하고 0으로 종료한다", async () => {
  const order: string[] = [];
  const codes: number[] = [];
  const { shutdown } = createShutdown({
    steps: [
      { name: "a", run: async () => { await sleep(10); order.push("a"); } },
      { name: "b", run: () => { order.push("b"); } },
      { name: "c", run: async () => { order.push("c"); } },
    ],
    hardTimeoutMs: 1000,
    exit: (code) => codes.push(code),
    log: () => {},
  });

  await shutdown("SIGTERM");

  // a가 느려도 b가 먼저 돌면 안 된다 — 요청을 끝내기 전에 DB 풀을 닫는 순서가 된다.
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(codes, [0]);
});

test("한 단계가 실패해도 나머지 단계는 실행하고, 종료 코드는 1이다", async () => {
  const order: string[] = [];
  const codes: number[] = [];
  const { shutdown } = createShutdown({
    steps: [
      { name: "소켓", run: () => { throw new Error("닫기 실패"); } },
      { name: "DB 풀", run: () => { order.push("pool"); } },
    ],
    hardTimeoutMs: 1000,
    exit: (code) => codes.push(code),
    log: () => {},
  });

  await shutdown("SIGTERM");

  assert.deepEqual(order, ["pool"], "앞 단계의 실패가 자원 반납을 막으면 안 된다");
  assert.deepEqual(codes, [1]);
});

test("단계가 상한 안에 끝나지 않으면 기다리지 않고 1로 종료한다", async () => {
  const codes: number[] = [];
  const lines: string[] = [];
  let release: () => void = () => {};
  const stuck = new Promise<void>((r) => { release = r; });

  const { shutdown } = createShutdown({
    steps: [
      { name: "멈춘 단계", run: () => stuck },
      { name: "그 다음", run: () => { lines.push("ran-next"); } },
    ],
    hardTimeoutMs: 40,
    exit: (code) => codes.push(code),
    log: (line) => lines.push(line),
  });

  const running = shutdown("SIGTERM");
  await sleep(90);

  assert.deepEqual(codes, [1], "상한을 넘기면 스스로 끝낸다");
  assert.ok(
    lines.some((l) => l.includes("멈춘 단계")),
    "어느 단계에서 멈췄는지 로그에 남아야 한다"
  );

  // 멈춰 있던 단계가 뒤늦게 풀려도 종료는 한 번뿐이고, 남은 단계는 돌지 않는다.
  release();
  await running;
  assert.deepEqual(codes, [1]);
  assert.ok(!lines.includes("ran-next"));
});

test("정리 도중 신호를 한 번 더 받으면 즉시 1로 종료한다", async () => {
  const codes: number[] = [];
  let release: () => void = () => {};
  const slow = new Promise<void>((r) => { release = r; });

  const { shutdown, isShuttingDown } = createShutdown({
    steps: [{ name: "느린 단계", run: () => slow }],
    hardTimeoutMs: 5000,
    exit: (code) => codes.push(code),
    log: () => {},
  });

  assert.equal(isShuttingDown(), false);
  const first = shutdown("SIGINT");
  assert.equal(isShuttingDown(), true, "시작 즉시 상태 확인이 503을 낼 수 있어야 한다");

  await shutdown("SIGINT");
  assert.deepEqual(codes, [1], "두 번째 Ctrl+C를 정리 절차가 붙잡으면 안 된다");

  release();
  await first;
  assert.deepEqual(codes, [1], "exit은 한 번만 불린다");
});

// --- HTTP 배수 ---

function get(port: number, path: string): Promise<{ res: IncomingMessage; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => resolve({ res, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

test("진행 중인 응답은 끝까지 내보낸 뒤 닫는다", async () => {
  // SSE처럼 헤더를 먼저 보내고 본문을 나눠 쓰는 응답.
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.write("앞");
    setTimeout(() => res.end("뒤"), 80);
  });
  const drainer = trackConnections(server);
  const port = await listen(server);

  const pending = get(port, "/");
  await sleep(20); // 요청이 처리 중인 상태에서 종료를 시작한다

  const result = await drainer.drain(2000);
  const { body } = await pending;

  assert.equal(result, "drained");
  assert.equal(body, "앞뒤", "종료 신호를 받았다고 답변을 중간에 자르면 안 된다");
});

test("종료를 시작하면 새 연결은 받지 않는다", async () => {
  const server = createServer((_req, res) => {
    setTimeout(() => res.end("ok"), 60);
  });
  const drainer = trackConnections(server);
  const port = await listen(server);

  const pending = get(port, "/");
  await sleep(15);
  const draining = drainer.drain(2000);

  await assert.rejects(get(port, "/"), "닫는 중인 서버가 새 요청을 받으면 배수가 끝나지 않는다");

  assert.equal((await pending).body, "ok");
  assert.equal(await draining, "drained");
});

test("유휴 keep-alive 연결이 종료를 붙잡지 않는다", async () => {
  const server = createServer((_req, res) => res.end("ok"));
  const drainer = trackConnections(server);
  const port = await listen(server);

  // 요청을 끝내고도 열려 있는 연결을 만든다(브라우저가 평소에 하는 일).
  const socket = connect(port, "127.0.0.1");
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
  await new Promise<void>((resolve) => socket.once("data", () => resolve()));

  const startedAt = Date.now();
  const result = await drainer.drain(3000);

  assert.equal(result, "drained");
  assert.ok(
    Date.now() - startedAt < 1500,
    "keep-alive 타임아웃(5초)이나 유예 시간까지 기다리면 안 된다"
  );
  socket.destroy();
});

test("종료 시작 뒤에 요청을 끝낸 keep-alive 연결도 곧바로 닫는다", async () => {
  // 위 테스트와 다른 경우다. 종료를 시작한 순간에는 요청을 처리 중이라 "유휴"가
  // 아니었고, 응답을 끝낸 뒤에야 유휴가 된다. close()가 처음에 한 번 훑는 것으로는
  // 못 잡아서, 그대로 두면 keep-alive 타임아웃(5초)이 통째로 종료 시간에 더해진다
  // (직접 재보니 6초가 걸렸다).
  const server = createServer((_req, res) => {
    setTimeout(() => res.end("ok"), 80);
  });
  const drainer = trackConnections(server);
  const port = await listen(server);

  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  let received = "";
  socket.on("data", (d: Buffer) => { received += d.toString(); });
  socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
  await sleep(20);

  const startedAt = Date.now();
  const result = await drainer.drain(4000);

  assert.equal(result, "drained", "끊은 게 아니라 응답을 끝내고 닫혀야 한다");
  assert.ok(received.endsWith("ok"), "응답 본문은 온전히 나갔어야 한다");
  assert.ok(Date.now() - startedAt < 1500, "keep-alive 타임아웃을 기다리면 안 된다");
  socket.destroy();
});

test("유예 시간이 지나도 안 끝나는 응답은 끊고, 핸들러는 close를 받는다", async () => {
  let closed = false;
  // 끝나지 않는 스트림(상류가 멈춘 SSE).
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: 1\n\n");
    // routes/chat.ts는 이 이벤트로 생성을 abort하고 처리 슬롯을 반납한다.
    res.on("close", () => { closed = true; });
  });
  const drainer = trackConnections(server);
  const port = await listen(server);

  const pending = get(port, "/").catch((e: unknown) => e);
  await sleep(20);

  const startedAt = Date.now();
  const result = await drainer.drain(60);

  assert.equal(result, "forced");
  assert.ok(Date.now() - startedAt < 1000, "유예 시간에서 끊어야 한다");
  await pending;
  await sleep(10);
  assert.equal(closed, true, "끊긴 요청의 핸들러가 정리할 기회를 받아야 한다");
});

test("업그레이드된 소켓(WebSocket)도 유예 뒤에는 끊는다", async () => {
  // 업그레이드를 받아주고 아무것도 하지 않는 서버 — 닫기 핸드셰이크에 응답하지
  // 않는 WebSocket 상대와 같은 상황이다. http.Server는 이 소켓을 더 이상
  // "HTTP 연결"로 세지 않아서 closeAllConnections()로는 안 닫힌다.
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n");
  });
  const drainer = trackConnections(server);
  const port = await listen(server);

  const client = connect(port, "127.0.0.1");
  await new Promise<void>((resolve) => client.once("connect", () => resolve()));
  client.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n");
  await new Promise<void>((resolve) => client.once("data", () => resolve()));
  const clientClosed = new Promise<void>((resolve) => client.once("close", () => resolve()));
  client.on("error", () => {}); // 서버가 끊으면 ECONNRESET이 올 수 있다

  const startedAt = Date.now();
  const result = await drainer.drain(60);

  assert.equal(result, "forced");
  assert.ok(Date.now() - startedAt < 1000, "응답 없는 소켓 하나가 종료를 붙잡으면 안 된다");
  await clientClosed;
});

test("listen한 적 없는 서버도 배수가 끝난다(부팅 중 종료)", async () => {
  const server = createServer();
  const drainer = trackConnections(server);
  assert.equal(await drainer.drain(1000), "drained");
});

// --- 백그라운드 작업 대기 ---

test("waitUntil은 조건이 참이 되면 true, 상한을 넘기면 false", async () => {
  let busy = 2;
  const timer = setInterval(() => { busy = Math.max(0, busy - 1); }, 20);
  try {
    assert.equal(await waitUntil(() => busy === 0, 1000, 5), true);
  } finally {
    clearInterval(timer);
  }

  const startedAt = Date.now();
  assert.equal(await waitUntil(() => false, 40, 5), false);
  assert.ok(Date.now() - startedAt < 500);

  // 이미 참이면 한 번도 기다리지 않는다.
  assert.equal(await waitUntil(() => true, 0), true);
});
