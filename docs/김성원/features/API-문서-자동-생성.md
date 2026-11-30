# API 문서 자동 생성 (springdoc · Swagger UI)

> 코드 `src/main/java/com/jejari/common/web/OpenApiConfig.java`, 컨트롤러의 `@Tag`, 화면 `frontend/src/admin/ApiDocs.jsx` · 설정 `application.yml`의 `springdoc` · 테스트 `OpenApiDocsWebTest`

## 한눈에

컨트롤러의 경로·파라미터·요청 본문을 읽어 API 문서를 자동으로 만듭니다. 문서를 손으로 쓰지 않으니 코드와 어긋나지 않습니다.
**관리자로 로그인해야만 볼 수 있습니다.**

| 주소 | 내용 |
|---|---|
| 관리자 화면 → 기준·설정 → **API 문서** (`/admin/api-docs`) | Swagger UI. 위쪽에서 "회원" / "관리자" 문서를 고르고, 바로 호출해 볼 수 있음 |
| `/api/v1/admin/api-docs/member` | 회원·비회원 API 원본(OpenAPI JSON). 관리자 토큰 필요 |
| `/api/v1/admin/api-docs/admin` | 관리자 API 원본. 관리자 토큰 필요 |

호출해 보기
- 관리자 API: 지금 로그인한 관리자 토큰이 자동으로 붙습니다 (권한은 그 관리자 등급대로).
- 회원 API: `POST /api/v1/auth/login`으로 받은 `accessToken`을 **Authorize**에 넣습니다. 좌석 배치도·선점은 대기열 입장 토큰(`X-Queue-Token`)도 필요합니다.

문서를 통째로 끄려면 서버 `.env`에 `JEJARI_API_DOCS=false`.

## 왜 이렇게 했나

1. **원본을 관리자 경로 아래에**: `/api/v1/admin/**`는 이미 SecurityConfig가 ADMIN만 들여보냅니다. 문서 원본을 그 아래(`/api/v1/admin/api-docs`)에 두면 규칙을 새로 만들지 않고 같은 규칙으로 막힙니다. 토큰이 없으면 401, 회원 토큰이면 403.
2. **springdoc 기본 화면(`/swagger-ui.html`)은 끔**: 우리 로그인은 쿠키가 아니라 `Authorization: Bearer` 헤더라서, 주소창으로 연 페이지는 토큰 없이 원본을 부르다 401이 납니다. 그래서 관리자 화면 안에서 Swagger UI를 직접 띄우고, 관리자 경로 요청에만 지금 토큰을 붙입니다 (`requestInterceptor`).
3. **Swagger UI 파일은 서버의 webjar에서**: `/webjars/swagger-ui/…`의 js·css는 API 목록이 없는 공용 파일이라 열려 있어도 됩니다. npm 의존성을 늘리지 않고, 관리자가 그 메뉴를 열 때만 내려받습니다.
4. **회원 / 관리자 문서 분리**: 화면 만드는 사람은 회원 문서만 보면 되고, 관리자 API가 섞이면 찾기 어렵습니다.
5. **`@Tag`로 묶기**: 컨트롤러마다 기능 이름(열차 조회, 대기열, 예약…)과 기능 번호(TRN-01, RSV-02…)를 붙여 기능설계서와 바로 맞춰 볼 수 있습니다.

## 새 API를 만들 때

- 새 컨트롤러에는 `@Tag(name = "기능 이름", description = "기능 번호와 한 줄 설명")`을 붙입니다. 같은 기능이면 이미 있는 이름을 그대로 씁니다 (설명도 같게).
- 메서드 설명이 더 필요하면 `@Operation(summary = "…")`을 붙이면 됩니다. 없어도 경로·파라미터는 자동으로 나옵니다.
- springdoc 3.x가 Spring Boot 4용입니다. Boot 버전을 올리면 springdoc도 맞는 버전으로 같이 올립니다.
