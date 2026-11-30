package com.jejari.common.web;

import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.not;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springdoc.core.configuration.SpringDocConfiguration;
import org.springdoc.core.properties.SpringDocConfigProperties;
import org.springdoc.core.properties.SwaggerUiConfigProperties;
import org.springdoc.core.properties.SwaggerUiOAuthProperties;
import org.springdoc.webmvc.core.configuration.MultipleOpenApiSupportConfiguration;
import org.springdoc.webmvc.core.configuration.SpringDocWebMvcConfiguration;
import org.springdoc.webmvc.ui.SwaggerConfig;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.http.HttpHeaders;

import com.jejari.auth.ActorType;
import com.jejari.auth.AdminRole;
import com.jejari.auth.jwt.AccessTokenIssuer;
import com.jejari.support.WebSecurityTestConfig;
import com.jejari.train.TrainQueryService;
import com.jejari.train.web.TrainController;

/**
 * API 문서(springdoc). 원본은 관리자 경로 아래라 관리자 토큰이 있어야 받고, springdoc 기본 화면은 꺼져 있다.
 * DB 없이 MVC 슬라이스로 돈다. springdoc 자동 설정은 슬라이스에 기본으로 들어오지 않아 직접 넣는다.
 */
class OpenApiDocsWebTest {

	static final String SID = "3f2b8c1e-1111-4222-8333-444455556666";

	@ImportAutoConfiguration({SpringDocConfiguration.class, SpringDocConfigProperties.class,
			SpringDocWebMvcConfiguration.class, MultipleOpenApiSupportConfiguration.class,
			SwaggerConfig.class, SwaggerUiConfigProperties.class, SwaggerUiOAuthProperties.class})
	@WebSecurityTestConfig
	@Import({OpenApiConfig.class, TrainController.class})
	abstract static class Base {
		@Autowired
		MockMvc mvc;

		@Autowired
		AccessTokenIssuer issuer;

		@MockitoBean
		TrainQueryService trains;

		String admin() {
			return "Bearer " + issuer.issue(ActorType.ADMIN, 7L, SID, AdminRole.VIEWER).value();
		}

		String member() {
			return "Bearer " + issuer.issue(ActorType.MEMBER, 7L, SID).value();
		}
	}

	@Nested
	@DisplayName("기본값 (켜짐, 관리자만)")
	@WebMvcTest(controllers = TrainController.class)
	class AdminOnly extends Base {

		@Test
		void 관리자_토큰이면_회원_문서에_열차_조회_태그와_경로가_있다() throws Exception {
			mvc.perform(get("/api/v1/admin/api-docs/member").header(HttpHeaders.AUTHORIZATION, admin()))
					.andExpect(status().isOk())
					.andExpect(jsonPath("$.info.title").value("제자리 API"))
					.andExpect(jsonPath("$.tags[?(@.name == '열차 조회')]").exists())
					.andExpect(jsonPath("$.paths['/api/v1/stations'].get").exists())
					.andExpect(jsonPath("$.components.securitySchemes.bearer.scheme").value("bearer"));
		}

		@Test
		void 관리자_문서에는_회원_경로가_없다() throws Exception {
			mvc.perform(get("/api/v1/admin/api-docs/admin").header(HttpHeaders.AUTHORIZATION, admin()))
					.andExpect(status().isOk())
					.andExpect(content().string(not(containsString("/api/v1/stations"))));
		}

		@Test
		void 토큰이_없으면_401_회원_토큰이면_403() throws Exception {
			mvc.perform(get("/api/v1/admin/api-docs/member")).andExpect(status().isUnauthorized());
			mvc.perform(get("/api/v1/admin/api-docs")).andExpect(status().isUnauthorized());
			mvc.perform(get("/api/v1/admin/api-docs/member").header(HttpHeaders.AUTHORIZATION, member()))
					.andExpect(status().isForbidden());
		}

		@Test
		void 예전_공개_주소와_springdoc_기본_화면은_없다() throws Exception {
			mvc.perform(get("/v3/api-docs")).andExpect(status().isNotFound());
			mvc.perform(get("/swagger-ui/index.html")).andExpect(status().isNotFound());
		}

		@Test
		void 관리자_화면이_쓰는_Swagger_UI_파일은_받을_수_있다() throws Exception {
			mvc.perform(get("/webjars/swagger-ui/swagger-ui-bundle.js")).andExpect(status().isOk());
			mvc.perform(get("/webjars/swagger-ui/swagger-ui.css")).andExpect(status().isOk());
		}
	}

	@Nested
	@DisplayName("JEJARI_API_DOCS=false")
	@WebMvcTest(controllers = TrainController.class, properties = "JEJARI_API_DOCS=false")
	class Disabled extends Base {

		@Test
		void 관리자_토큰이어도_문서가_없다() throws Exception {
			mvc.perform(get("/api/v1/admin/api-docs/member").header(HttpHeaders.AUTHORIZATION, admin()))
					.andExpect(status().isNotFound());
		}
	}
}
