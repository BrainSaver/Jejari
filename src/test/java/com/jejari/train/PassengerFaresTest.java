package com.jejari.train;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.Map;

import org.junit.jupiter.api.Test;

import com.jejari.common.config.AppPolicy;

/** 승객 유형 할인: 어른 그대로, 어린이·경로는 할인 뒤 100원 미만 버림. 인프라 없이 돕니다. */
class PassengerFaresTest {

	private final AppPolicy policy = mock(AppPolicy.class);
	private final PassengerFares fares = new PassengerFares(policy);

	PassengerFaresTest() {
		when(policy.getDouble(AppPolicy.FARE_CHILD_DISCOUNT_RATE)).thenReturn(0.5);
		when(policy.getDouble(AppPolicy.FARE_SENIOR_DISCOUNT_RATE)).thenReturn(0.3);
	}

	@Test
	void 어른은_운임표_그대로() {
		assertThat(fares.amount(59_850, "ADULT")).isEqualTo(59_850);
		assertThat(fares.amount(59_850, null)).as("유형을 안 보내면 어른").isEqualTo(59_850);
	}

	@Test
	void 어린이_경로는_할인하고_100원_미만_버림() {
		assertThat(fares.amount(59_800, "CHILD")).isEqualTo(29_900);
		assertThat(fares.amount(59_850, "CHILD")).as("29,925 → 29,900").isEqualTo(29_900);
		assertThat(fares.amount(59_800, "SENIOR")).as("41,860 → 41,800").isEqualTo(41_800);
	}

	@Test
	void 소수_오차로_100원이_내려가지_않는다() {
		// double로 10000 × 0.7을 계산하면 6999.999…가 되어 6,900원이 될 수 있다
		assertThat(fares.amount(10_000, "SENIOR")).isEqualTo(7_000);
	}

	@Test
	void 할인율이_깨져도_0원이나_마이너스_표를_만들지_않는다() {
		when(policy.getDouble(AppPolicy.FARE_CHILD_DISCOUNT_RATE)).thenReturn(1.0);
		when(policy.getDouble(AppPolicy.FARE_SENIOR_DISCOUNT_RATE)).thenReturn(-0.2);
		assertThat(fares.amount(59_800, "CHILD")).isEqualTo(59_800);
		assertThat(fares.amount(59_800, "SENIOR")).isEqualTo(59_800);
	}

	@Test
	void 등급별_유형별_표() {
		Map<String, Long> adult = new LinkedHashMap<>();
		adult.put("FIRST", 83_700L);
		adult.put("GENERAL", 59_800L);
		Map<String, Map<String, Long>> t = fares.byGrade(adult);
		assertThat(t.get("GENERAL")).containsExactly(Map.entry("ADULT", 59_800L), Map.entry("CHILD", 29_900L),
				Map.entry("SENIOR", 41_800L));
		assertThat(t.get("FIRST").get("CHILD")).isEqualTo(41_800L); // 41,850 → 41,800
		assertThat(fares.rates()).containsEntry("CHILD", new BigDecimal("0.5")).containsEntry("ADULT", BigDecimal.ZERO);
	}
}
