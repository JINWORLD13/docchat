// 조립(composition root) — RAG 코어가 어떤 부품으로 돌지 정하는 유일한 곳.
//
// 원래 routes/chat.ts 안에 있었는데, 전송이 둘(웹 SSE, 카카오톡 스킬)이 되면서
// 뺐다. 각 전송이 자기 엔진을 따로 조립하면 "웹은 로컬 우선인데 카카오는
// Gemini만"처럼 조용히 어긋난 두 시스템이 된다. 어느 전송으로 들어와도
// 같은 정책·같은 부품으로 도는 게 이 앱의 정체성이라 조립은 한 번만 한다.
//
// 임베딩 모델을 바꾸거나(EMBEDDER) 생성기를 로컬 우선으로 돌리는 것도
// (GENERATORS) 여기 닿는 env 스위치를 고치는 일이 된다. 리랭커를 끼우는 것도
// 마찬가지로 이 목록을 고치는 일이다.

import { createRagEngine } from "./rag/engine.ts";
import { queryEmbedder } from "./adapters/embedder.ts";
import { pgVectorStore } from "./adapters/store.ts";
import { geminiGenerator, ollamaGenerator, withFallback } from "./adapters/generator.ts";
import { pgQueryLogger } from "./adapters/logger.ts";
import type { AnswerGenerator } from "./types.ts";

// 생성기 체인. GENERATORS="ollama,gemini"처럼 적으면 앞에서부터 시도하고,
// 앞이 (첫 토큰 전에) 실패하면 다음으로 넘어간다 — 온디바이스 우선, 클라우드는
// 최후의 보루라는 구성이 env 한 줄이 된다. 기본은 gemini 하나(지금까지와 동일).
//
// LLM_PROVIDER=mock(부하 테스트)이면 체인을 무시하고 gemini 어댑터만 쓴다 —
// 그 안의 mock 분기가 가짜 스트림을 돌려주므로 Ollama 없는 환경에서도 돈다.
// (임베딩 공급자는 여기가 아니라 embedding.ts가 고른다. 생성과 달리 임베딩은
//  문서와 질문이 같은 모델이어야 해서 체인이 아니라 고정 스위치다.)
const GENERATORS: Record<string, AnswerGenerator> = {
  gemini: geminiGenerator,
  ollama: ollamaGenerator,
};

function generatorFromEnv(): AnswerGenerator {
  const spec = process.env.LLM_PROVIDER === "mock" ? "gemini" : process.env.GENERATORS || "gemini";
  const chain = spec.split(",").map((name) => {
    const found = GENERATORS[name.trim()];
    // 오타는 기동 시점에 죽인다. 조용히 빼고 돌면 "로컬로 돈다"고 믿는 동안
    // 질문이 전부 클라우드로 나간다 (embedding.ts와 같은 기준).
    if (!found) throw new Error(`GENERATORS에 모르는 공급자: ${name} (gemini | ollama)`);
    return found;
  });
  // 오른쪽부터 접는다: [a, b, c] → a 실패 시 b, b 실패 시 c.
  return chain.reduceRight((backup, primary) => withFallback(primary, backup));
}

export const engine = createRagEngine({
  embedder: queryEmbedder,
  store: pgVectorStore,
  generator: generatorFromEnv(),
  logger: pgQueryLogger,
  policy: { threshold: Number(process.env.SIMILARITY_THRESHOLD || 0.62) },
});
