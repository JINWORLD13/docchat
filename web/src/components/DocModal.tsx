import { useEffect, useState } from "react";
import { describeFailure, fetchDocument, updateDocument } from "../api";

interface Props {
  docId: number;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

// 문서 열람/수정 팝업.
// 열릴 때 원문을 불러오고, 저장하면 재임베딩까지 서버가 처리한다.
export default function DocModal({ docId, onClose, onSaved }: Props) {
  const [filename, setFilename] = useState("");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(true);
  // 원문을 실제로 받아왔는가. loading이 끝났다는 것과는 다르다 — 불러오기에
  // 실패해도 loading은 끝난다. 예전엔 그 둘을 구분하지 않아서, 실패한 뒤에도
  // 빈 입력창이 열렸다. 거기에 몇 글자 적고 저장하면 그게 문서 전체를 덮어쓴다.
  // 받아온 적 없는 문서는 고칠 수도 없어야 한다.
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoaded(false);
    setError(null);
    fetchDocument(docId)
      .then((doc) => {
        if (!alive) return;
        setFilename(doc.filename);
        setContent(doc.content);
        setLoaded(true);
      })
      .catch((e: unknown) => {
        if (alive) setError(describeFailure(e, "문서를 불러오지 못했습니다."));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [docId]);

  // 저장 중에는 닫지 않는다(ESC·바깥 클릭·× 전부).
  //
  // 닫는다고 저장이 취소되지 않는다 — 요청은 이미 나갔고 서버는 끝까지 처리한다.
  // 그런데 닫고 나서 다른 문서를 열면, 뒤늦게 끝난 저장이 onClose()를 불러 방금
  // 연 창을 닫아 버린다. 결과(성공·실패)도 보여줄 곳이 없어진다. 재임베딩은 몇 초
  // 걸리는 일이라 그 사이에 창을 건드리기 쉽다. 끝날 때까지는 열어 둔다.
  const close = saving ? undefined : onClose;

  // ESC로 닫기
  useEffect(() => {
    if (!close) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  async function handleSave(): Promise<void> {
    if (!loaded || !content.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      await updateDocument(docId, content);
      await onSaved();
      onClose();
    } catch (e) {
      setError(describeFailure(e, "수정에 실패했습니다."));
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={close}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2 title={filename}>{filename || "문서"}</h2>
          <button className="modal-close" onClick={close} disabled={saving} aria-label="닫기">
            ×
          </button>
        </div>

        {loading ? (
          <div className="modal-loading">불러오는 중...</div>
        ) : (
          loaded && (
            <textarea
              className="modal-textarea"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              disabled={saving}
              spellCheck={false}
            />
          )
        )}

        {error && <div className="modal-error">{error}</div>}

        <div className="modal-foot">
          <span className="modal-hint">저장하면 내용을 다시 임베딩해서 검색에 반영합니다.</span>
          <div className="modal-actions">
            <button className="btn-ghost" onClick={close} disabled={saving}>
              닫기
            </button>
            <button
              className="btn-primary"
              onClick={() => void handleSave()}
              disabled={!loaded || saving || !content.trim()}
            >
              {saving ? "저장 중..." : "저장"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
