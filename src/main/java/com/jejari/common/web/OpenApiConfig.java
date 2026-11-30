package com.jejari.common.web;

import org.springdoc.core.models.GroupedOpenApi;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import io.swagger.v3.oas.models.Components;
import io.swagger.v3.oas.models.OpenAPI;
import io.swagger.v3.oas.models.info.Info;
import io.swagger.v3.oas.models.security.SecurityRequirement;
import io.swagger.v3.oas.models.security.SecurityScheme;

/**
 * API 문서 자동 생성 (springdoc-openapi). 컨트롤러의 매핑·파라미터·{@code @Tag}를 읽어 문서를 만든다.
 *
 * <ul>
 *   <li>화면: {@code /swagger-ui.html}, 원본 JSON: {@code /v3/api-docs/회원}, {@code /v3/api-docs/관리자}</li>
 *   <li><b>기본은 꺼져 있다</b> ({@code application.yml}의 {@code springdoc.*.enabled}). 개발 모드({@code jejari.dev-mode=true})이거나
 *       {@code JEJARI_API_DOCS=true}일 때만 켜진다. 문서 경로는 GET이라 {@link com.jejari.common.security.SecurityConfig#isPageRequest}가
 *       로그인 없이 열어 두므로, 켜 두면 누구나 API 목록을 볼 수 있다. 공용 서버에서는 발표처럼 필요할 때만 잠깐 켠다.</li>
 *   <li>문서를 볼 수 있어도 API 호출 권한은 그대로다. "Authorize"에 로그인 응답의 accessToken을 넣어야 회원 API가 동작한다.</li>
 * </ul>
 */
@Configuration
public class OpenApiConfig {

	static final String BEARER = "bearer";

	@Bean
	OpenAPI jejariOpenApi() {
		return new OpenAPI()
				.info(new Info()
						.title("제자리 API")
						.version("v1")
						.description("명절 열차 공정 예매 시스템. 오류 응답은 모두 { code, message, traceId } 형식입니다.\n\n"
								+ "- 로그인: POST /api/v1/auth/login 응답의 accessToken을 오른쪽 위 Authorize에 넣습니다\n"
								+ "- 좌석 배치도·선점은 대기열 입장 토큰(X-Queue-Token)도 필요합니다\n"
								+ "- 선점·결제는 Idempotency-Key 헤더로 같은 요청을 한 번만 처리합니다"))
				.components(new Components().addSecuritySchemes(BEARER, new SecurityScheme()
						.type(SecurityScheme.Type.HTTP)
						.scheme("bearer")
						.bearerFormat("JWT")))
				.addSecurityItem(new SecurityRequirement().addList(BEARER));
	}

	@Bean
	GroupedOpenApi memberApi() {
		return GroupedOpenApi.builder()
				.group("회원")
				.pathsToMatch("/api/v1/**")
				.pathsToExclude("/api/v1/admin/**")
				.build();
	}

	@Bean
	GroupedOpenApi adminApi() {
		return GroupedOpenApi.builder()
				.group("관리자")
				.pathsToMatch("/api/v1/admin/**")
				.build();
	}
}
