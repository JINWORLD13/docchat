import test from "node:test";
import assert from "node:assert/strict";
import { maskPersonalInfo } from "./mask.ts";

test("연락처·번호를 가린다", () => {
  assert.equal(maskPersonalInfo("메일은 a.b+c@example.co.kr 입니다"), "메일은 [이메일] 입니다");
  assert.equal(maskPersonalInfo("010-1234-5678로 연락"), "[전화번호]로 연락");
  assert.equal(maskPersonalInfo("01012345678"), "[전화번호]");
  assert.equal(maskPersonalInfo("+81 90-1234-5678"), "[전화번호]");
  assert.equal(maskPersonalInfo("900101-1234567"), "[주민번호]");
  assert.equal(maskPersonalInfo("1234-5678-9012-3456"), "[카드번호]");
  assert.equal(maskPersonalInfo("계좌 110-123-456789"), "계좌 [번호]");
});

test("문서 질문에 흔한 숫자는 그대로 둔다", () => {
  for (const s of ["환불은 7일 안에 되나요?", "2026-12-28 공지", "가격 1,250,000원", "버전 3.6.1", "2026년 1월~2027년 3월"]) {
    assert.equal(maskPersonalInfo(s), s);
  }
});

test("빈 값은 그대로", () => {
  assert.equal(maskPersonalInfo(null), null);
  assert.equal(maskPersonalInfo(""), "");
});
