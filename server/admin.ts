// 관리자(장애 주입) 엔드포인트 보호.
//
// 문제: /api/admin/fault 는 LLM을 고의로 실패시키는 스위치다. 로컬 데모에서는
// 편리하지만, 배포된 서버에 그대로 열려 있으면 누구나 서비스를 망가뜨릴 수 있다.
// 데모용 기능 하나가 프로덕션의 구멍이 되는 전형적인 경우다.
//
// 결정: "기본적으로 안전하게(secure by default)" 두 단계로 막는다.
// - ADMIN_TOKEN이 설정돼 있으면: 토큰이 일치해야만 통과 (배포 환경)
// - 설정돼 있지 않으면: 루프백(localhost)에서 온 요청만 통과 (로컬 데모)
// 그래서 로컬에서는 아무 설정 없이 데모가 그대로 돌고, 배포하면 토큰 없이는
// 외부에서 건드릴 수 없다. 설정을 깜빡해도 열린 채로 노출되지 않는 게 핵심이다.

import { timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler } from "express";

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";

// 비밀값 비교. 길이가 다르면 timingSafeEqual이 예외를 던지므로 먼저 거른다.
// 비교 자체는 타이밍 공격을 막기 위해 상수 시간 비교를 쓴다(===는 처음 다른
// 글자에서 멈추므로, 걸린 시간이 "앞에서 몇 글자가 맞았는지"를 흘린다).
// 토큰을 맞춰 보는 곳은 전부 이 함수를 쓴다 — 카카오 스킬 URL의 토큰도 같다
// (routes/kakao.ts). 한 곳만 ===로 남으면 그 한 곳이 기준이 된다.
export function secretEquals(given: string, secret: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function tokenMatches(given: string | undefined): boolean {
  return secretEquals(given || "", ADMIN_TOKEN);
}

// 실제 TCP 피어 주소를 본다.
// req.ip는 trust proxy가 켜져 있으면 X-Forwarded-For를 따르는데, 그 헤더는
// 클라이언트가 마음대로 넣을 수 있어 인증 판단에 쓰면 안 된다.
function isLoopback(req: Request): boolean {
  const addr = req.socket.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

// 관리자 권한이 있는 요청인가. 막지 않고 묻기만 한다(문서 열람 범위 — scope.ts).
export function hasAdminAccess(req: Request): boolean {
  return ADMIN_TOKEN ? tokenMatches(req.get("x-admin-token")) : isLoopback(req);
}

// 위 두 단계를 그대로 쓰되 거절 문구만 용도에 맞게 바꾼다.
// 문구가 중요한 이유는, 막혔을 때 무엇을 해야 하는지가 화면에 그대로 뜨기 때문이다.
// 토큰이 틀렸을 때 401이 아니라 403인 이유:
//
// 401은 이 API에서 딱 한 가지 뜻으로 쓴다 — "세션이 없다"(auth.ts의 requireLogin).
// 프런트가 그 코드를 보고 로그인 화면으로 돌아가기 때문에, 다른 이유로도 401을
// 내보내면 관리자 토큰을 잘못 넣은 사람이 멀쩡한 세션째로 로그아웃당한다.
// 여기서 막히는 건 신원이 아니라 권한이고(문서 변경 경로는 이미 requireLogin을
// 지나온 뒤다), 그건 403이 맞다. 아래 루프백 거절이 원래 403인 것과도 맞춰진다.
function protect(what: string): RequestHandler {
  return (req, res, next) => {
    if (ADMIN_TOKEN) {
      if (!tokenMatches(req.get("x-admin-token"))) {
        res.status(403).json({ error: `${what}에는 관리자 토큰이 필요합니다.` });
        return;
      }
      next();
      return;
    }

    if (!isLoopback(req)) {
      res.status(403).json({
        error: `${what}은(는) 로컬에서만 할 수 있습니다. 원격에서 쓰려면 ADMIN_TOKEN을 설정하세요.`,
      });
      return;
    }
    next();
  };
}

export const requireAdmin = protect("관리자 기능");

// 문서 추가·수정·삭제 보호.
//
// 읽기는 열어두고 쓰기만 막는 이유: 이 엔드포인트들은 열려 있으면 단순히
// 데이터가 바뀌는 정도가 아니다. DELETE 한 번이면 코퍼스 전체가 사라지고,
// POST 한 번이 임베딩 API를 최대 30회 호출하며 쓰기 풀(max 5) 커넥션을
// 300번의 insert 동안 붙잡는다. 그 쓰기 풀은 질문 로그가 쓰는 곳이라,
// 방어 레이어가 지키겠다고 한 경로를 업로드 몇 번으로 무너뜨릴 수 있었다.
//
// 관리자 스위치와 같은 규칙을 쓴다 — 로컬 데모는 설정 없이 그대로 돌고,
// 배포하면 토큰 없이는 아무것도 못 바꾼다.
export const requireWriteAccess = protect("문서 변경");

export function adminMode(): "token" | "loopback-only" {
  return ADMIN_TOKEN ? "token" : "loopback-only";
}
