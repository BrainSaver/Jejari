// 사이트 공통 설정. 이름은 레포의 이름 브랜치와 같아야 하며 바꾸지 않는다.
export const MEMBERS = {
  SeongWon: '김성원',
  DongGyun: '강동균',
  DongHyeon: '길동현',
  DaIn: '강다인',
  YoungJun: '조영준',
};
export const NAMES = Object.keys(MEMBERS);
export const ADMIN = 'DongHyeon'; // PIN 초기화 권한
export const MAIN = 'main';
export const REFS = [MAIN, ...NAMES];

export const PIN_RE = /^\d{4}$/;
// PIN 실패 잠금 횟수·시간은 lib/guard.js
export const SESSION_SEC = 7 * 24 * 3600;
export const PBKDF2_ITER = 100000; // Workers의 PBKDF2 최대 반복 수

// 팀원별 폴더: docs/{한글이름}/ 아래 기여 정리, 개발일지, 기능 문서, 트러블슈팅 (글은 .md, 보고서·시연 페이지는 .html)
export const PERSON_KINDS = ['devlog', 'features', 'troubleshooting'];
const KO = Object.values(MEMBERS).join('|');
// 팀원 폴더 바로 아래 문서(보완할 일, 공부 정리 등)와 그 밖의 한 단계 하위 폴더(security 등)도 "기타 문서"로 읽는다
export const PERSON_FILE = new RegExp(`^docs/(${KO})/([^/]+\\.(md|html)|[A-Za-z0-9_-]+/[^/]+\\.(md|html))$`);
export const PERSON_DIR = new RegExp(`^docs/(${KO})(/[A-Za-z0-9_-]+)?$`);
// 팀원 문서 속 사진 (기능 문서의 img/ 등). /api/img로 그대로 내려 준다
export const PERSON_IMG = new RegExp(`^docs/(${KO})/[^?#]+\\.(png|jpe?g|gif|webp)$`, 'i');
// 팀원 폴더 파일은 그 사람만 고친다 (다른 문서는 누구나)
export function ownerOk(me, path) {
  const m = /^docs\/([^/]+)\//.exec(path || '');
  if (!m || !Object.values(MEMBERS).includes(m[1])) return true;
  return MEMBERS[me] === m[1];
}

// 사이트에서 읽고 고칠 수 있는 경로. 이 밖의 파일은 저장을 거부한다.
export const EDITABLE = [
  /^README\.md$/,
  /^docs\/기능설계서\.md$/,
  /^docs\/DB설계서\.md$/,
  /^docs\/concurrency\.md$/,
  /^docs\/ui\/[UA]-\d{2}\.(md|html)$/,
  /^docs\/erd\/exports\/[A-Za-z]+-\d{8}\.json$/,
  PERSON_FILE,
];
export const READABLE = [...EDITABLE, /^docs\/erd\/jejari-erd\.html$/, /^docs\/Jejari_ERD\.md$/, /^docs\/ui\/index\.json$/, /^docs\/templates\/[^/]+\.md$/];

// 커밋 메시지 범위 (경로 → 범위 이름)
export function scopeOf(path) {
  if (path === 'README.md') return '기획서';
  if (path.includes('기능설계서')) return '기능설계';
  if (path.includes('DB설계서')) return 'DB설계';
  if (path.includes('concurrency')) return '동시성';
  if (path.startsWith('docs/ui/')) return '화면설계';
  if (path.startsWith('docs/erd/')) return 'erd';
  if (/\/devlog\//.test(path)) return '개발일지';
  if (/\/features\//.test(path)) return '기능문서';
  if (/\/troubleshooting\//.test(path)) return '트러블슈팅';
  if (path.endsWith('/contribution.md')) return '기여';
  return '문서';
}

export function repoOf(env) { return env.GITHUB_REPO || 'brainsaver/jejari'; }
export function apiOf(env) { return (env.GITHUB_API || 'https://api.github.com').replace(/\/$/, ''); }
export function adminOf(env) { return env.ADMIN_NAME || ADMIN; }
