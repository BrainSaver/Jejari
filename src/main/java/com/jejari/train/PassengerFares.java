package com.jejari.train;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.springframework.stereotype.Component;

import com.jejari.common.config.AppPolicy;

/**
 * 승객 유형별 운임 (어른 운임 → 어린이·경로 할인 운임).
 *
 * <p>할인율은 app_policy({@code fare.child_discount_rate}, {@code fare.senior_discount_rate})에서 읽고,
 * 할인 운임은 100원 미만을 버립니다 (코레일 방식). 어른은 운임표 값 그대로입니다.
 * 좌석 선점(SeatHoldService)이 금액을 확정할 때와 운행 상세(TRN-03)가 미리 보여 줄 때 같은 계산을 써서
 * 화면 합계와 결제 금액이 어긋나지 않게 합니다.
 */
@Component
public class PassengerFares {

	/** 화면에 보여 줄 순서 */
	public static final List<String> TYPES = List.of("ADULT", "CHILD", "SENIOR");

	private static final BigDecimal HUNDRED = BigDecimal.valueOf(100);

	private final AppPolicy policy;

	public PassengerFares(AppPolicy policy) {
		this.policy = policy;
	}

	/** 그 유형의 할인율 (0 이상 1 미만). 어른·모르는 유형은 0 */
	public BigDecimal rate(String passengerType) {
		String key = switch (passengerType == null ? "ADULT" : passengerType) {
			case "CHILD" -> AppPolicy.FARE_CHILD_DISCOUNT_RATE;
			case "SENIOR" -> AppPolicy.FARE_SENIOR_DISCOUNT_RATE;
			default -> null;
		};
		if (key == null) {
			return BigDecimal.ZERO;
		}
		// double을 그대로 곱하면 0.3 같은 값이 0.29999…가 되어 100원 단위가 한 칸 내려갈 수 있다 → 문자열로 바꿔 BigDecimal
		BigDecimal r = new BigDecimal(Double.toString(policy.getDouble(key)));
		if (r.signum() < 0 || r.compareTo(BigDecimal.ONE) >= 0) {
			return BigDecimal.ZERO; // 관리자 화면이 0~0.7로 막지만, 값이 깨져도 0원·마이너스 표는 만들지 않는다
		}
		return r;
	}

	/** 어른 운임에 할인을 적용한 금액. 할인이 있으면 100원 미만 버림 */
	public long amount(long adultFare, String passengerType) {
		BigDecimal r = rate(passengerType);
		if (r.signum() == 0) {
			return adultFare;
		}
		BigDecimal discounted = BigDecimal.valueOf(adultFare).multiply(BigDecimal.ONE.subtract(r));
		return discounted.divide(HUNDRED, 0, RoundingMode.FLOOR).multiply(HUNDRED).longValueExact();
	}

	/** 등급별 어른 운임 → 등급별·유형별 운임 */
	public Map<String, Map<String, Long>> byGrade(Map<String, Long> adultByGrade) {
		Map<String, Map<String, Long>> out = new LinkedHashMap<>();
		adultByGrade.forEach((grade, adult) -> {
			Map<String, Long> m = new LinkedHashMap<>();
			TYPES.forEach(t -> m.put(t, amount(adult, t)));
			out.put(grade, m);
		});
		return out;
	}

	/** 유형별 할인율 (화면 안내 "어린이 50% 할인"용) */
	public Map<String, BigDecimal> rates() {
		Map<String, BigDecimal> m = new LinkedHashMap<>();
		TYPES.forEach(t -> m.put(t, rate(t)));
		return m;
	}
}
