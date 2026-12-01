import { useEffect, useRef, useState } from 'react';
import { RUN_STATUS, ko } from './labels.js';

/**
 * 두 단계 버튼: 처음 누르면 "한 번 더 누르면 …"으로 바뀌고 4초 안에 다시 눌러야 실행 (alert·confirm 대신, DESIGN.md)
 */
export function ConfirmButton({ children, confirm, onConfirm, className = 'btn ghost sm', disabled }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const t = useRef(null);
  useEffect(() => () => clearTimeout(t.current), []);
  const click = async () => {
    if (!armed) {
      setArmed(true);
      t.current = setTimeout(() => setArmed(false), 4000);
      return;
    }
    clearTimeout(t.current);
    setArmed(false);
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className={className + (armed ? ' armed' : '')} onClick={click} disabled={disabled || busy}>
      {busy ? '처리 중' : armed ? confirm : children}
    </button>
  );
}

/** 서버 오류: 메시지 + 오류 코드 + traceId (관리자는 코드와 traceId로 원인을 찾는다) */
export function ErrorBox({ error, onClose }) {
  if (!error) return null;
  return (
    <div className="alert stop" role="alert">
      <b>{error.message}</b>
      <div style={{ fontSize: 12, marginTop: 2 }}>
        <code>{error.code}</code>
        {error.status ? ` · HTTP ${error.status}` : ''}
        {error.traceId && <> · 오류 번호 <code>{error.traceId}</code></>}
        {onClose && (
          <button type="button" className="btn ghost sm" style={{ marginLeft: 8, minHeight: 24 }} onClick={onClose}>닫기</button>
        )}
      </div>
    </div>
  );
}

/** 운행 상태 배지. 색만으로 구분하지 않고 글자도 같이 (DESIGN.md) */
export function RunStatus({ status }) {
  const cls = { ON_SALE: 'go', SCHEDULED: 'amber', CLOSED: '', DEPARTED: 'sky' }[status] ?? '';
  return <span className={'st ' + cls} title={status}>{ko(RUN_STATUS, status)}</span>;
}

/**
 * 이용자 검색 칸 (위험 사용자·케이스·단체 신청 공통). 서버가 회원 번호·휴대폰 번호(하이픈 있어도 됨)·이메일·이름으로 찾는다
 * (AdminMemberSearch). 찾기를 누를 때만 onSearch, 지우기는 onSearch('')
 */
export function MemberSearch({ value, onSearch, hint = '회원 번호로도 찾아요' }) {
  const [typed, setTyped] = useState(value || '');
  useEffect(() => setTyped(value || ''), [value]);
  const submit = (e) => {
    e.preventDefault();
    onSearch(typed.trim().slice(0, 100));
  };
  return (
    <form className="filters member-search" onSubmit={submit} role="search">
      <label className="field">
        <span className="lbl">이용자 검색</span>
        <input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={100}
          placeholder="이메일 · 이름 · 전화번호" style={{ width: 'min(420px, 100%)' }} />
        <span className="hint">{hint}</span>
      </label>
      <button type="submit" className="btn sm">찾기</button>
      {value && <button type="button" className="btn ghost sm" onClick={() => { setTyped(''); onSearch(''); }}>검색 지우기</button>}
    </form>
  );
}
