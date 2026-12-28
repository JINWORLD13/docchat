// QueryLogger 포트의 DocChat 구현 — query_logs 테이블.
//
// 거절 임계값(SIMILARITY_THRESHOLD) 튜닝은 여기 쌓인 top_similarity를 보고 한다.

import { writePool } from "../db.ts";
import { maskPersonalInfo } from "../mask.ts";
import type { QueryLogger, QueryLogRecord } from "../rag/types.ts";

export const pgQueryLogger: QueryLogger = {
  // 관측 기록을 사용자 응답 경로에서 뺀다. 로그를 기다리느라 사용자 응답이
  // 늦을 이유가 없고, 부하 때 요청당 DB 왕복을 하나 줄인다.
  log(record: QueryLogRecord): void {
    // 로그는 쓰기 풀로. 로그가 몰려도 질문 검색(읽기 풀)은 영향받지 않는다.
    writePool
      .query(
        `insert into query_logs
           (question, answer, refused, top_similarity, prompt_tokens, output_tokens, latency_ms)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          maskPersonalInfo(record.question),
          maskPersonalInfo(record.answer),
          record.refused,
          record.topSimilarity,
          record.promptTokens,
          record.outputTokens,
          record.latencyMs,
        ]
      )
      .catch((e: unknown) => {
        console.error("query_logs insert 실패:", e instanceof Error ? e.message : e);
      });
  },
};

// --- 보관 기간 ---
//
// 질문마다 한 줄씩 쌓이는 유일한 테이블이라 지우는 사람이 없으면 영원히 남는다.
// 임계값을 다시 맞출 때 보는 것은 최근 로그뿐이므로 기간이 지난 줄은 지운다.
// 켜는 순간 쌓여 있던 오래된 줄이 되돌릴 수 없이 지워지므로, 기간을 적어줘야만 돈다.
const RETENTION_DAYS = Number(process.env.QUERY_LOG_RETENTION_DAYS || 0);

export async function cleanupQueryLogs(days: number): Promise<number> {
  const { rowCount } = await writePool.query(
    "delete from query_logs where created_at < now() - ($1::float8 * interval '1 day')",
    [days]
  );
  return rowCount ?? 0;
}

const runCleanup = (): void => {
  cleanupQueryLogs(RETENTION_DAYS).catch((e: unknown) => {
    console.error("query_logs 정리 실패:", e instanceof Error ? e.message : e);
  });
};
// 무료 플랜은 요청이 없으면 잠들어 긴 주기 타이머가 돌 틈이 없다. 켜진 직후에도 한 번 지운다.
// unref()라 이 타이머들이 프로세스 종료를 붙잡지 않는다.
if (RETENTION_DAYS > 0) {
  setTimeout(runCleanup, 60 * 1000).unref();
  setInterval(runCleanup, 6 * 60 * 60 * 1000).unref();
}
