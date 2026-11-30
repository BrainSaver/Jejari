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

import com.jejari.support.WebSecurityTestConfig;
import com.jejari.train.TrainQueryService;
import com.jejari.train.web.TrainController;

/**
 * API 문서(springdoc). 켜면 컨트롤러의 @Tag·경로가 문서에 들어가고, 기본값(꺼짐)이면 문서 경로가 없다.
 * DB 없이 MVC 슬라이스로 돈다. springdoc 자동 설정은 슬라이스에 기본으로 들어오지 않아 직접 넣는다.
 */
class OpenApiDocsWebTest {

	@ImportAutoConfiguration({SpringDocConfiguration.class, SpringDocConfigProperties.class,
			SpringDocWebMvcConfiguration.class, MultipleOpenApiSupportConfiguration.class,
			SwaggerConfig.class, SwaggerUiConfigProperties.class, SwaggerUiOAuthProperties.class})
	@WebSecurityTestConfig
	@Import({OpenApiConfig.class, TrainController.class})
	abstract static class Base {
		@Autowired
		MockMvc mvc;

		@MockitoBean
		TrainQueryService trains;
	}

	@Nested
	@DisplayName("켜면 (개발 모드·JEJARI_API_DOCS=true)")
	@WebMvcTest(controllers = TrainController.class,
			properties = {"springdoc.api-docs.enabled=true", "springdoc.swagger-ui.enabled=true"})
	class Enabled extends Base {

		@Test
		void 회원_문서에_열차_조회_태그와_경로가_있고_로그인_없이_열린다() throws Exception {
			mvc.perform(get("/v3/api-docs/회원"))
					.andExpect(status().isOk())
					.andExpect(jsonPath("$.info.title").value("제자리 API"))
					.andExpect(jsonPath("$.tags[?(@.name == '열차 조회')]").exists())
					.andExpect(jsonPath("$.paths['/api/v1/stations'].get").exists())
					.andExpect(jsonPath("$.components.securitySchemes.bearer.scheme").value("bearer"));
		}

		@Test
		void 관리자_문서에는_회원_경로가_없다() throws Exception {
			mvc.perform(get("/v3/api-docs/관리자"))
					.andExpect(status().isOk())
					.andExpect(content().string(not(containsString("/api/v1/stations"))));
		}

		@Test
		void 스웨거_화면이_열린다() throws Exception {
			mvc.perform(get("/swagger-ui/index.html")).andExpect(status().isOk());
		}
	}

	@Nested
	@DisplayName("기본값 (운영·공용 서버)")
	@WebMvcTest(controllers = TrainController.class)
	class DisabledByDefault extends Base {

		@Test
		void 문서와_스웨거_화면이_없다() throws Exception {
			mvc.perform(get("/v3/api-docs")).andExpect(status().isNotFound());
			mvc.perform(get("/v3/api-docs/회원")).andExpect(status().isNotFound());
			mvc.perform(get("/swagger-ui/index.html")).andExpect(status().isNotFound());
		}
	}
}
