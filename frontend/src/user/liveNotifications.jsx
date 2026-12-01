import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { stream } from '../api/client.js';
import Icon from '../admin/Icon.jsx';

/**
 * 실시간 알림 (SSE, GET /api/v1/notifications/stream).
 * 서버 발송기가 알림을 보내는 순간(1초 주기) 이 연결로 {notificationId, type, refType, refId}가 온다.
 * - 배지: 받을 때마다 안 읽은 수를 다시 읽는다 (onChange)
 * - 취소표 제안·결제 기한 임박: 화면 위에 바로 안내 띠 + 허락했다면 브라우저 알림 (다른 탭을 보고 있어도 보이게)
 * - 알림함 화면: window 이벤트 'jejari:notification'을 듣고 목록을 다시 읽는다
 * 끊기면 1초 → 2초 → … 최대 30초 간격으로 다시 붙고, 붙을 때마다(ready) 안 읽은 수를 다시 읽어 그 사이 놓친 것을 채운다.
 */
export const LIVE_EVENT = 'jejari:notification';

const URGENT = {
  WAITLIST_OFFER: { title: '취소표가 나왔어요', body: '좌석을 잡아 뒀어요. 기한 안에 결제하면 확정돼요.' },
  PAY_REMINDER: { title: '결제 기한이 얼마 안 남았어요', body: '잡아 둔 좌석의 결제 기한이 곧 끝나요.' },
};

export function useLiveNotifications(member, onChange) {
  const [urgent, setUrgent] = useState(null); // 화면 위 안내 띠에 띄울 알림
  const cb = useRef(onChange);
  cb.current = onChange;
  const memberId = member?.sub;

  useEffect(() => {
    if (!memberId) return undefined;
    const ctl = new AbortController();
    let wait = 1000;
    let timer = null;
    const handle = ({ event, data }) => {
      if (event === 'ready') {
        wait = 1000;
        cb.current?.();
        return;
      }
      if (event !== 'notification' || !data) return;
      cb.current?.();
      window.dispatchEvent(new CustomEvent(LIVE_EVENT, { detail: data }));
      const u = URGENT[data.type];
      if (u && data.refType === 'RESERVATION') {
        setUrgent(data);
        showBrowserNotification(u, data);
      }
    };
    const connect = () => {
      stream('/api/v1/notifications/stream', handle, ctl.signal)
        .catch(() => {})
        .finally(() => {
          if (ctl.signal.aborted) return;
          timer = setTimeout(connect, wait);
          wait = Math.min(wait * 2, 30000);
        });
    };
    connect();
    return () => {
      ctl.abort();
      clearTimeout(timer);
    };
  }, [memberId]);

  return { urgent, dismiss: () => setUrgent(null) };
}

/** 브라우저 알림. 허락받은 경우에만, 그리고 이 탭을 보고 있지 않을 때만 (보고 있으면 화면 안의 띠로 충분) */
function showBrowserNotification(u, data) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (document.visibilityState === 'visible' && document.hasFocus()) return;
    const n = new Notification(u.title, { body: u.body, tag: `jejari-${data.notificationId}`, icon: '/favicon.svg' });
    n.onclick = () => {
      window.focus();
      location.assign(`/pay/${data.refId}`);
      n.close();
    };
  } catch {
    // 일부 모바일 브라우저는 페이지에서 new Notification을 막는다. 화면 안의 띠는 그대로 뜬다
  }
}

/** 브라우저 알림을 아직 묻지 않았으면 "받기" 버튼을 보여 줄지 */
export function canAskBrowserNotification() {
  return typeof Notification !== 'undefined' && Notification.permission === 'default';
}

/** 화면 위 안내 띠: 취소표 제안·결제 기한 임박이 오면 바로 결제하러 갈 수 있게 (NoticeCard 모양) */
export function UrgentBanner({ urgent, onClose }) {
  const [ask, setAsk] = useState(canAskBrowserNotification());
  if (!urgent) return null;
  const u = URGENT[urgent.type];
  return (
    <NoticeCard
      urgent
      tone={urgent.type === 'PAY_REMINDER' ? 'amber' : undefined}
      icon={urgent.type === 'PAY_REMINDER' ? 'clock' : 'train'}
      title={u.title}
      body={u.body}
      onClose={onClose}
      style={{ margin: '12px 16px 0' }}
    >
      <Link className="notice-btn" to={`/pay/${urgent.refId}`} onClick={onClose}>결제하러 가기</Link>
      {ask && (
        <button type="button" className="notice-btn sub"
          onClick={() => Notification.requestPermission().finally(() => setAsk(canAskBrowserNotification()))}>
          다른 화면에서도 알림 받기
        </button>
      )}
    </NoticeCard>
  );
}

/**
 * 알림 카드 (남색 바탕): 테두리 원 안의 아이콘 + 흰 굵은 제목·흐린 설명 + 하늘색 버튼 + 오른쪽 위 닫기.
 * 취소표 대기 화면의 "알림 켜기" 안내와 화면 위 결제 안내 띠(UrgentBanner)가 같이 쓴다.
 * 버튼은 children으로 받는다 (첫 번째가 주 버튼, .sub는 테두리 버튼).
 * urgent면 스크린 리더가 바로 읽도록 role="alert". tone="amber"는 결제 기한 임박처럼 서둘러야 하는 알림 (초록은 확정·판매 중 색이라).
 */
export function NoticeCard({ icon = 'train', tone, title, body, onClose, urgent = false, style, children }) {
  return (
    <section className={'notice' + (tone ? ' ' + tone : '')} style={style} {...(urgent ? { role: 'alert', 'aria-live': 'assertive' } : { 'aria-label': title })}>
      <span className="notice-ic wave" aria-hidden="true"><Icon name={icon} /></span>
      <div className="notice-tx">
        <b className="notice-t">{title}</b>
        <p className="notice-s">{body}</p>
      </div>
      <div className="notice-act">{children}</div>
      {onClose && <button type="button" className="notice-x" aria-label="알림 닫기" onClick={onClose}>×</button>}
    </section>
  );
}
