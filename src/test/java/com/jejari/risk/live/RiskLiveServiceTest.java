package com.jejari.risk.live;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;
import java.util.List;

import org.junit.jupiter.api.Test;

import com.jejari.risk.RiskEngine;
import com.jejari.risk.RiskPolicy;
import com.jejari.risk.RiskSignals;
import com.jejari.risk.SubjectType;
import com.jejari.risk.batch.RiskScoreNow.Preview;
import com.jejari.risk.live.RiskLiveService.Live;
import com.jejari.risk.live.RiskLiveService.Rule;

class RiskLiveServiceTest {

	private static final Instant NOW = Instant.parse("2026-12-02T06:00:00Z");
	private final RiskPolicy policy = RiskPolicy.defaults();
	private final RiskEngine engine = new RiskEngine(policy);

	private Preview preview(SubjectType type, long fastIntervals, long inhumanSteps, long intervals) {
		RiskSignals s = new RiskSignals(type, "ab".repeat(32), NOW.minusSeconds(600), intervals, fastIntervals, intervals > 0 ? 800 : 0, intervals > 0 ? 5 : 0, 0,
				0, 0, 0, 0, 0, 0, null, 1, 0, 0L, 0, 0, 0, false, inhumanSteps, 0);
		return new Preview(type, engine.score(s, null, NOW));
	}

	@Test
	void 케이스_규칙_8개를_정해진_순서로_대상_중_가장_많이_걸린_값으로() {
		Live live = RiskLiveService.build(policy,
				List.of(preview(SubjectType.CI, 23, 0, 40), preview(SubjectType.DEVICE, 0, 1, 0)), NOW);

		assertThat(live.rules()).extracting(Rule::rule).containsExactly("FAST_CLICK", "SAME_SEAT_RETRY",
				"CANCEL_AFTER_PAY", "MULTI_ACCOUNT_SYNC", "REGULAR_INTERVAL", "LINEAR_MOUSE", "HEADLESS_HOLD", "INHUMAN_STEP");
		Rule fast = live.rules().get(0);
		assertThat(fast.observed()).isEqualTo(23);
		assertThat(fast.threshold()).isEqualTo(policy.fastClick().threshold());
		assertThat(fast.points()).isEqualTo(policy.fastClick().points());
		assertThat(fast.subject()).isEqualTo("CI");
		// 점수는 아직 0이어도 문턱에 더 가까운 대상 (기기에서 1번)
		Rule step = live.rules().get(7);
		assertThat(step.points()).isZero();
		assertThat(step.observed()).isEqualTo(1);
		assertThat(step.subject()).isEqualTo("DEVICE");
		// 일정 간격은 간격 수와 변동계수 (평균 800ms, 표준편차 5ms → 0.00625)
		Rule regular = live.rules().get(4);
		assertThat(regular.observed()).isEqualTo(40);
		assertThat(regular.threshold()).isEqualTo(policy.regularMinSamples());
		assertThat(regular.cv()).isLessThan(regular.maxCv());
		assertThat(regular.points()).isEqualTo(policy.regularPoints());
		assertThat(live.caseLikely()).isTrue();
		assertThat(live.trigger()).isEqualTo("RULE");
		assertThat(live.score().doubleValue()).isPositive();
		// 점수만 올리는 신호: 가입 7일 미만(NEW_ACCOUNT)은 케이스 규칙이 아니라 extras로
		assertThat(live.extras()).extracting(RiskLiveService.Extra::rule).contains("NEW_ACCOUNT");
		assertThat(live.extras()).extracting(RiskLiveService.Extra::rule).doesNotContain("FAST_CLICK", "REGULAR_INTERVAL");
	}

	@Test
	void 점수만으로_80을_넘으면_점수_문턱으로_케이스() {
		// 연결 계정 4 (+20) · 조회 없이 대기열 (+30) · 카드 3장 거절 (+30) · 가입 7일 미만 (+5) = 85, 케이스 규칙은 0
		RiskSignals s = new RiskSignals(SubjectType.CI, "cd".repeat(32), NOW.minusSeconds(600), 0, 0, 0, 0, 0,
				0, 0, 0, 0, 0, 0, null, 4, 0, 0L, 0, 0, 0, true, 0, 3);
		Live live = RiskLiveService.build(policy, List.of(new Preview(SubjectType.CI, engine.score(s, null, NOW))), NOW);
		assertThat(live.score().doubleValue()).isGreaterThanOrEqualTo(80);
		assertThat(live.trigger()).isEqualTo("RISK_THRESHOLD");
		assertThat(live.rules()).allSatisfy(r -> assertThat(r.points()).isZero());
		assertThat(live.extras()).extracting(RiskLiveService.Extra::rule)
				.contains("LINKED_ACCOUNTS", "NO_SEARCH_ENTRY", "DECLINED_CARDS", "NEW_ACCOUNT");
	}

	@Test
	void 대상이_없으면_모두_0() {
		Live live = RiskLiveService.build(policy, List.of(), NOW);
		assertThat(live.rules()).hasSize(8).allSatisfy(r -> {
			assertThat(r.points()).isZero();
			assertThat(r.observed()).isZero();
			assertThat(r.threshold()).isPositive();
		});
		assertThat(live.caseLikely()).isFalse();
	}

	@Test
	void 화면_매크로_시험_계정만() {
		assertThat(RiskLiveService.MACRO_ACCOUNT.matcher("macroab12cd@loadtest.example.com").matches()).isTrue();
		assertThat(RiskLiveService.MACRO_ACCOUNT.matcher("screenab12@loadtest.example.com").matches()).isTrue();
		assertThat(RiskLiveService.MACRO_ACCOUNT.matcher("ltab12x3@loadtest.example.com").matches()).isFalse();
		assertThat(RiskLiveService.MACRO_ACCOUNT.matcher("macro@gmail.com").matches()).isFalse();
		assertThat(RiskLiveService.MACRO_ACCOUNT.matcher("hong@loadtest.example.com").matches()).isFalse();
	}
}
