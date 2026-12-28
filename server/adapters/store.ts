// VectorStore 포트의 DocChat 구현 — Postgres + pgvector.
//
// 코어에서 SQL을 들어낸 자리다. 저장소를 Qdrant나 사내 검색엔진으로 바꾸는
// 일이 이 파일 하나를 갈아끼우는 일이 된다.

import { readPool } from "../db.ts";
import type { RetrievedChunk, Scope, VectorStore } from "../rag/types.ts";

export const pgVectorStore: VectorStore = {
  async search(vector: number[], k: number, scope: Scope): Promise<RetrievedChunk[]> {
    // 권한은 검색 후보를 고르는 이 쿼리에서 거른다. 결과를 받은 뒤에 빼거나 모델에게
    // "말하지 마"라고 부탁하는 방식은 이미 문서 내용이 새어 나간 다음이다.
    // groups가 null이면 전부, 아니면 공개 문서(allowed_groups is null)와 내 그룹 문서만.
    // <=>는 pgvector의 코사인 거리 연산자. 거리가 작을수록 비슷하다.
    // 읽기 풀 사용 — 이 경로가 사수 대상(질문 응답)이라 쓰기와 격리한다.
    const { rows } = await readPool.query<RetrievedChunk>(
      `select c.content, d.filename,
              1 - (c.embedding <=> $1::vector) as similarity
         from chunks c
         join documents d on d.id = c.document_id
        where $3::text[] is null
           or d.allowed_groups is null
           or d.allowed_groups && $3::text[]
        order by c.embedding <=> $1::vector
        limit $2`,
      [JSON.stringify(vector), k, scope.groups]
    );

    return rows;
  },
};
