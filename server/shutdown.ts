// 우아한 종료(graceful shutdown).
//
// 왜 필요한가: 배포는 결국 "지금 도는 프로세스에 SIGTERM을 보내는 일"이다.
// 핸들러가 없으면 Node는 그 자리에서 죽는다 — 답변을 흘려보내던 SSE는 문장
// 중간에 끊기고, 카카오 콜백으로 보내려던 완답은 사라지고, DB 커넥션은
// 인사도 없이 끊겨 서버 쪽에 유휴 세션으로 남는다. 과부하·장애 대비를 네 겹
// 쌓아둔 서버가 정작 "매번 일어나는 일"인 배포에서 요청을 흘리는 셈이다.
//
// 그래서 종료를 순서가 있는 절차로 만든다:
//   새 연결을 그만 받는다 → 하던 일을 끝낼 시간을 준다 → 자원을 반납한다.
// 각 단계에는 상한이 있다. "끝날 때까지 기다린다"는 종료가 아니라 멈춤이다 —
// 배포 플랫폼은 정해진 시간이 지나면 SIGKILL을 보내고, 그때는 아무것도 정리하지
// 못한다. 우리가 먼저 정한 시간 안에 스스로 끝내는 편이 낫다.
//
// 이 파일은 express·pg·socket.io를 모른다. 단계(무엇을 닫을지)는 index.ts가
// 넘겨주고, 여기는 순서·상한·종료 코드만 책임진다. 그래서 진짜 프로세스를
// 죽이지 않고도 테스트할 수 있다(shutdown.test.ts).

import type { Server as HttpServer } from "node:http";
import type { Socket } from "node:net";

export interface ShutdownStep {
  name: string;
  run: () => unknown;
}

export interface ShutdownOptions {
  // 위에서부터 차례로 실행한다. 순서가 곧 의존 관계다 — 요청을 다 끝내기 전에
  // DB 풀을 닫으면 끝내려던 요청이 DB 오류로 죽는다.
  steps: readonly ShutdownStep[];
  // 전체 절차의 상한. 넘으면 남은 단계를 버리고 종료한다.
  hardTimeoutMs: number;
  // process.exit을 직접 부르지 않고 받는다(테스트에서 가짜를 넣는다).
  exit: (code: number) => void;
  log?: (line: string) => void;
}

export interface Shutdown {
  // 신호 핸들러가 부른다. 절차가 끝나면(또는 상한을 넘으면) exit을 부른다.
  shutdown: (signal: string) => Promise<void>;
  // 종료 절차가 시작됐는가. 상태 확인(/api/health)이 이걸 보고 503을 돌려줘서,
  // 로드밸런서가 이 인스턴스로 새 요청을 보내지 않게 한다.
  isShuttingDown: () => boolean;
}

export function createShutdown(opts: ShutdownOptions): Shutdown {
  const log = opts.log ?? ((line: string): void => console.log(line));
  let started = false;
  let exited = false;

  // exit은 한 번만 부른다. 진짜 process.exit이면 두 번째가 올 일이 없지만,
  // 상한 타이머와 정상 완료가 겹치는 순간을 코드로 막아두는 쪽이 읽기 쉽다.
  const exitOnce = (code: number): void => {
    if (exited) return;
    exited = true;
    opts.exit(code);
  };

  async function shutdown(signal: string): Promise<void> {
    // 두 번째 신호는 "기다리지 않겠다"는 뜻이다. 터미널에서 Ctrl+C를 한 번 더
    // 누른 사람을 정리 절차가 붙잡고 있으면 안 된다.
    if (started) {
      log(`[shutdown] ${signal} 재수신 — 정리를 기다리지 않고 종료합니다`);
      exitOnce(1);
      return;
    }
    started = true;
    log(`[shutdown] ${signal} 수신 — 정리를 시작합니다 (상한 ${opts.hardTimeoutMs}ms)`);

    let current = "";
    const hard = setTimeout(() => {
      // 어느 단계에서 멈췄는지 남긴다. 이 한 줄이 없으면 "가끔 종료가 느리다"의
      // 원인을 다음 배포 때까지 알 수 없다.
      log(`[shutdown] 상한 초과 — "${current}" 단계가 끝나지 않아 강제 종료합니다`);
      exitOnce(1);
    }, opts.hardTimeoutMs);

    let failed = false;
    for (const step of opts.steps) {
      if (exited) break; // 상한을 넘겨 이미 종료를 선언했다
      current = step.name;
      const startedAt = Date.now();
      try {
        await step.run();
        log(`[shutdown] ${step.name} — 완료 (${Date.now() - startedAt}ms)`);
      } catch (e) {
        // 한 단계가 실패해도 나머지는 계속한다. 소켓을 닫다 실패했다고 DB 풀
        // 반납까지 건너뛰면, 실패 하나가 정리 전체를 무효로 만든다.
        failed = true;
        log(`[shutdown] ${step.name} — 실패, 다음 단계로 계속: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    clearTimeout(hard);
    exitOnce(failed ? 1 : 0);
  }

  return { shutdown, isShuttingDown: () => started };
}

// 유휴 keep-alive 연결을 다시 훑는 간격.
const IDLE_SWEEP_MS = 250;

export type DrainResult = "drained" | "forced";

export interface HttpDrainer {
  // 새 연결을 그만 받고, 진행 중인 요청이 끝나기를 graceMs까지 기다린다.
  // 그 안에 다 끝나면 "drained", 남은 연결을 끊어야 했으면 "forced".
  drain: (graceMs: number) => Promise<DrainResult>;
}

// 서버가 받은 연결을 처음부터 기록해 둔다. listen 전에 불러야 한다.
//
// 왜 직접 세는가: http.Server의 closeAllConnections()는 "HTTP 요청을 처리하는
// 연결"만 안다. WebSocket처럼 업그레이드된 소켓은 그 목록에서 빠지는데, 서버의
// 'close'는 그 소켓까지 전부 닫혀야 발생한다. 즉 응답 없는 WebSocket 하나가
// 종료 전체를 붙잡을 수 있다(ws의 닫기 핸드셰이크 대기는 30초다). 강제로 끊을
// 수 있으려면 소켓을 우리가 들고 있어야 한다.
export function trackConnections(server: HttpServer): HttpDrainer {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  function drain(graceMs: number): Promise<DrainResult> {
    return new Promise((resolve) => {
      let forced = false;

      // 요청을 끝낸 keep-alive 연결은 유휴 상태로 남아 다음 요청을 기다린다.
      // 종료 중에는 다음 요청이 올 이유가 없으므로 보이는 대로 닫는다.
      // close() 시점에 한 번만 닫으면 그 뒤에 요청을 끝낸 연결이 keep-alive
      // 타임아웃(기본 5초)만큼 종료를 늦춘다.
      const sweep = setInterval(() => server.closeIdleConnections(), IDLE_SWEEP_MS);

      const force = setTimeout(() => {
        forced = true;
        server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
      }, graceMs);

      // 콜백은 연결이 전부 닫혔을 때 온다. listen한 적 없는 서버에도 온다
      // (오류 인자와 함께) — 부팅 도중에 종료 신호를 받은 경우다.
      server.close(() => {
        clearInterval(sweep);
        clearTimeout(force);
        resolve(forced ? "forced" : "drained");
      });
      server.closeIdleConnections();
    });
  }

  return { drain };
}

// 조건이 참이 될 때까지 기다린다. 상한을 넘기면 false.
//
// HTTP 연결과 무관하게 도는 작업을 기다리는 데 쓴다. 카카오 콜백이 그렇다 —
// 응답은 이미 끝났는데(연결은 닫혔다) 생성은 계속 돌고 있어서, 연결 수만 봐서는
// "다 끝났다"로 읽힌다(routes/kakao.ts). 그 작업이 쥐고 있는 처리 슬롯이 비는지를
// 봐야 한다.
export async function waitUntil(
  done: () => boolean,
  graceMs: number,
  pollMs = 50
): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  while (!done()) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return true;
}
