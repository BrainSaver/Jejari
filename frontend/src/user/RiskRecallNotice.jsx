import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { get } from '../api/client.js';

/**
 * 걸린 이용자의 표 회수 안내 창 (concurrency.md §7.5-11). 수상한 이용으로 케이스가 열리면 서버가 그 시간대에 결제한 표를
 * 바로 취소(전액 환불)한다. 이용자가 다음에 들어오면 무엇이 왜 취소됐는지 여기서 알린다.
 *
 * - GET /api/v1/me/risk-recalls (최근 7일). 화면을 옮길 때 다시 보되 30초에 한 번까지 (예매가 몰리는 때 요청을 늘리지 않게)
 * - 한 번 [확인]한 예약은 이 브라우저에 기억해 다시 띄우지 않는다 (localStorage, 못 쓰면 이 탭 안에서만)
 */
const SEEN_KEY = 'jejari-recall-seen';
const GAP_MS = 30_000;

function readSeen() {
  try {
    return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]'));
  } catch {
    return new Set();
  }
}
function writeSeen(set) {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...set].slice(-200)));
  } catch { /* 저장 못 하면 이 탭 안에서만 기억 */ }
}

const won = (n) => `${Number(n || 0).toLocaleString('ko-KR')}원`;
const when = (t) => (t ? new Date(t).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '');

export default function RiskRecallNotice({ member, pathname }) {
  const [items, setItems] = useState([]);
  const seen = useRef(readSeen());
  const last = useRef(0);

  useEffect(() => {
    if (!member) return undefined;
    if (Date.now() - last.current < GAP_MS) return undefined;
    last.current = Date.now();
    let alive = true;
    get('/api/v1/me/risk-recalls')
      .then((r) => alive && setItems((r?.items || []).filter((i) => !seen.current.has(i.reservationId))))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [member, pathname]);

  if (!items.length) return null;
  const close = () => {
    items.forEach((i) => seen.current.add(i.reservationId));
    writeSeen(seen.current);
    setItems([]);
  };
  const total = items.reduce((a, i) => a + Number(i.refundAmount || 0), 0);
  return createPortal(
    <div className="dlg-back">
      <div className="dlg recall" role="alertdialog" aria-modal="true" aria-labelledby="rc-title" aria-describedby="rc-desc">
        <header>
          <h2 id="rc-title">예매한 표 {items.length}건이 취소되었어요</h2>
        </header>
        <p id="rc-desc" className="recall-why">
          사람이 하기 어려운 빠르고 기계적인 움직임(매크로로 보이는 이용)이 감지되어, 그 시간대에 결제한 표를 취소했어요.
          결제 금액은 수수료 없이 <b>전액 환불</b>돼요 ({won(total)}). 좌석은 취소표를 기다리던 분들께 먼저 돌아가요.
        </p>
        <ul>
          {items.map((i) => (
            <li key={i.reservationId}>
              <span>
                <b>{i.trainNo ? `${i.trainNo} ` : ''}{i.from} → {i.to}</b>
                <span className="recall-sub">{when(i.departureAt)} 출발 · {i.seatCount}석</span>
              </span>
              <span className="recall-amt">{won(i.refundAmount)} 환불</span>
            </li>
          ))}
        </ul>
        <p className="note">직접 예매하신 게 맞다면 고객센터로 알려 주세요. 확인 뒤 이용 제한을 풀어 드려요.</p>
        <footer>
          <button type="button" className="pill on" onClick={close} autoFocus>확인</button>
        </footer>
      </div>
    </div>,
    document.querySelector('.user') || document.body,
  );
}
