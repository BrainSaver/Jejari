import { useEffect, useRef, useState } from 'react';

/**
 * fetcher를 intervalMs마다 부른다. 탭이 숨겨지면 멈추고, 다시 보이면 바로 한 번 부른 뒤 이어 간다
 * (안 보는 화면이 서버를 두드리지 않게). deps가 바뀌면 처음부터 다시.
 *
 * "살아 있음"은 effect마다 따로 둔다. 예전에는 ref 하나를 함께 써서, deps가 바뀔 때 응답을 기다리던 옛 반복이
 * 새 effect가 켠 값을 보고 살아남아 옛 deps로 계속 불렀다 (12-01 빅데이터 시연: 운행을 고르기 전 반복이 좌석 값을 계속 비움).
 *
 * @returns {{data, error, loading, refreshNow}}
 */
export function usePolling(fetcher, intervalMs, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const tick = useRef(null);

  useEffect(() => {
    let alive = true;
    let timer = null;
    setState({ data: null, error: null, loading: true });

    const run = async () => {
      clearTimeout(timer);
      try {
        const data = await fetcher();
        if (alive) setState({ data, error: null, loading: false });
      } catch (error) {
        if (alive) setState((s) => ({ data: s.data, error, loading: false }));
      }
      if (alive && document.visibilityState === 'visible') {
        timer = setTimeout(run, intervalMs);
      }
    };
    tick.current = run;

    const onVisible = () => {
      if (document.visibilityState === 'visible') run();
      else clearTimeout(timer);
    };
    document.addEventListener('visibilitychange', onVisible);
    run();
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { ...state, refreshNow: () => tick.current?.() };
}
