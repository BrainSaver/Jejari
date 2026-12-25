/**
 * 로그인·가입 뒤 돌아갈 주소(?next=)를 같은 사이트 안의 경로로만 받는다 (열린 리디렉션 막기).
 *
 * 글자로 '/'로 시작하는지만 보면 "/\evil.com"이 통과한다. 브라우저는 \를 /로 읽어 //evil.com(다른 사이트)으로 간다.
 * 그래서 브라우저와 같은 규칙(URL 파서)으로 해석한 뒤 origin이 같은지 본다.
 * 돌려주는 값도 원문이 아니라 해석된 경로다. "/.//evil.com"은 해석하면 경로가 "//evil.com"이 되어
 * 라우터가 다시 다른 사이트로 읽을 수 있으므로, 해석된 경로가 '/' 하나로 시작하는지도 확인한다.
 */
export function safeNext(n, base = globalThis.location?.origin) {
  if (typeof n !== 'string' || !n.startsWith('/') || !base) return '/';
  let url;
  try {
    url = new URL(n, base);
  } catch {
    return '/';
  }
  if (url.origin !== new URL(base).origin) return '/';
  const path = url.pathname + url.search + url.hash;
  return /^\/(?![/\\])/.test(path) ? path : '/';
}
