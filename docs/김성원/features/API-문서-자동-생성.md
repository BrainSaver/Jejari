# API 문서 자동 생성 (springdoc · Swagger UI)

> 코드 `src/main/java/com/jejari/common/web/OpenApiConfig.java`, 컨트롤러의 `@Tag` · 설정 `application.yml`의 `springdoc` · 테스트 `OpenApiDocsWebTest`

## 한눈에

컨트롤러의 경로·파라미터·요청 본문을 읽어 API 문서를 자동으로 만듭니다. 문서를 손으로 쓰지 않으니 코드와 어긋나지 않습니다.

| 주소 | 내용 |
|---|---|
| `/swagger-ui.html` | 화면. 오른쪽 위에서 "회원" / "관리자" 문서를 고르고, 바로 호출해 볼 수 있음 |
| `/v3/api-docs/회원` | 회원·비회원 API 원본(OpenAPI JSON). 관리자 경로(`/api/v1/admin/**`)는 빠짐 |
| `/v3/api-docs/관리자` | 관리자 API 원본 |

## 켜는 법

**기본은 꺼져 있습니다.** 아래 중 하나일 때만 켜집니다.

- 개발 모드로 실행: `--jejari.dev-mode=true` (각자 PC)
- 환경 변수 `JEJARI_API_DOCS=true` (`.env`에 한 줄). 공용 서버에서 발표·시연할 때만 잠깐 켜고 끝나면 지웁니다

호출해 보기: `POST /api/v1/auth/login`으로 받은 `accessToken`을 화면 오른쪽 위 **Authorize**에 넣습니다. 좌석 배치도·선점은 대기열 입장 토큰(`X-Queue-Token`)도 넣어야 합니다.

## 왜 이렇게 했나

1. **기본 꺼짐**: 문서 경로는 GET이고 `/api` 밖이라 `SecurityConfig.isPageRequest`가 로그인 없이 열어 둡니다. 켜 두면 누구나 관리자 API 목록까지 볼 수 있어서, 운영에서는 꺼 두는 쪽을 기본으로 했습니다. 문서를 볼 수 있어도 API 호출 권한은 그대로입니다.
2. **회원 / 관리자 문서 분리**: 화면 만드는 사람은 회원 문서만 보면 되고, 관리자 API가 섞이면 찾기 어렵습니다.
3. **`@Tag`로 묶기**: 컨트롤러마다 기능 이름(열차 조회, 대기열, 예약…)과 기능 번호(TRN-01, RSV-02…)를 붙여 기능설계서와 바로 맞춰 볼 수 있습니다.

## 새 API를 만들 때

- 새 컨트롤러에는 `@Tag(name = "기능 이름", description = "기능 번호와 한 줄 설명")`을 붙입니다. 같은 기능이면 이미 있는 이름을 그대로 씁니다 (설명도 같게).
- 메서드 설명이 더 필요하면 `@Operation(summary = "…")`을 붙이면 됩니다. 없어도 경로·파라미터는 자동으로 나옵니다.
- springdoc 3.x가 Spring Boot 4용입니다. Boot 버전을 올리면 springdoc도 맞는 버전으로 같이 올립니다.
