# 제자리 프론트엔드 (React + Vite)

사용자 화면은 시안(`docs/ui/U-*.html`) 디자인 그대로 **예쁘게**, 관리자 화면(`docs/ui/A-*.html`)은
**백엔드가 하는 일이 보이게** 만듭니다. 관리자 화면에는 숫자마다 출처(Redis 캐시 / Oracle 집계)와 지연,
응답 시간, `X-Trace-Id`를 함께 보여 줍니다.

## 실행

Node 22가 필요합니다. 백엔드(8080)를 먼저 띄웁니다 (`docker compose up -d` → IDE에서 앱 실행).

```bash
cd frontend
npm ci
npm run dev        # http://localhost:5173  (/api는 8080으로 넘김)
```

관리자 계정이 없으면 `.env`에 `JEJARI_ADMIN_BOOTSTRAP_ID`·`JEJARI_ADMIN_BOOTSTRAP_PASSWORD`를 넣고 앱을 다시 띄웁니다
(admin_user가 비어 있을 때 SUPERVISOR 1명을 만듦). 화면 주소: `/admin/login`.

## 배포

`npm run build` → `dist/`. Gradle `processResources`가 `dist/`를 jar의 `static/`에 넣어 **앱과 같은 출처**로 나갑니다
(CORS·쿠키 설정 불필요). 한 번에: `./gradlew buildFrontend bootJar`. `dist/`가 없으면 프론트 없이 백엔드만 빌드됩니다.

## 구조

```
src/
  api/client.js        모든 API 호출. 액세스 토큰은 메모리, 401이면 리프레시 쿠키로 한 번 재발급 후 재시도,
                       요청마다 상태·시간·X-Trace-Id 기록 (관리자 화면의 "이 화면이 보낸 요청")
  hooks/usePolling.js  N초마다 부르기. 탭이 숨으면 멈춤
  styles/tokens.css    디자인 토큰 (docs/ui/DESIGN.md · 시안 :root와 같은 값). 색·크기는 변수로만
  styles/admin.css     관리자 화면 스타일 (.admin 아래로 묶음)
  styles/user.css      사용자 화면 스타일 = 시안 U-*.html의 <style>을 .user 아래로 묶은 것
  admin/               관리자 화면 A-01~A-07
  user/                사용자 화면 U-01~U-11 (화면 목록: docs/강동균/features/전체-화면.md)
  lib/                 시각(서울)·입장 토큰 보관
```

## 시험

| 명령 | 무엇을 | 필요한 것 |
|---|---|---|
| `npm test` | 화면 계산 단위 시험 (`src/**/*.test.js`, node --test) | 없음 |
| `npm run e2e` | 화면 E2E (`e2e/`, Playwright) — 실제 앱에 붙어 브라우저로 누른다 | 앱이 떠 있어야 함 |

E2E가 하는 일:
- `booking.spec.js` 예매 한 바퀴: 가입 → 검색 → 대기열 → 좌석 선점 → 결제 → 확정 → 예매 내역에서 취소. 결제 화면에서 선점 취소, 결제 거절(시험 카드 끝자리 0)도
- `screens.member.spec.js` · `screens.admin.spec.js` 회원·관리자 화면 전부를 **데스크톱과 폭 390px**로 연다.
  화면마다 제목이 보이는지, **JS 오류·console.error·서버 5xx·가로 넘침**이 없는지 본다 (`e2e/helpers.js`의 `watched`)

로컬에서 돌리기:

```bash
docker compose up -d                       # 저장소 루트
./gradlew buildFrontend bootJar
java -jar build/libs/jejari-0.0.1-SNAPSHOT.jar --jejari.risk.instant-step=false --jejari.payment.risk-block=false
cd frontend
E2E_ADMIN_ID=… E2E_ADMIN_PASSWORD=… npm run e2e     # .env의 JEJARI_ADMIN_BOOTSTRAP_* 값. 없으면 관리자 화면은 건너뜀
E2E_BASE_URL=http://localhost:5173 npm run e2e      # 프론트만 고치는 중이면 npm run dev 화면에 붙여도 됨
```

- 앱 실행 옵션 두 개는 꼭 붙인다 (CI와 같음). Playwright는 봇처럼 움직여서(헤드리스·1초 안 선점·직선 마우스) 위험 점수가 올라,
  켜 두면 같은 회원의 두 번째 예매부터 선점이 막히거나(`SEAT_RISK_BLOCKED`) 결제에서 본인 확인을 요구받는다 (12-02 "결제 거절" 시험 실패).
  막는 기능 자체는 단위 테스트·통합 테스트 T49가 검사한다
- 한 번 돌 때 회원을 2명 가입시킨다. 가입은 IP당 시간당 5명(`auth.signup_rate_per_hour` 10 = 인증+가입)이라
  한 시간에 두 번 넘게 돌리면 "요청이 너무 많습니다"로 막힌다. 로컬에서는 Redis의 `rate:signup:*` 키를 지우면 바로 다시 된다
- 로그인한 화면은 시험마다 새로 로그인하지 않고 한 브라우저 문맥을 같이 쓴다. 리프레시 토큰이 쓸 때마다 바뀌고
  옛 토큰을 다시 쓰면 세션이 끊기므로(재사용 탐지) storageState 파일을 시험마다 불러오면 두 번째부터 로그아웃된다
- CI: `.github/workflows/e2e.yml` — 매일 밤(02:30 KST)과 Actions에서 직접 실행할 때 (push마다는 돌지 않음). 실패하면 Actions의 `e2e-report`에 스크린샷·앱 로그

## 화면을 추가할 때

1. `src/App.jsx`에 경로 추가
2. 새 최상위 경로(예: `/search`)면 서버 두 곳도 같이: `SpaForwardController`(새로고침 때 index.html), `SecurityConfig.SPA_PAGES`(GET 허용)
3. 시안 HTML의 마크업을 JSX로 옮기고 클래스 이름은 그대로 둡니다 (CSS를 다시 쓰지 않게)
4. API는 `api/client.js`의 `get`·`post`… 로만 부릅니다 (토큰·재발급·기록이 거기 있음)
5. 실패는 `ApiError`의 `code`(서버 오류 코드)로 분기하고, 화면에 `traceId`를 같이 보여 줍니다
6. `e2e/screens.*.spec.js`의 화면 목록에 한 줄 추가 (제목으로 확인)
