/**
 * 대기열 다시 보기 계산 (queue_log → "시각 t에 줄이 어땠나"). 화면(QueueReplay.jsx)과 분리해 단위 테스트한다.
 *
 * 서버(GET /api/v1/admin/queue-log/runs/{runId})는 진입마다 배열 한 줄을 준다:
 *   [entered, penaltyMs, riskScore, initialRank, adjustedRank, admitted, left, reason, memberId, ticketNo]
 *   시각은 첫 진입(t0) 기준 ms, reason: W 대기 중 · A 입장 · L 이탈 · T 시간 초과 · R 중복 거절
 *
 * Redis 대기열은 정렬 점수 = 진입 시각 + penalty_ms 로 줄을 세운다. 같은 점수면 번호표(진입 순서)가 앞.
 * 그래서 t에 줄에 있던 사람(진입 ≤ t < 끝)을 점수로 정렬하면 그때의 순번이 그대로 나온다.
 */

export const BANDS = [
  { key: 'n', label: '위험 점수 0~29', min: 0 },
  { key: 'm', label: '30~69', min: 30 },
  { key: 'h', label: '70 이상', min: 70 },
];

export const band = (risk) => (risk == null || risk < 30 ? 'n' : risk < 70 ? 'm' : 'h');

/** 서버 응답 → 재생용 구조. 끝 시각을 모르는 대기 중(W)은 끝까지 줄에 있는 것으로 둔다 */
export function build(tl) {
  const ttlMs = (tl.entryTtlSec || 3600) * 1000;
  const entries = [];
  const rejected = [];
  let last = 0;
  for (const r of tl.rows || []) {
    const [e, penalty, risk, init, adj, adm, left, reason, member, ticket] = r;
    if (reason === 'R') {
      rejected.push(e);
      last = Math.max(last, e);
      continue;
    }
    let end = Infinity;
    if (reason === 'A' && adm != null) end = adm;
    else if (reason === 'L') end = left ?? e + 1000; // left_at이 없던 옛 기록: 바로 나간 것으로
    else if (reason === 'T') end = e + ttlMs;
    last = Math.max(last, e, Number.isFinite(end) && reason !== 'T' ? end : e);
    entries.push({
      e, end, reason, risk, band: band(risk),
      score: e + (penalty || 0),
      penalty: penalty || 0,
      push: init != null && adj != null ? adj - init : null,
      adm: reason === 'A' ? adm : null,
      member, ticket,
      id: `${member}:${ticket}`,
    });
  }
  const span = Math.max(1000, last + 2000);
  const admits = entries.filter((x) => x.adm != null).map((x) => x.adm).sort((a, b) => a - b);
  const lefts = entries.filter((x) => x.reason === 'L').map((x) => x.end).sort((a, b) => a - b);
  const timeouts = entries.filter((x) => x.reason === 'T').map((x) => x.end).sort((a, b) => a - b);
  rejected.sort((a, b) => a - b);
  return { t0: tl.t0, span, entries, admits, lefts, timeouts, rejected, truncated: !!tl.truncated, total: entries.length };
}

/** 정렬된 배열에서 v 이하 개수 */
export function countLe(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 시각 t의 줄. line은 앞에서부터 max명 (순번 = 배열 위치 + 1), waiting은 전체 인원.
 * rate는 최근 5초 동안의 초당 입장 수.
 */
export function stateAt(m, t, max = 300) {
  const waiting = [];
  for (const x of m.entries) {
    if (x.e <= t && t < x.end) waiting.push(x);
  }
  waiting.sort((a, b) => a.score - b.score || a.ticket - b.ticket);
  const admitted = countLe(m.admits, t);
  return {
    line: waiting.slice(0, max),
    waiting: waiting.length,
    admitted,
    left: countLe(m.lefts, t),
    timeouts: countLe(m.timeouts, t),
    rejected: countLe(m.rejected, t),
    rate: (admitted - countLe(m.admits, t - 5000)) / 5,
    pushed: waiting.filter((x) => x.band !== 'n').length,
  };
}

/** 위쪽 그래프: 칸마다 줄 인원(칸 끝 시각)과 그 칸의 입장 수 */
export function series(m, bins = 240) {
  const step = m.span / bins;
  const out = [];
  // 진입·끝을 시각순 사건으로 훑어 칸마다 줄 인원을 O(n log n)에 센다
  const starts = m.entries.map((x) => x.e).sort((a, b) => a - b);
  const ends = m.entries.map((x) => x.end).filter(Number.isFinite).sort((a, b) => a - b);
  for (let i = 0; i < bins; i++) {
    const t = (i + 1) * step;
    const waiting = countLe(starts, t) - countLe(ends, t);
    const admitted = countLe(m.admits, t) - countLe(m.admits, t - step);
    out.push({ t, waiting, admitted });
  }
  return out;
}

/** 위험 점수대별 요약 (불러온 구간 전체): 인원, 평균 밀린 칸, 입장한 사람의 평균 대기 */
export function summary(m) {
  return BANDS.map((b) => {
    const xs = m.entries.filter((x) => x.band === b.key);
    const pushes = xs.filter((x) => x.push != null).map((x) => x.push);
    const waits = xs.filter((x) => x.adm != null).map((x) => x.adm - x.e);
    const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
    return { ...b, n: xs.length, push: avg(pushes), waitMs: avg(waits), admitted: waits.length };
  });
}

/** 전체를 약 1분에 보는 배속을 고른다 (보기에서 가장 가까운 큰 값) */
export const SPEEDS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120];
export function defaultSpeed(spanMs) {
  const want = spanMs / 60_000;
  return SPEEDS.find((s) => s >= want) ?? SPEEDS[SPEEDS.length - 1];
}

/** 0:42, 12:05, 1:02:03 */
export function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60));
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}
