import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * 출발·도착역 고르기 (U-03 검색판). 브라우저 기본 <select> 대신 검색판 아래로 펼쳐지는 역 판.
 *
 * - 역은 서버가 주는 노선 순서 그대로 (GET /api/v1/stations)
 * - 반대쪽에 이미 고른 역을 누르면 출발·도착이 서로 바뀐다 (같은 역끼리는 검색이 안 되므로)
 * - 역이 많아지면(관리자가 역을 추가) 위에 이름 검색 칸이 생긴다
 * - 키보드: 화살표로 이동, Enter로 고름, Esc로 닫고 원래 버튼으로. 판 밖을 누르거나 초점이 나가면 닫힌다
 *
 * 화면 위치 계산 없이 .od 안에 absolute로 둔다. .user{zoom}(글자 크기)이 걸려 있어도 어긋나지 않게
 */

/** 검색판의 역 버튼 하나. 판이 열려 있으면 이 버튼이 aria-expanded */
export function StationButton({ side, name, open, onToggle, btnRef }) {
  const label = side === 'from' ? '출발' : '도착';
  return (
    <button ref={btnRef} type="button" className={'st-pick ' + side + (open ? ' open' : '')}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? 'st-panel' : undefined}
      aria-label={`${label}역 ${name || '고르기'}`} onClick={onToggle}>
      <span className="k">{label}</span>
      <span className="nm">{name || '역 선택'}<i className="chev" aria-hidden="true" /></span>
    </button>
  );
}

const SEARCH_FROM = 9; // 역이 이만큼 이상이면 검색 칸을 보여 준다
const RAIL_MAX = 6; // 역이 이만큼 이하면 노선도 한 줄로 그린다

/** 펼쳐지는 역 판. side 쪽 역을 고른다. other = 반대쪽에 고른 역 */
export function StationPanel({ side, stations, value, other, onPick, onClose, anchors }) {
  const label = side === 'from' ? '출발' : '도착';
  const otherLabel = side === 'from' ? '도착' : '출발';
  const [q, setQ] = useState('');
  const panel = useRef(null);
  const input = useRef(null);
  const shown = useMemo(() => {
    const t = q.trim();
    return t ? stations.filter((s) => s.stationName.includes(t)) : stations;
  }, [stations, q]);

  // 열리면 고른 역(없으면 첫 역)에 초점. 검색 칸이 있으면 검색 칸에
  useEffect(() => {
    if (input.current) { input.current.focus(); return; }
    const el = panel.current?.querySelector('[aria-selected="true"]') || panel.current?.querySelector('[role="option"]');
    el?.focus();
  }, []);

  // 판 밖을 누르면 닫는다 (역 버튼을 다시 누른 것은 그 버튼이 처리)
  useEffect(() => {
    const down = (e) => {
      if (panel.current?.contains(e.target)) return;
      if (anchors.some((a) => a.current?.contains(e.target))) return;
      onClose(false);
    };
    document.addEventListener('pointerdown', down);
    return () => document.removeEventListener('pointerdown', down);
  }, [onClose, anchors]);

  const options = () => [...(panel.current?.querySelectorAll('[role="option"]') || [])];
  const keys = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(true); return; }
    const list = options();
    if (!list.length) return;
    const i = list.indexOf(document.activeElement);
    const cols = getComputedStyle(panel.current.querySelector('.st-grid')).gridTemplateColumns.split(' ').length;
    const go = (n) => { e.preventDefault(); list[Math.max(0, Math.min(list.length - 1, n))].focus(); };
    if (e.key === 'ArrowRight') go(i + 1);
    else if (e.key === 'ArrowLeft') go(i - 1);
    else if (e.key === 'ArrowDown') go(i < 0 ? 0 : i + cols);
    else if (e.key === 'ArrowUp' && i >= 0) { if (i - cols < 0 && input.current) { e.preventDefault(); input.current.focus(); } else go(i - cols); }
    else if (e.key === 'Home' && i >= 0) go(0);
    else if (e.key === 'End' && i >= 0) go(list.length - 1);
  };
  // 초점이 판과 역 버튼 밖으로 나가면(Tab) 닫는다
  const blur = (e) => {
    const to = e.relatedTarget;
    if (!to || panel.current?.contains(to) || anchors.some((a) => a.current?.contains(to))) return;
    onClose(false);
  };

  return (
    <div ref={panel} id="st-panel" className={'st-panel ' + side} role="dialog" aria-label={`${label}역 고르기`} onKeyDown={keys} onBlur={blur}>
      <div className="st-head">
        <b>{label}역</b>
        <span>노선 순서</span>
        <button type="button" className="st-x" aria-label="닫기" onClick={() => onClose(true)}>×</button>
      </div>
      {stations.length >= SEARCH_FROM && (
        <input ref={input} className="st-q" type="search" placeholder="역 이름으로 찾기" aria-label="역 이름으로 찾기"
          value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && shown.length) { e.preventDefault(); onPick(shown[0].stationId); } if (e.key === 'ArrowDown') { e.preventDefault(); options()[0]?.focus(); } }} />
      )}
      {/* 역이 적으면(지금 실제 역은 서울·광명·대전·동대구·부산 5개) 노선도처럼 한 줄로, 많으면 3열 격자로 */}
      <div className={'st-grid' + (shown.length <= RAIL_MAX && !q ? ' rail' : '')} role="listbox" aria-label={`${label}역`}
        style={{ '--n': shown.length }}>
        {shown.map((s) => {
          const on = s.stationId === value;
          const swap = s.stationId === other;
          const tab = s.stationId === (shown.some((x) => x.stationId === value) ? value : shown[0].stationId);
          return (
            <button key={s.stationId} type="button" role="option" aria-selected={on} tabIndex={tab ? 0 : -1}
              className={'st-opt' + (on ? ' on' : '') + (swap ? ' other' : '')}
              aria-label={swap ? `${s.stationName}, 지금 ${otherLabel}역 (고르면 서로 바뀜)` : s.stationName}
              onClick={() => onPick(s.stationId)}>
              <i className="dot" aria-hidden="true" />
              <span>{s.stationName}</span>
              {on && <i className="tag mine" aria-hidden="true">✓</i>}
              {swap && <i className="tag" aria-hidden="true">{otherLabel}</i>}
            </button>
          );
        })}
        {!shown.length && <p className="st-none">‘{q.trim()}’이 들어간 역이 없어요.</p>}
      </div>
      {other && <p className="st-foot">{otherLabel}역을 고르면 출발과 도착이 서로 바뀌어요.</p>}
    </div>
  );
}
