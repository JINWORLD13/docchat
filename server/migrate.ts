// 이미 돌고 있는 DB에 새 컬럼을 붙인다. 서버가 요청을 받기 전에 한 번 실행한다.
//
// 코드가 컬럼보다 먼저 배포되면 문서 목록과 질문이 전부 실패하므로, 배포하는 사람이
// 순서를 기억하는 대신 서버가 스스로 맞춘다. 여러 번 실행해도 결과가 같은 문장만 둔다.
import { writePool } from "./db.ts";

const STATEMENTS = ["alter table documents add column if not exists allowed_groups text[]"];

export async function migrate(): Promise<void> {
  for (const sql of STATEMENTS) await writePool.query(sql);
}
