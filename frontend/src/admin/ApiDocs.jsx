import { useEffect, useRef, useState } from 'react';
import { useOutletContext } from 'react-router';
import { currentAccessToken } from '../api/client.js';
import { Who } from './AdminLayout.jsx';
import { ErrorBox } from './ui.jsx';

/**
 * API 문서 (관리자만). 서버가 컨트롤러에서 자동으로 만든 OpenAPI 문서(springdoc)를 Swagger UI로 보여 준다.
 *
 * 원본은 /api/v1/admin/api-docs/{member|admin}이라 관리자 토큰이 있어야 받는다 (common/web/OpenApiConfig).
 * 브라우저 주소 이동에는 토큰이 실리지 않으므로, 이 화면이 Swagger UI를 직접 띄우고 관리자 경로 요청에만 지금 토큰을 붙인다.
 * 회원 API를 시험할 때는 회원 로그인 응답의 accessToken을 "Authorize"에 넣는다 (관리자 토큰은 회원 API에 쓸 수 없음).
 * Swagger UI 파일(js·css)은 서버의 webjar에서 받는다 → npm 의존성을 늘리지 않고, 관리자 화면을 열 때만 내려받는다.
 */
const BASE = '/webjars/swagger-ui/';
const ADMIN_PREFIX = '/api/v1/admin/';

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const found = document.querySelector(`script[src="${src}"]`);
    if (found) {
      if (found.dataset.loaded) resolve();
      else found.addEventListener('load', () => resolve(), { once: true });
      return;
    }
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = () => {
      el.dataset.loaded = '1';
      resolve();
    };
    el.onerror = () => reject(new Error(src));
    document.head.appendChild(el);
  });
}

export default function ApiDocs() {
  const claims = useOutletContext();
  const box = useRef(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = BASE + 'swagger-ui.css';
    document.head.appendChild(css);

    (async () => {
      try {
        await loadScript(BASE + 'swagger-ui-bundle.js');
        await loadScript(BASE + 'swagger-ui-standalone-preset.js');
        if (!alive || !box.current) return;
        window.SwaggerUIBundle({
          domNode: box.current,
          urls: [
            { name: '회원', url: ADMIN_PREFIX + 'api-docs/member' },
            { name: '관리자', url: ADMIN_PREFIX + 'api-docs/admin' },
          ],
          'urls.primaryName': '회원',
          presets: [window.SwaggerUIBundle.presets.apis, window.SwaggerUIStandalonePreset],
          layout: 'StandaloneLayout',
          tagsSorter: 'alpha',
          operationsSorter: 'alpha',
          docExpansion: 'none',
          // 관리자 경로(문서 원본·관리자 API)에만 지금 관리자 토큰을 붙인다. Authorize로 넣은 토큰이 있으면 그것을 쓴다
          requestInterceptor: async (req) => {
            const path = new URL(req.url, location.origin).pathname;
            const has = Object.keys(req.headers || {}).some((k) => k.toLowerCase() === 'authorization');
            if (path.startsWith(ADMIN_PREFIX) && !has) {
              const token = await currentAccessToken();
              if (token) req.headers = { ...req.headers, Authorization: 'Bearer ' + token };
            }
            return req;
          },
        });
      } catch {
        if (alive) setError({ code: 'API_DOCS_UNAVAILABLE', message: 'API 문서 화면을 불러오지 못했어요. 서버에서 문서가 꺼져 있는지(JEJARI_API_DOCS) 확인해 주세요.' });
      }
    })();

    return () => {
      alive = false;
      css.remove();
    };
  }, []);

  return (
    <>
      <div className="head">
        <h1>API 문서</h1>
        <span style={{ flex: 1 }} />
        <Who claims={claims} />
      </div>
      <div className="alert sky">
        서버가 컨트롤러에서 자동으로 만든 문서예요. 관리자 API는 지금 로그인한 관리자 권한으로 바로 호출되고,
        회원 API는 회원 로그인 응답의 <code>accessToken</code>을 Authorize에 넣어야 호출돼요.
      </div>
      {error && <ErrorBox error={error} onClose={() => setError(null)} />}
      <div ref={box} className="api-docs" style={{ overflowX: 'auto' }} />
    </>
  );
}
