// 이미 돌고 있는 DB에 새 컬럼·인덱스를 붙인다. 서버가 요청을 받기 전에 한 번 실행한다.
//
// 코드가 컬럼보다 먼저 배포되면 문서 목록과 질문이 전부 실패하므로, 배포하는 사람이
// 순서를 기억하는 대신 서버가 스스로 맞춘다. 여러 번 실행해도 결과가 같은 문장만 둔다.
import { writePool } from "./db.ts";

const STATEMENTS = [
  "alter table documents add column if not exists allowed_groups text[]",
  // 게스트 계정 정리(auth.ts)가 쓰는 축. 이유는 schema.sql의 같은 인덱스 주석에.
  "create index if not exists sessions_user_id_idx on sessions (user_id)",
];

export async function migrate(): Promise<void> {
  for (const sql of STATEMENTS) await writePool.query(sql);
}
