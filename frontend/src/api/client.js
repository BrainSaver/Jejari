// 백엔드 호출은 전부 여기를 거친다.
//
// - 액세스 토큰은 메모리에만 둔다 (localStorage에 두면 XSS 한 번에 털린다).
//   새로고침하면 사라지므로 refresh()로 다시 받는다. 리프레시 토큰은 httpOnly 쿠키(jejari_rt)라 JS가 못 읽고,
//   브라우저가 /api/v1/auth/** 요청에만 알아서 붙인다.
// - 401이 오면 한 번만 재발급을 시도하고 같은 요청을 다시 보낸다. 동시에 여러 요청이 401을 받아도 재발급은 한 번만.
// - 요청마다 상태·걸린 시간·X-Trace-Id를 기록한다. 관리자 화면이 이 기록을 그대로 보여 준다
//   (traceId로 서버 로그를 바로 찾을 수 있게).

let accessToken = null;
let refreshing = null;
const authListeners = new Set();

/** 서버 오류 응답 {code, message, traceId}를 담는다 */
export class ApiError extends Error {
  constructor(status, body, traceId, retryAfter = null) {
    super(body?.message || `요청이 실패했어요 (${status})`);
    this.status = status;
    this.retryAfter = retryAfter; // 서버가 Retry-After로 알려 준 "몇 초 뒤 다시" (로그인 대기실이 가득 찼을 때 등)
    this.code = body?.code || 'HTTP_' + status;
    this.traceId = body?.traceId || traceId || null;
  }
}

// ------------------------------------------------------------ 요청 기록 (관리자 화면의 "요청 기록" 표)

const LOG_MAX = 30;
let log = [];
const logListeners = new Set();

function record(entry) {
  log = [entry, ...log].slice(0, LOG_MAX);
  logListeners.forEach((f) => f(log));
}

export function subscribeRequestLog(fn) {
  logListeners.add(fn);
  fn(log);
  return () => logListeners.delete(fn);
}

// ------------------------------------------------------------ 토큰

/** 토큰 안의 값 (서명 검증은 서버가 한다. 화면은 이름·권한 표시에만 쓴다) */
export function tokenClaims() {
  if (!accessToken) return null;
  try {
    const b64 = accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(b64))));
  } catch {
    return null;
  }
}

/**
 * 지금 액세스 토큰 (만료 30초 전이면 먼저 재발급). 이 파일의 요청 함수를 거치지 않는 화면에서만 쓴다
 * (관리자 API 문서 화면의 Swagger UI가 관리자 API를 부를 때). 없으면 null
 */
export async function currentAccessToken() {
  const exp = tokenClaims()?.exp;
  if (!accessToken || (exp && exp * 1000 - Date.now() < 30_000)) await refresh();
  return accessToken;
}

export function subscribeAuth(fn) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}

function setToken(token) {
  accessToken = token;
  authListeners.forEach((f) => f(tokenClaims()));
}

/** 리프레시 쿠키로 액세스 토큰을 다시 받는다. 성공하면 true */
export function refresh() {
  if (!refreshing) {
    // 관리자 화면은 관리자 쿠키(jejari_art)로, 나머지는 회원 쿠키(jejari_rt)로. 서버가 서로의 세션을 받지 않는다
    const path = location.pathname.startsWith('/admin') ? '/api/v1/admin/auth/refresh' : '/api/v1/auth/refresh';
    refreshing = send('POST', path, undefined, { auth: false })
      .then((r) => {
        setToken(r.accessToken);
        return true;
      })
      .catch(() => {
        setToken(null);
        return false;
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

export async function adminLogin(loginId, password) {
  const r = await send('POST', '/api/v1/admin/auth/login', { loginId, password }, { auth: false });
  setToken(r.accessToken);
  return tokenClaims();
}

/**
 * 회원 로그인 (U-01). 관리자와 쿠키가 달라 한 브라우저에서 회원·관리자를 오가도 서로 덮어쓰지 않는다.
 * @param remember "로그인 상태 유지" — 고르면 14일, 아니면 브라우저를 닫으면 로그아웃(최대 12시간)
 * @param onWait   로그인이 몰려 서버가 "N초 뒤 다시"(429 AUTH_LOGIN_BUSY + Retry-After)라고 하면 onWait(N)을 부르고
 *                 그만큼 기다렸다가 자동으로 다시 보낸다 (최대 LOGIN_RETRY번). 사용자는 다시 누를 필요가 없다
 */
const LOGIN_RETRY = 20;
export async function memberLogin(email, password, remember = false, onWait = null) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await send('POST', '/api/v1/auth/login', { email, password, remember }, { auth: false });
      setToken(r.accessToken);
      return tokenClaims();
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'AUTH_LOGIN_BUSY' || !e.retryAfter || attempt >= LOGIN_RETRY) throw e;
      const sec = Math.round(e.retryAfter * (0.8 + Math.random() * 0.4)) || 1; // 모두 같은 순간에 다시 몰리지 않게 ±20%
      onWait?.(sec);
      await new Promise((ok) => setTimeout(ok, sec * 1000));
    }
  }
}

/**
 * 비회원(게스트) 입장: 본인인증(/auth/verify)으로 받은 1회용 토큰을 보내 로그인과 같은 토큰을 받는다 (비밀번호 없음).
 * 이미 회원인 사람이면 서버가 GUEST_IS_MEMBER(409)로 거절한다.
 */
export async function guestEnter(verificationToken) {
  const r = await send('POST', '/api/v1/auth/guest', { verificationToken }, { auth: false });
  setToken(r.accessToken);
  return tokenClaims();
}

export async function logout() {
  try {
    if (accessToken) await send('POST', '/api/v1/auth/logout');
  } finally {
    setToken(null);
  }
}

// ------------------------------------------------------------ 요청

/**
 * 기기 ID. 서버가 X-Device-Id를 해시해 행동 로그에 남긴다 (기기 단위 분석의 재료).
 * 처음 열 때 무작위로 만들어 브라우저에 저장한다.
 * 저장소가 막혀 있으면(사생활 보호 창 등) 이 탭에서만 쓰는 ID로 대신한다.
 */
const DEVICE_KEY = 'jejari.device';
let deviceId = null;
const fresh = () =>
  (crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '');

/**
 * 시연용 화면 매크로가 실행마다 <b>새 기기</b>로 돌게 이 탭이 보내는 기기 ID만 바꾼다. 브라우저 저장값은 그대로라
 * 새로고침하면 원래 기기로 돌아온다. 이렇게 하지 않으면 실행마다 새 계정·새 명의여도 기기가 같아서, 그 기기의 위험 점수
 * (연결 계정 수·이전 점수의 반감기)가 계속 쌓여 다음 실행이 처음부터 막힌다.
 * @returns 바꾸기 전 기기 ID
 */
export function switchToFreshDevice() {
  const prev = device();
  deviceId = fresh();
  return prev;
}

/**
 * 화면 매크로가 끝나면 원래 기기 ID로 되돌린다. 매크로 기기의 위험 점수가 원래 계정에 붙지 않게.
 * 원래 기기 = 브라우저에 저장된 값 (switchToFreshDevice는 저장값을 안 바꿈). 12-02: 예전에는 switchToFreshDevice가 돌려준 "바꾸기 전 값"으로
 * 되돌렸는데, 앞 실행이 아직 돌아가는 중에 다시 시작하면 그 값이 앞 실행의 매크로 기기라 매크로 기기로 "되돌아가" 그 브라우저의 모든 계정이 막혔다
 */
export function restoreDevice() {
  deviceId = null;
  device();
}

function device() {
  if (deviceId) return deviceId;
  try {
    deviceId = localStorage.getItem(DEVICE_KEY);
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(deviceId || '')) {
      deviceId = fresh();
      localStorage.setItem(DEVICE_KEY, deviceId);
    }
  } catch {
    deviceId = fresh();
  }
  return deviceId;
}

async function send(method, path, body, { auth = true, extra } = {}) {
  const headers = { Accept: 'application/json', ...(extra || {}) };
  // 이용자 요청에만 붙인다. 관리자 조회는 이용자 행동 분석에 섞이지 않게 (AdminDashboardController 주석과 같은 이유)
  if (!path.startsWith('/api/v1/admin')) headers['X-Device-Id'] = device();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && accessToken) headers.Authorization = 'Bearer ' + accessToken;

  const started = performance.now();
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch (e) {
    record({ at: new Date(), method, path, status: 0, ms: Math.round(performance.now() - started), traceId: null });
    throw new ApiError(0, { code: 'NETWORK', message: '서버에 연결하지 못했어요.' });
  }
  const ms = Math.round(performance.now() - started);
  const traceId = res.headers.get('X-Trace-Id');
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  // 실패면 오류 코드도 남긴다 (화면 매크로가 결제 위험 차단처럼 곧바로 다른 화면으로 넘어가는 막힘의 이유를 알려고)
  record({ at: new Date(), method, path, status: res.status, ms, traceId, code: res.ok ? null : data?.code || null });
  if (!res.ok) {
    const after = Number(res.headers.get('Retry-After'));
    throw new ApiError(res.status, data, traceId, after > 0 ? after : null);
  }
  return data;
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 토큰을 붙여 부르고, 401이면 한 번 재발급 후 다시 부른다.
 * @param headers 더 붙일 헤더 (예: X-Queue-Token, Idempotency-Key)
 */
/**
 * 페이지를 새로 열면 토큰은 메모리에서 사라진다. 첫 요청 전에 리프레시 쿠키로 한 번 받아 둔다.
 * 안 그러면 공개 API(운행 검색 등)가 토큰 없이 먼저 나가 로그인한 사람의 행동이 "비회원"으로 기록된다
 * (봇 대회 준비 중 발견: 검색 로그가 회원 행동에서 빠짐). 로그인 안 한 사람은 리프레시가 바로 실패하고 그대로 진행
 */
let booted = null;

export async function api(method, path, body, headers) {
  if (!accessToken) {
    booted ??= refresh();
    await booted;
  }
  try {
    return await send(method, path, body, { extra: headers });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && (await refresh())) {
      return send(method, path, body, { extra: headers });
    }
    throw e;
  }
}

export const get = (path, headers) => api('GET', path, undefined, headers);
export const post = (path, body, headers) => api('POST', path, body ?? {}, headers);
export const put = (path, body) => api('PUT', path, body);
export const del = (path) => api('DELETE', path);

/**
 * 서버가 밀어 주는 이벤트(SSE)를 받는다. EventSource는 Authorization 헤더를 못 붙여서 fetch로 직접 읽는다
 * (토큰을 주소에 넣으면 프록시·서버 로그에 남는다). 401이면 한 번 재발급 후 다시 연다.
 * 연결이 끝나면(서버가 30분마다 끊음, 네트워크) resolve되고, 다시 붙는 건 부르는 쪽이 한다.
 * @param onEvent ({event, data}) => void. data는 JSON이면 객체
 * @param signal  AbortSignal. 끊으면 조용히 끝난다
 */
export async function stream(path, onEvent, signal) {
  if (!accessToken) {
    booted ??= refresh();
    await booted;
  }
  const open = () => fetch(path, {
    headers: { Accept: 'text/event-stream', 'X-Device-Id': device(), ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}) },
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  let res = await open();
  if (res.status === 401 && (await refresh())) res = await open();
  if (!res.ok || !res.body) throw new ApiError(res.status, null, res.headers.get('X-Trace-Id'));

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += value;
    const { events, rest } = parseSse(buf);
    buf = rest;
    events.forEach(onEvent);
  }
}

/**
 * SSE 글 덩어리 → 이벤트들. 빈 줄 하나가 이벤트 하나의 끝이고, 끝나지 않은 뒷부분은 rest로 돌려준다 (다음 조각과 이어 붙임).
 * ": ping" 같은 주석 줄과 data가 없는 블록은 버린다. data가 JSON이면 객체로
 */
export function parseSse(text) {
  const buf = text.replace(/\r\n?/g, '\n');
  const events = [];
  let start = 0;
  let cut;
  while ((cut = buf.indexOf('\n\n', start)) >= 0) {
    const block = buf.slice(start, cut);
    start = cut + 2;
    let event = 'message';
    const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) continue;
    const joined = data.join('\n');
    events.push({ event, data: safeJson(joined) ?? joined });
  }
  return { events, rest: buf.slice(start) };
}
