package com.jejari.demo;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.core.JdbcTemplate;

/** 시연 매크로 버튼 스위치: Y일 때만 켜짐, 행이 없거나 못 읽으면 끔 */
class DemoSwitchTest {

	private static DemoSwitch with(List<String> rows) {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.queryForList(anyString(), eq(String.class), any(Object[].class))).thenReturn(rows);
		return new DemoSwitch(jdbc);
	}

	@Test
	void Y면_켜지고_N이나_행이_없으면_끈다() {
		assertThat(with(List.of("Y")).macroButton()).isTrue();
		assertThat(with(List.of(" y ")).macroButton()).isTrue();
		assertThat(with(List.of("N")).macroButton()).isFalse();
		assertThat(with(List.of()).macroButton()).isFalse();
	}

	@Test
	void DB를_못_읽으면_끈다() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.queryForList(anyString(), eq(String.class), any(Object[].class)))
				.thenThrow(new DataAccessResourceFailureException("down"));
		assertThat(new DemoSwitch(jdbc).macroButton()).isFalse();
	}

	@Test
	void 관리자_화면은_Y_N만_받는다() {
		assertThat(with(List.of()).allowedValues().get(DemoSwitch.MACRO_BUTTON)).containsExactlyInAnyOrder("Y", "N");
	}
}
