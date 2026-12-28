// 이 요청이 볼 수 있는 문서의 범위.
//
// 문서마다 allowed_groups가 있다. 비어 있으면(null) 로그인한 누구나 보는 공개 문서,
// 값이 있으면 그 그룹만 보는 문서다. 지금 있는 그룹은 관리자 하나뿐이고, 관리자인지는
// 문서를 바꿀 때와 같은 토큰으로 가린다(admin.ts).
//
// 목록·상세·질문 검색이 모두 이 함수가 준 범위를 쓴다. 한 곳이라도 따로 정하면
// "목록에는 없는데 물어보면 답해주는" 문서가 생긴다.
import type { Request } from "express";
import { hasAdminAccess } from "./admin.ts";
import type { Scope } from "./rag/types.ts";

export const ADMIN_GROUP = "admin";
// 공개 문서만. 카카오톡처럼 누가 물었는지 확인할 수 없는 경로도 이걸 쓴다.
export const PUBLIC_ONLY: Scope = { groups: [] };

export function scopeOf(req: Request): Scope {
  return hasAdminAccess(req) ? { groups: [ADMIN_GROUP] } : PUBLIC_ONLY;
}

// 업로드·수정 때 받은 visibility 값을 저장할 그룹으로 바꾼다.
// 모르는 값은 undefined — 오타를 조용히 "공개"로 처리하지 않기 위해서다.
export function groupsFor(visibility: unknown): string[] | null | undefined {
  if (visibility === "public") return null;
  if (visibility === "private") return [ADMIN_GROUP];
  return undefined;
}
