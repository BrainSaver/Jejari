import { useEffect, useRef, useState } from 'react';

/**
 * Cloudflare Turnstile 위젯 (결제 전 캡챠, concurrency.md §7.5-8).
 * 스크립트는 처음 쓸 때 한 번만 불러온다 (평소 결제에는 아무것도 안 불러옴).
 * 대부분은 저절로 통과하고, 가끔 체크 상자를 한 번 누르게 한다. 통과하면 onToken(1회용 토큰)을 부른다.
 */
const SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading = null;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!loading) {
    loading = new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = SRC;
      s.async = true;
      s.onload = () => (window.turnstile ? ok(window.turnstile) : fail(new Error('turnstile')));
      s.onerror = () => { loading = null; fail(new Error('turnstile')); };
      document.head.appendChild(s);
    });
  }
  return loading;
}

export default function Turnstile({ siteKey, onToken }) {
  const box = useRef(null);
  const cb = useRef(onToken);
  cb.current = onToken;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let id = null;
    let gone = false;
    loadTurnstile()
      .then((t) => {
        if (gone || !box.current) return;
        id = t.render(box.current, {
          sitekey: siteKey,
          language: 'ko',
          callback: (token) => cb.current(token),
          'error-callback': () => setFailed(true),
        });
      })
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
      if (id != null && window.turnstile) window.turnstile.remove(id);
    };
  }, [siteKey]);

  return (
    <div>
      <div ref={box} data-captcha-box="" style={{ minHeight: 65 }} />
      {failed && (
        <p className="mut" role="status" style={{ fontSize: 13.5, margin: '6px 0 0' }}>
          확인 상자를 불러오지 못했어요. 인터넷 연결을 확인하고 아래 [다시 확인]을 눌러 주세요.
        </p>
      )}
    </div>
  );
}
