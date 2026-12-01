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
/**
 * "2026-12-31" + n개월. Oracle ADD_MONTHS와 같은 규칙: 말일이거나 그 달에 없는 날이면 결과 달의 말일.
 * 서버가 판매 오픈을 ADD_MONTHS(run_date, -2) + 07:00으로 계산하므로 화면도 같은 식을 써야 하루씩 어긋나지 않는다
 */
export const addMonths = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const lastOf = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate(); // mm은 1~12
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const [ty, tm] = [t.getUTCFullYear(), t.getUTCMonth() + 1];
  const day = d === lastOf(y, m) || d > lastOf(ty, tm) ? lastOf(ty, tm) : d;
  return `${ty}-${String(tm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};
/** 일반 승차권 판매 오픈 시각 (코레일 "출발 2개월 전 오전 7시", RunHorizonScheduler·db/seed/04_regular_run.sql와 같은 식) */
export const saleOpenAt = (ymd) => `${addMonths(ymd, -2)}T07:00:00`;
/** 그 운행일의 표가 지금 열려 있나. now는 서울 LocalDateTime ("2026-12-01T09:00:00") */
export const isSaleOpen = (ymd, now = seoulNowLocal()) => saleOpenAt(ymd) <= now;
/** 지금 고를 수 있는 마지막 운행일 (오늘부터 하루씩 보며 처음 닫힌 날의 전날) */
export const lastOpenDate = (now = seoulNowLocal()) => {
  let d = now.slice(0, 10);
  for (let i = 0; i < 100 && isSaleOpen(addDays(d, 1), now); i++) d = addDays(d, 1);
  return d;
};
const DAYS = '일월화수목금토';
/** "2026-11-20" → "11-20 (금)" */
export const md = (ymd) => `${ymd.slice(5, 10)} (${DAYS[new Date(ymd.slice(0, 10) + 'T00:00:00Z').getUTCDay()]})`;
/** "2026-11-20T09:00:00" → "11-20 09:00" */
export const mdhm = (t) => (t ? `${t.slice(5, 10)} ${t.slice(11, 16)}` : '—');
/** LocalDateTime → <input type="datetime-local"> 값 */
export const toInput = (t) => (t ? t.slice(0, 16) : '');
