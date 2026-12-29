// 모의 생성 스트림(LLM_PROVIDER=mock)의 지연·취소 동작.
//
// 이 파일이 고정하는 건 "기다리는 중에도 취소가 바로 먹힌다"는 것이다.
// 생성기는 사용자가 떠나면 멈춰야 하고(rag/engine.ts), 그 약속은 토큰이 흘러나오는
// 사이의 "빈 시간"에도 지켜져야 한다. 지연이 0이면 그 빈 시간이 없어서 약속을
// 어겨도 드러나지 않는다 — 그래서 지연을 켜고 확인한다.
//
// 환경변수는 모듈을 읽는 순간 한 번 정해지므로 import보다 먼저 넣는다.
// node --test는 테스트 파일마다 프로세스를 따로 띄워서 다른 테스트로 새지 않는다.
process.env.LLM_PROVIDER = "mock";
// 150ms: 아래 시간 단언에 양쪽으로 150ms씩 여유가 생기는 값이다. 짧게 잡으면
// 바쁜 CI 머신에서 타이머가 밀릴 때 흔들린다.
process.env.MOCK_CHUNK_DELAY_MS = "150";

import test from "node:test";
import assert from "node:assert/strict";

const { streamAnswer } = await import("./gemini.ts");

test("지연을 주면 조각이 간격을 두고 나온다 (스트리밍 상태가 실제로 생긴다)", async () => {
  const started = Date.now();
  const arrivals: number[] = [];
  let text = "";

  for await (const chunk of await streamAnswer("질문", [])) {
    if (chunk.text) {
      text += chunk.text;
      arrivals.push(Date.now() - started);
    }
  }

  assert.equal(text, "부하 테스트용 모의 응답입니다 [1].");
  assert.equal(arrivals.length, 3);
  // 조각 3개 × 150ms = 450ms. 타이머는 조금 일찍 깰 수 있어 여유를 둔다.
  assert.ok(arrivals[2]! >= 400, `마지막 조각이 너무 빨리 왔다: ${arrivals[2]}ms`);
});

test("기다리는 중에 취소하면 남은 지연을 채우지 않고 바로 끝난다", async () => {
  const controller = new AbortController();
  const stream = await streamAnswer("질문", [], controller.signal);
  const received: string[] = [];

  const started = Date.now();
  await assert.rejects(async () => {
    for await (const chunk of stream) {
      if (chunk.text) received.push(chunk.text);
      // 첫 조각을 받자마자 떠난다 — 다음 조각을 기다리는 150ms 안에 끊긴다.
      controller.abort();
    }
  });

  assert.deepEqual(received, ["부하 "], "취소 뒤에는 조각이 더 나오지 않아야 한다");
  // 첫 조각까지 150ms, 취소는 즉시 → 약 150ms. 남은 지연을 한 번이라도 채웠다면
  // 300ms를 넘는다.
  const took = Date.now() - started;
  assert.ok(took < 300, `취소가 남은 지연을 기다렸다: ${took}ms`);
});

test("이미 취소된 신호로 시작하면 조각을 하나도 내보내지 않는다", async () => {
  const controller = new AbortController();
  controller.abort();
  const stream = await streamAnswer("질문", [], controller.signal);

  let yielded = 0;
  await assert.rejects(async () => {
    for await (const chunk of stream) if (chunk.text) yielded++;
  });
  assert.equal(yielded, 0);
});
