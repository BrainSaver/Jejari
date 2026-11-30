// 서버 시각은 시간대 없는 LocalDateTime이고 Asia/Seoul 고정이다 (concurrency.md §0.7).
// 화면은 브라우저 시간대와 관계없이 서울 기준으로 읽고 쓴다.
const TZ = 'Asia/Seoul';

/** "2026-11-17T16:17:51.123" (서울) → epoch ms */
export const seoulMs = (local) => Date.parse(local.slice(0, 23) + '+09:00');
/** Date → "16:17:51" (서울) */
export const seoulTime = (d) => d.toLocaleTimeString('en-GB', { timeZone: TZ });
/** 오늘 날짜 "2026-11-17" (서울) */
export const seoulToday = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
/** 지금 시각 "16:17" (서울) */
export const seoulHm = () => new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
/** 지금 "2026-11-17T16:17:51" (서울, 시간대 없는 LocalDateTime 모양) */
export const seoulNowLocal = () => `${seoulToday()}T${seoulTime(new Date())}`;
/**
 * 서버 시각을 서울 LocalDateTime 모양("2026-11-30T10:22:57")으로. 대부분은 이미 그 모양이지만 Instant로 내려오는 값
 * (케이스 openedAt, 모델 trainedAt 등)은 "…Z"(UTC)라 그대로 잘라 쓰면 9시간 이르게 보였다 (2026-11-30 E2E에서 발견)
 */
export const seoulLocal = (t) => {
  if (!t || !/(Z|[+-]\d{2}:?\d{2})$/.test(t)) return t;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? t : new Date(ms).toLocaleString('sv-SE', { timeZone: TZ }).replace(' ', 'T');
};
/** "2026-11-17" + n일 */
export const addDays = (ymd, n) => {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const DAYS = '일월화수목금토';
/** "2026-11-20" → "11-20 (금)" */
export const md = (ymd) => `${ymd.slice(5, 10)} (${DAYS[new Date(ymd.slice(0, 10) + 'T00:00:00Z').getUTCDay()]})`;
/** "2026-11-20T09:00:00" → "11-20 09:00" */
export const mdhm = (t) => (t ? `${t.slice(5, 10)} ${t.slice(11, 16)}` : '—');
/** LocalDateTime → <input type="datetime-local"> 값 */
export const toInput = (t) => (t ? t.slice(0, 16) : '');
