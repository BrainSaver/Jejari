import { useCallback, useEffect, useState } from 'react';

/**
 * 이 PC의 빅데이터 시연 실행기(loadtest/tools/demo-agent.js, 127.0.0.1:8097)와 이야기한다.
 * 브라우저는 PC 명령을 직접 못 돌리므로, 화면은 이 실행기에 "계정 준비 / 몰림 시작"만 부탁하고 진행 상태를 받아 온다.
 * 실행기가 꺼져 있으면 agent.up = false → 화면은 예전처럼 명령 복사로 돌아간다.
 */
export const AGENT = (import.meta.env.VITE_DEMO_AGENT_URL || 'http://127.0.0.1:8097').replace(/\/+$/, '');

async function call(path, body) {
  const r = await fetch(AGENT + path, body === undefined ? { cache: 'no-store' } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `실행기 응답 ${r.status}`);
  return j;
}

export function useDemoAgent() {
  const [st, setSt] = useState({ up: false, checked: false, bash: false, k6: undefined, version: 0, job: null });

  const refresh = useCallback(async () => {
    try {
      const s = await call('/status');
      setSt({ up: true, checked: true, bash: s.bash, k6: s.k6, version: s.version || 1, job: s.job });
    } catch {
      setSt((o) => ({ ...o, up: false, checked: true }));
    }
  }, []);

  const running = !!st.job?.running;
  useEffect(() => {
    refresh();
    // 도는 동안 1초, 아니면 4초 (실행기를 나중에 켜도 저절로 잡힘)
    const id = setInterval(refresh, running ? 1000 : 4000);
    return () => clearInterval(id);
  }, [refresh, running]);

  const act = useCallback(async (path, body) => {
    const j = await call(path, body ?? {});
    await refresh();
    return j;
  }, [refresh]);

  return {
    ...st,
    running,
    refresh,
    start: (body) => act('/start', body),
    stop: () => act('/stop'),
    quit: () => act('/quit').catch(() => {}).finally(refresh),
  };
}
