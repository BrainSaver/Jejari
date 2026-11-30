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
 *   <li><b>관리자만 본다.</b> 원본 JSON은 {@code /api/v1/admin/api-docs/member}, {@code /api/v1/admin/api-docs/admin}이라
 *       SecurityConfig의 {@code /api/v1/admin/**} 규칙(ADMIN)이 그대로 막는다. 화면은 관리자 화면의 "API 문서" 메뉴
 *       ({@code frontend/src/admin/ApiDocs.jsx})가 관리자 토큰을 붙여 원본을 받아 Swagger UI로 그린다.</li>
 *   <li>springdoc 기본 화면({@code /swagger-ui.html})은 끈다. 브라우저 주소 이동에는 Bearer 토큰이 실리지 않아 원본을 못 받기 때문이다.
 *       화면용 js·css는 webjar({@code /webjars/swagger-ui/…})로 나가는데, API 목록이 없는 공용 파일이라 열려 있어도 된다.</li>
 *   <li>문서를 볼 수 있어도 API 호출 권한은 그대로다. 회원 API를 시험하려면 회원 로그인 응답의 accessToken을 "Authorize"에 넣는다.</li>
 *   <li>통째로 끄려면 {@code JEJARI_API_DOCS=false}.</li>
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
								+ "- 회원 API: POST /api/v1/auth/login 응답의 accessToken을 오른쪽 위 Authorize에 넣습니다 (관리자 API에는 지금 관리자 토큰이 자동으로 붙습니다)\n"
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
				.group("member")
				.displayName("회원")
				.pathsToMatch("/api/v1/**")
				.pathsToExclude("/api/v1/admin/**")
				.build();
	}

	@Bean
	GroupedOpenApi adminApi() {
		return GroupedOpenApi.builder()
				.group("admin")
				.displayName("관리자")
				.pathsToMatch("/api/v1/admin/**")
				.build();
	}
}
