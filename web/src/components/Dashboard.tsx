import { useEffect, useRef, useState } from "react";
import { fetchMetrics, setFault, resetDefense, burst } from "../api";
import type { MetricsResponse } from "../types";

// 부하·장애 대응 실시간 대시보드.
// 버튼으로 상황(트래픽 폭주 / LLM 장애)을 주입하고, 방어 레이어가 어떻게
// 반응하는지 지표와 이벤트 로그로 실시간 관찰한다.

type LogKind = "info" | "ok" | "warn" | "danger";

interface LogEntry {
  id: number;
  t: string;
  text: string;
  kind: LogKind;
}

let logSeq = 0;

// --- 탭을 옮겨도 남아야 하는 것 ---
//
// 이 화면이 보여주는 건 "지금 값"이 아니라 "값이 어떻게 변했는가"다. 그런데 그
// 기록(이벤트 로그)과 비교 기준(직전 스냅샷)이 컴포넌트 안에 있으면 다른 탭을
// 누르는 순간 함께 사라진다. 장애를 주입해둔 채 탭을 옮겼다 오면 서버는 여전히
// 장애 상태인데 화면은 "버튼을 눌러 상황을 주입해보세요"가 된다 — 아무 일도
// 없었던 것과 구분이 안 되는, 이 화면이 가장 하면 안 되는 표시다.
// (지표 자체는 서버에 있으니 폴링이 1초 안에 다시 채운다)
//
// 컴포넌트 바깥에 두는 이유는 언마운트를 견뎌야 하기 때문이고, 그래서 아래
// pushLog는 화면이 없는 동안 도착한 결과(진행 중이던 폭주의 결과 로그)도
// 기록한다 — 돌아오면 그 줄이 로그에 남아 있다.
let logStore: LogEntry[] = [];
let lastMetrics: MetricsResponse | null = null;

function pushLog(text: string, kind: LogKind): LogEntry[] {
  logSeq += 1;
  logStore = [
    { id: logSeq, t: new Date().toLocaleTimeString(), text, kind },
    ...logStore,
  ].slice(0, 30);
  return logStore;
}

// 관측이 끊겼던 구간을 로그에 남길 때 쓰는 문구.
// 같은 줄이 연달아 쌓이지 않게 맨 위와 비교하는 데도 쓴다 — StrictMode는
// 개발 모드에서 effect를 두 번 돌리므로 그냥 넣으면 두 줄이 된다.
const RESUMED = "관측 재개 — 다른 탭에 있는 동안의 변화는 기록되지 않았습니다";

// 폴링 실패를 배너에 넣을 짧은 이유로 바꾼다. 브라우저가 주는 문구는
// 제각각이고 영어라("Failed to fetch", "Load failed") 그대로 보여주지 않는다.
function reasonOf(e: unknown): string {
  if (e instanceof DOMException && e.name === "TimeoutError") return "응답 시간 초과";
  if (e instanceof TypeError) return "네트워크 오류";
  return e instanceof Error ? e.message : "연결 실패";
}

export default function Dashboard() {
  const [m, setM] = useState<MetricsResponse | null>(null);
  const [faultOn, setFaultOn] = useState(false);
  const [log, setLog] = useState<LogEntry[]>(logStore);
  const [busy, setBusy] = useState(false);
  // 서버에 닿지 못하는 상태. null이면 정상.
  const [offline, setOffline] = useState<string | null>(null);
  // 장애 토글 직후 잠깐은 폴링이 버튼 상태를 되돌리지 못하게 막는다.
  // 이미 날아가 있던 요청이 예전 값을 들고 늦게 도착하면 버튼이 깜빡인다.
  const holdFaultUntil = useRef(0);

  function addLog(text: string, kind: LogKind = "info"): void {
    setLog(pushLog(text, kind));
  }

  // 1초마다 metrics 폴링 + 상태 전이 감지
  useEffect(() => {
    // 관측이 멈췄던 구간을 눈에 보이게 표시한다. 이 화면은 "안 보고 있던 사이"와
    // "아무 일도 없었던 사이"를 절대 같게 보여주면 안 된다.
    // lastMetrics가 있다는 건 전에 한 번 관측했다는 뜻이다(= 첫 방문이 아니다).
    if (lastMetrics && logStore[0]?.text !== RESUMED) addLog(RESUMED, "info");

    let alive = true;
    // 화면을 떠나면 날아가 있던 요청도 끊는다(아래 정리 함수).
    const controller = new AbortController();
    // 폴링이 겹치는 걸 막는다. 응답이 1초보다 오래 걸리면 요청이 쌓이고,
    // 늦게 온 응답이 먼저 온 응답을 덮어써 비교 기준(lastMetrics)이 뒤죽박죽이 된다 —
    // 하필 그 상황(서버가 느려진 상황)이 회로 전이를 정확히 봐야 할 때다.
    // (요청이 영영 안 끝나 이 값이 true로 굳는 일은 fetchMetrics의 타임아웃이 막는다)
    //
    // ref가 아니라 이 effect의 지역 변수다. 수명이 "이번 폴링 루프"와 같아야
    // 하기 때문이다 — 컴포넌트에 걸어 두면 StrictMode의 두 번째 effect가 첫 번째
    // (이미 버려진) 루프의 요청이 끝나길 기다리느라 첫 지표가 1초 늦게 뜬다.
    let inFlight = false;
    // 직전 폴링이 실패했는가. 끊김↔복구의 "전이"만 로그에 남기려고 기억한다.
    let down = false;
    // 브라우저 탭이 가려져 폴링을 쉬었는가.
    let paused = false;

    const tick = async (): Promise<void> => {
      if (inFlight) return;
      // 보이지 않는 탭에서는 쉰다. 아무도 안 보는 화면이 1초마다 서버를 두드릴
      // 이유가 없고, 열어 둔 채 잊은 탭 하나가 무료 인스턴스를 밤새 깨워 둔다.
      // 쉬었다는 사실은 돌아왔을 때 로그에 남긴다 — 위의 RESUMED와 같은 이유다.
      if (document.hidden) {
        paused = true;
        return;
      }
      if (paused) {
        paused = false;
        if (logStore[0]?.text !== RESUMED) addLog(RESUMED, "info");
      }
      inFlight = true;
      try {
        const data = await fetchMetrics(controller.signal);
        if (!alive) return;
        // 비교 기준도 컴포넌트 바깥에 있다. 그래서 탭을 옮겨 있는 동안 회로가
        // 열렸다면, 돌아온 뒤 첫 폴링이 그 전이를 잡아낸다 (시각은 돌아온 시각).
        const p = lastMetrics;
        if (p && !p.breaker.open && data.breaker.open) {
          addLog("Circuit Breaker 열림 — LLM 연속 실패 감지", "danger");
        }
        if (p && p.breaker.open && !data.breaker.open) {
          addLog("Circuit Breaker 닫힘 — 정상 복구", "ok");
        }
        // 로컬 생성 회로. 이전 지표에 필드가 없을 수 있다(서버가 구버전으로
        // 도는 동안 받은 스냅샷) — 그때는 전이를 판단하지 않는다.
        if (p?.localBreaker && data.localBreaker) {
          if (!p.localBreaker.open && data.localBreaker.open) {
            addLog("로컬 생성 회로 열림 — 질문이 보루(Gemini)로 갑니다", "danger");
          }
          if (p.localBreaker.open && !data.localBreaker.open) {
            addLog("로컬 생성 회로 닫힘 — 온디바이스 복구", "ok");
          }
        }
        lastMetrics = data;
        setM(data);
        if (Date.now() >= holdFaultUntil.current) setFaultOn(data.faults.llmFail);
        // 로그는 상태 갱신 함수 밖에서 남긴다. 예전엔 setOffline((was) => …)
        // 안에서 addLog를 불렀는데, 갱신 함수는 순수해야 한다 — React는 개발
        // 모드에서 그걸 두 번 불러 확인하므로 "연결 복구"가 두 줄씩 찍혔다.
        if (down) {
          down = false;
          addLog("서버 연결 복구", "ok");
        }
        setOffline(null);
      } catch (e) {
        if (!alive) return;
        // 예전엔 여기서 조용히 삼켰다. 그러면 "서버가 죽었다"와 "모든 지표가
        // 0이라 완벽히 건강하다"가 화면에서 똑같이 보인다 — 신뢰성 대시보드가
        // 유일하게 헷갈리면 안 되는 두 상태다.
        if (!down) {
          down = true;
          addLog("서버에 연결하지 못했습니다 — 지표는 마지막 값입니다", "danger");
        }
        setOffline(reasonOf(e));
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const id = setInterval(() => void tick(), 1000);
    return () => {
      alive = false;
      controller.abort();
      clearInterval(id);
    };
  }, []);

  async function handleBurst(n: number): Promise<void> {
    setBusy(true);
    addLog(`트래픽 폭주 주입: 한 번에 ${n}발`, "warn");
    try {
      const r = await burst(n);
      const parts = [`정상 ${r.ok}`, `429거절 ${r.rejected}`];
      if (r.degraded) parts.push(`degraded ${r.degraded}`);
      if (r.refused) parts.push(`문서없음 ${r.refused}`);
      // 실패 건수를 반드시 보여준다. 예전엔 집계만 하고 화면에 안 띄워서,
      // 서버가 죽어 20건이 전부 실패해도 초록색으로 "정상 0, 429거절 0"이
      // 찍혔다 — 아무것도 안 됐는데 성공을 보고하는 셈이었다.
      if (r.error) parts.push(`실패 ${r.error}`);
      const kind: LogKind = r.error ? "danger" : r.rejected ? "warn" : "ok";
      addLog(`결과 → ${parts.join(", ")}`, kind);
    } finally {
      setBusy(false);
    }
  }

  async function toggleFault(): Promise<void> {
    const next = !faultOn;
    try {
      await setFault(next);
    } catch (e) {
      addLog(e instanceof Error ? e.message : "장애 주입에 실패했습니다.", "danger");
      return;
    }
    holdFaultUntil.current = Date.now() + 1500;
    setFaultOn(next);
    addLog(
      next ? "LLM 장애 주입 ON — 생성이 실패하기 시작" : "LLM 장애 해제",
      next ? "danger" : "ok"
    );
  }

  async function handleReset(): Promise<void> {
    try {
      await resetDefense();
    } catch (e) {
      addLog(e instanceof Error ? e.message : "리셋에 실패했습니다.", "danger");
      return;
    }
    holdFaultUntil.current = Date.now() + 1500;
    setFaultOn(false);
    addLog("리셋 — 장애 해제 + 회로 초기화", "info");
  }

  const rl = m?.rateLimit;
  const ad = m?.admission;
  const br = m?.breaker;
  const eb = m?.embedBreaker;
  const lb = m?.localBreaker;
  const rt = m?.realtime;

  // 회로 셋 중 하나라도 열렸나 / 복구를 확인하는 중인가.
  // 두 상태를 나눠 두는 이유: 열림은 위험(빨강)이지만 반열림은 회복 중이라
  // 색은 다르되 "조용함"으로 보여선 안 된다.
  const anyOpen = (br?.open ?? false) || (eb?.open ?? false) || (lb?.open ?? false);
  const anyProbing = (br?.probing ?? false) || (eb?.probing ?? false) || (lb?.probing ?? false);

  return (
    <div className="dash">
      <div className="dash-head">
        <h2>부하·장애 대응 대시보드</h2>
        <p>상황을 주입하고, 방어 레이어가 반응하는 걸 실시간으로 관찰합니다.</p>
      </div>

      {offline && (
        <div className="dash-offline">
          서버에 연결하지 못했습니다 ({offline}). 아래 지표는 마지막으로 받은 값입니다.
        </div>
      )}

      <div className="dash-controls">
        <button onClick={() => void handleBurst(20)} disabled={busy}>
          {busy ? "주입 중..." : "트래픽 폭주 (동시 20)"}
        </button>
        <button className={faultOn ? "danger-btn" : ""} onClick={() => void toggleFault()}>
          LLM 장애 {faultOn ? "ON" : "OFF"}
        </button>
        <button onClick={() => void handleReset()}>리셋</button>
      </div>

      <div className="layers">
        <Layer
          name="Rate Limiter"
          // HTTP 질문과 채팅 메시지가 같은 Token Bucket 구현을 쓴다
          // (server/tokenbucket.ts). 값만 다르다.
          sub="사용자별 요청 제한 (HTTP · 소켓 공용)"
          active={(rl?.rejected ?? 0) > 0 || (rt?.messagesRejected ?? 0) > 0}
          stat={
            `누적 거절 ${rl?.rejected ?? 0}` +
            ((rt?.messagesRejected ?? 0) > 0 ? ` · 채팅 도배 ${rt?.messagesRejected}` : "")
          }
        />
        <Arrow />
        <Layer
          name="Admission Control"
          sub="동시 처리 상한 + 대기 데드라인"
          active={(ad?.queued ?? 0) > 0}
          stat={
            `처리중 ${ad?.inFlight ?? 0}/${ad?.maxInFlight ?? "-"} · 대기 ${ad?.queued ?? 0}` +
            // 큐가 꽉 차 즉시 튕긴 것과, 기다리다 데드라인에 포기한 것을 구분해 보여준다.
            // 둘은 원인이 다르다 — 전자는 지속 과부하, 후자는 처리가 느려졌다는 신호.
            ((ad?.rejected ?? 0) > 0 ? ` · 거절 ${ad?.rejected}` : "") +
            ((ad?.timedOut ?? 0) > 0 ? ` · 대기포기 ${ad?.timedOut}` : "")
          }
        />
        <Arrow />
        <Layer
          name="Bulkhead"
          // 채팅 이미지를 붙이면서 풀이 셋이 됐다. 사진이 많은 방 하나가
          // 질문 응답용 읽기 풀을 굶기지 않는지 여기서 확인한다.
          sub="읽기 / 쓰기 / 미디어 풀 격리"
          active={
            (m?.writePool.waiting ?? 0) > 0 ||
            (m?.readPool.waiting ?? 0) > 0 ||
            (m?.mediaPool.waiting ?? 0) > 0
          }
          stat={
            `읽기 대기 ${m?.readPool.waiting ?? 0} · 쓰기 대기 ${m?.writePool.waiting ?? 0}` +
            ` · 미디어 대기 ${m?.mediaPool.waiting ?? 0}`
          }
        />
        <Arrow />
        <Layer
          name="Circuit Breaker"
          // 회로가 둘인 이유: 질문 경로가 외부로 나가는 지점이 둘이다(임베딩·생성).
          // 예전엔 생성만 감싸고 있어서, 임베딩 API가 죽으면 회로가 영영 안 열린 채
          // 요청마다 재시도를 다 소진하고 실패했다. 화면에도 "닫힘"으로만 보였다.
          sub="외부 API·로컬 모델 장애 자동 차단 (임베딩 · 생성 · 로컬)"
          // 반열림도 "발동 중"으로 센다. 그 구간에는 시험 한 건만 통과하고
          // 나머지는 계속 막히므로, 화면이 조용하면 실제와 다른 말을 하는 셈이다.
          active={anyOpen || anyProbing}
          danger={anyOpen}
          stat={
            (br?.open
              ? `생성 열림 · ${Math.ceil(br.reopensInMs / 1000)}s 후 재시도`
              : br?.probing
                ? `생성 반열림 · 복구 확인 중(시험 1건만 통과)`
                : `생성 닫힘 · 연속실패 ${br?.consecutiveFailures ?? 0}`) +
            (eb?.open
              ? ` · 임베딩 열림 · ${Math.ceil(eb.reopensInMs / 1000)}s`
              : eb?.probing
                ? ` · 임베딩 반열림`
                : (eb?.consecutiveFailures ?? 0) > 0
                  ? ` · 임베딩 실패 ${eb?.consecutiveFailures}`
                  : "") +
            // 로컬 회로는 체인에 ollama를 넣었을 때만 움직인다. 깨끗할 때는
            // 표시하지 않는다 — 안 쓰는 기능의 지표로 줄을 채울 이유가 없다.
            (lb?.open
              ? ` · 로컬 열림(보루로 폴백) · ${Math.ceil(lb.reopensInMs / 1000)}s`
              : lb?.probing
                ? ` · 로컬 반열림`
                : (lb?.consecutiveFailures ?? 0) > 0
                  ? ` · 로컬 실패 ${lb?.consecutiveFailures}`
                  : "")
          }
        />
      </div>

      <div className="metrics-grid">
        <Metric label="캐시 적중률" value={m ? `${Math.round(m.cache.hitRate * 100)}%` : "-"} />
        <Metric
          label="읽기 풀 대기"
          value={m?.readPool.waiting ?? "-"}
          warn={(m?.readPool.waiting ?? 0) > 0}
        />
        <Metric label="처리 중 / 상한" value={ad ? `${ad.inFlight} / ${ad.maxInFlight}` : "-"} />
        <Metric
          label="회로 상태"
          value={br?.open ? "열림" : br?.probing ? "반열림" : "닫힘"}
          warn={br?.open || br?.probing}
        />
        <Metric
          label="실시간 채팅 접속"
          value={rt ? `${rt.rooms}방 · ${rt.users}명` : "-"}
        />
      </div>

      <div className="event-log">
        <div className="event-log-title">이벤트 로그</div>
        {log.length === 0 && <div className="event-empty">버튼을 눌러 상황을 주입해보세요.</div>}
        {log.map((e) => (
          <div key={e.id} className={`event ${e.kind}`}>
            <span className="event-time">{e.t}</span>
            {e.text}
          </div>
        ))}
      </div>
    </div>
  );
}

interface LayerProps {
  name: string;
  sub: string;
  active: boolean;
  danger?: boolean;
  stat: string;
}

function Layer({ name, sub, active, danger, stat }: LayerProps) {
  const cls = ["layer", active ? (danger ? "layer-danger" : "layer-active") : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cls}>
      <div className="layer-name">{name}</div>
      <div className="layer-sub">{sub}</div>
      <div className="layer-stat">{stat}</div>
    </div>
  );
}

function Arrow() {
  return <div className="layer-arrow">↓</div>;
}

function Metric({
  label,
  value,
  warn,
}: {
  label: string;
  value: string | number;
  warn?: boolean;
}) {
  return (
    <div className={`metric ${warn ? "metric-warn" : ""}`}>
      <div className="metric-value">{value}</div>
      <div className="metric-label">{label}</div>
    </div>
  );
}
