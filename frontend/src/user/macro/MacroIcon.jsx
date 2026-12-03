// 화면 매크로 전용 2px 선 아이콘 (admin/Icon.jsx와 같은 모양 규칙). 이모지는 쓰지 않는다 (DESIGN.md)
// 크기는 글자 크기(1em)를 따른다 → 놓이는 자리의 font-size로 조절
const PATHS = {
  // 시나리오 (scenarios.js의 id와 같은 이름)
  jump: <><circle cx="6" cy="18" r="2" /><circle cx="12" cy="18" r="2" /><circle cx="18" cy="18" r="2" /><path d="M4 12C6 5 18 5 20 12M20 12l-3.6-.8M20 12l.8-3.6" /></>,
  hoard: <><path d="M3 4h2.6l2.2 10.5h10.6L20.6 7H6.4" /><circle cx="9" cy="19" r="1.6" /><circle cx="17" cy="19" r="1.6" /><path d="M11 10.5h5" /></>,
  instant: <path d="M13.5 2.5L5 13.5h6.2L10 21.5l9-11.5h-6.3z" />,
  multi: <><circle cx="9" cy="8.5" r="3.2" /><path d="M3 20c.8-3.4 3.2-5 6-5s5.2 1.6 6 5M15.5 5.4a3.2 3.2 0 0 1 0 6.2M17.6 15.2c1.8.6 3 2.2 3.4 4.8" /></>,
  card: <><rect x="3" y="5.5" width="18" height="13" rx="2" /><path d="M3 10h18M7 15h4" /></>,
  captcha: <><rect x="3.5" y="3.5" width="17" height="17" rx="2.5" /><path d="M8 12.3l3 3 5.5-6.6" /></>,
  pile: <path d="M4 3.5V20h16.5M7.5 15.5l4-4 3 3 5-6.5M19.5 8h-3.6M19.5 8v3.6" />,
  flip: <path d="M4 12a8 8 0 0 1 13.7-5.6M20 3.5V9h-5.5M20 12a8 8 0 0 1-13.7 5.6M4 20.5V15h5.5" />,
  fastclick: <><path d="M10 10l10 3.6-4.3 1.6L14 19.6z" /><path d="M6.5 3.5l1.3 2.6M3 7.5l2.7 1M3.5 13l2.5-1.4" /></>,
  sameseat: <><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="4.5" /><path d="M12 11.6v.8" /></>,
  regular: <><path d="M8.5 3.5h7L19 20.5H5z" /><path d="M12 15.5l4.5-9.5M8 15.5h8" /></>,
  linear: <><circle cx="5" cy="19" r="1.8" /><path d="M8.5 15.5l1.6-1.6M12.4 11.6l1.6-1.6M16.3 7.7L20 4M20 4h-5.2M20 4v5.2" /></>,
  headless: <><rect x="3" y="4.5" width="18" height="15" rx="2" /><path d="M3 8.5h18M9.5 11.5l5 5M14.5 11.5l-5 5" /></>,
  signup: <><circle cx="10" cy="8.5" r="3.6" /><path d="M3 20c1-3.6 3.8-5.2 7-5.2 1.6 0 3 .4 4.2 1.1M18.5 13.5v7M15 17h7" /></>,
  all: <path d="M7 4.5v15l12-7.5z" />,
  // 화면 장식
  shield: <><path d="M12 3l7.5 3v5.5c0 4.5-3.2 8-7.5 9.5-4.3-1.5-7.5-5-7.5-9.5V6z" /><path d="M8.6 12l2.5 2.5 4.4-5" /></>,
  stop: <><path d="M8.3 3h7.4L21 8.3v7.4L15.7 21H8.3L3 15.7V8.3z" /><path d="M7.5 12h9" /></>,
  alert: <><path d="M12 3.5L21.5 20h-19z" /><path d="M12 10v4.5M12 17.2v.3" /></>,
  bot: <><rect x="4.5" y="8" width="15" height="11" rx="2.5" /><path d="M12 5v3M9.5 12.2v1.2M14.5 12.2v1.2M9 16h6M2.5 12v3.5M21.5 12v3.5" /><circle cx="12" cy="3.8" r="1" /></>,
  lock: <><rect x="5" y="10.5" width="14" height="10" rx="2" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /></>,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M12 2.8v2.6M12 18.6v2.6M21.2 12h-2.6M5.4 12H2.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8M18.5 18.5l-1.8-1.8M7.3 7.3L5.5 5.5" /></>,
  back: <path d="M8.5 5L4 9.5 8.5 14M4 9.5h10a5 5 0 0 1 0 10h-3" />,
};
PATHS.taken = PATHS.multi;

export default function MacroIcon({ name, className = '' }) {
  return (
    <svg className={'mi ' + className} viewBox="0 0 24 24" aria-hidden="true">
      {PATHS[name] || PATHS.bot}
    </svg>
  );
}

/** innerHTML로 그리는 곳(가짜 주소창)용 */
export const LOCK_SVG = '<svg class="mi" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></svg>';
