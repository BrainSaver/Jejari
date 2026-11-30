package com.jejari.payment;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalDouble;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;

import com.jejari.queue.domain.PolicyProvider;
import com.jejari.queue.domain.RiskPenaltyService;
import com.jejari.queue.port.MemberIdentityPort;
import com.jejari.queue.port.MemberIdentityPort.MemberIdentity;
import com.jejari.queue.port.RiskScoreFallbackPort;
import com.jejari.risk.RiskPolicy;
import com.jejari.risk.batch.RiskPolicySource;
import com.jejari.risk.check.RiskCheckStore;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

/** 결제 단계 차단 (11-23 보강 7번): 기준 이상이면 막고, 점수를 모르면 통과, 스위치로 끈다. Redis·DB 없이. */
class PaymentRiskGuardTest {

	static final MemberIdentity ACTIVE = new MemberIdentity(7, "ACTIVE", "ci-7", List.of("pay-1"), List.of("dev-1"));
	static final MemberIdentity RESTRICTED = new MemberIdentity(8, "RESTRICTED", "ci-8", List.of(), List.of());

	@SuppressWarnings("unchecked")
	static <T> ObjectProvider<T> provider(T value) {
		ObjectProvider<T> p = mock(ObjectProvider.class);
		when(p.getIfAvailable()).thenReturn(value);
		return p;
	}

	static class MutableClock extends Clock {
		Instant now = Instant.parse("2026-11-23T06:00:00Z");

		@Override
		public ZoneId getZone() {
			return ZoneId.of("Asia/Seoul");
		}

		@Override
		public Clock withZone(ZoneId zone) {
			return this;
		}

		@Override
		public Instant instant() {
			return now;
		}
	}

	MemberIdentityPort members = mock(MemberIdentityPort.class);
	RiskPenaltyService risk = mock(RiskPenaltyService.class);
	RiskPolicySource rules = mock(RiskPolicySource.class);
	SimpleMeterRegistry meters = new SimpleMeterRegistry();
	MutableClock clock = new MutableClock();

	@BeforeEach
	void setUp() {
		when(members.find(7)).thenReturn(Optional.of(ACTIVE));
		when(rules.current()).thenReturn(RiskPolicy.defaults()); // case_threshold 80
	}

	PaymentRiskGuard guard(boolean enabled) {
		return new PaymentRiskGuard(provider(members), provider(risk), rules, meters, clock, enabled);
	}

	double count(String result) {
		var c = meters.find("jejari.payment.risk.check").tag("result", result).counter();
		return c == null ? 0 : c.count();
	}

	@Nested
	@DisplayName("판정")
	class Decision {

		@Test
		void 기준_바로_아래는_통과한다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(79.99));
			var v = guard(true).check(7);
			assertThat(v.blocked()).isFalse();
			assertThat(v.threshold()).isEqualTo(80);
			assertThat(count("passed")).isEqualTo(1);
		}

		@Test
		void 기준과_같으면_막는다_케이스가_열리는_점수와_같게() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(80));
			var v = guard(true).check(7);
			assertThat(v.blocked()).isTrue();
			assertThat(v.score()).isEqualTo(80);
			assertThat(count("blocked")).isEqualTo(1);
		}

		@Test
		void 관리자가_기준을_바꾸면_따라간다() {
			when(rules.current()).thenReturn(RiskPolicy.fromMap(Map.of("risk.rule.case_threshold", "60")));
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(65));
			assertThat(guard(true).check(7).blocked()).isTrue();
		}

		@Test
		void 점수를_모르면_통과하고_unknown으로_센다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.empty());
			var v = guard(true).check(7);
			assertThat(v.blocked()).isFalse();
			assertThat(v.score()).isNaN();
			assertThat(count("unknown")).isEqualTo(1);
		}

		@Test
		void 회원_정보를_못_읽어도_통과한다() {
			when(members.find(7)).thenThrow(new IllegalStateException("DB down"));
			assertThat(guard(true).check(7).blocked()).isFalse();
			assertThat(count("unknown")).isEqualTo(1);
		}

		@Test
		void 회원이_없으면_통과한다_결제_트랜잭션이_따로_거절() {
			assertThat(guard(true).check(999).blocked()).isFalse();
		}

		@Test
		void 스위치를_끄면_점수를_보지도_않는다() {
			var v = guard(false).check(7);
			assertThat(v.blocked()).isFalse();
			assertThat(count("off")).isEqualTo(1);
			verify(risk, times(0)).knownScore(ACTIVE);
		}
	}

	/** 선점 단계 차단 (§2.1-0a): 결제와 같은 판정, 지표만 따로 */
	@Nested
	@DisplayName("선점 단계")
	class Hold {

		double holdCount(String result) {
			var c = meters.find(PaymentRiskGuard.HOLD_METER).tag("result", result).counter();
			return c == null ? 0 : c.count();
		}

		@Test
		void 제한_계정은_선점에서_막힌다() {
			when(members.find(8)).thenReturn(Optional.of(RESTRICTED));
			when(risk.knownScore(RESTRICTED)).thenReturn(OptionalDouble.of(100));
			assertThat(guard(true).checkHold(8).blocked()).isTrue();
			assertThat(holdCount("blocked")).isEqualTo(1);
			assertThat(count("blocked")).isZero(); // 결제 지표는 건드리지 않음
		}

		@Test
		void 기준_아래는_선점_통과() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(79));
			assertThat(guard(true).checkHold(7).blocked()).isFalse();
			assertThat(holdCount("passed")).isEqualTo(1);
		}

		@Test
		void 점수를_모르면_선점도_통과() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.empty());
			assertThat(guard(true).checkHold(7).blocked()).isFalse();
			assertThat(holdCount("unknown")).isEqualTo(1);
		}

		@Test
		void 결제_차단을_끄면_선점_차단도_꺼진다() {
			assertThat(guard(false).checkHold(7).blocked()).isFalse();
			assertThat(holdCount("off")).isEqualTo(1);
		}

		// 걸린 사람 처리 흐름(§7.5-6)과 맞춤: 선점은 blocked && !selfCheck만 막는다

		RiskCheckStore store = mock(RiskCheckStore.class);

		PaymentRiskGuard withStore() {
			PaymentRiskGuard g = guard(true);
			g.setChecks(provider(store));
			return g;
		}

		@Test
		void 오늘_처음_걸린_ACTIVE_회원은_선점하고_결제에서_재확인() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(90));
			when(store.canSelfCheck(7)).thenReturn(true);
			var v = withStore().checkHold(7);
			assertThat(v.blocked()).isFalse();
			assertThat(v.selfCheck()).isTrue();
			assertThat(holdCount("self_check")).isEqualTo(1);
			assertThat(holdCount("blocked")).isZero();
		}

		@Test
		void 케이스로_멈춘_ACTIVE_회원도_오늘_첫번째면_선점() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(10));
			when(store.paused(7)).thenReturn(true);
			when(store.canSelfCheck(7)).thenReturn(true);
			var v = withStore().checkHold(7);
			assertThat(v.blocked()).isFalse();
			assertThat(v.paused()).isTrue();
			assertThat(v.selfCheck()).isTrue();
		}

		@Test
		void 오늘_재확인을_이미_쓴_회원은_선점에서_막힌다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(90));
			when(store.canSelfCheck(7)).thenReturn(false);
			var v = withStore().checkHold(7);
			assertThat(v.blocked()).isTrue();
			assertThat(v.selfCheck()).isFalse();
			assertThat(holdCount("blocked")).isEqualTo(1);
		}

		@Test
		void 케이스로_멈추고_오늘_기회를_쓴_회원은_점수가_낮아도_선점에서_막힌다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(10));
			when(store.paused(7)).thenReturn(true);
			when(store.canSelfCheck(7)).thenReturn(false);
			assertThat(withStore().checkHold(7).blocked()).isTrue();
		}

		@Test
		void 제한_회원은_재확인_기회와_상관없이_선점에서_막힌다() {
			when(members.find(8)).thenReturn(Optional.of(RESTRICTED));
			when(risk.knownScore(RESTRICTED)).thenReturn(OptionalDouble.of(100));
			when(store.canSelfCheck(8)).thenReturn(true);
			var v = withStore().checkHold(8);
			assertThat(v.blocked()).isTrue();
			assertThat(v.selfCheck()).isFalse();
		}

		@Test
		void 재확인을_통과한_회원은_통과_시간_안에_선점() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(95));
			when(store.passed(7)).thenReturn(true);
			assertThat(withStore().checkHold(7).blocked()).isFalse();
			assertThat(holdCount("passed")).isEqualTo(1);
		}

		@Test
		void 선점_판정은_결제_지표를_건드리지_않는다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(90));
			when(store.canSelfCheck(7)).thenReturn(true);
			withStore().checkHold(7);
			assertThat(count("self_check") + count("blocked") + count("passed")).isZero();
		}
	}

	@Nested
	@DisplayName("기준 캐시")
	class ThresholdCache {

		@Test
		void 기준은_30초_동안_다시_읽지_않는다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(10));
			PaymentRiskGuard g = guard(true);
			g.check(7);
			clock.now = clock.now.plus(Duration.ofSeconds(29));
			g.check(7);
			verify(rules, times(1)).current();
			clock.now = clock.now.plus(Duration.ofSeconds(1));
			g.check(7);
			verify(rules, times(2)).current();
		}
	}

	/** RiskPenaltyService.knownScore: 대기열 score()와 같은 규칙, 다만 못 읽으면 빈 값 */
	@Nested
	@DisplayName("점수 읽기")
	class ScoreRead {

		@SuppressWarnings("unchecked")
		ValueOperations<String, String> ops = mock(ValueOperations.class);
		StringRedisTemplate redis = mock(StringRedisTemplate.class);
		RiskScoreFallbackPort fallback = mock(RiskScoreFallbackPort.class);
		RiskPenaltyService svc;

		@BeforeEach
		void setUp() {
			when(redis.opsForValue()).thenReturn(ops);
			svc = new RiskPenaltyService(redis, mock(PolicyProvider.class), fallback, clock, Duration.ofMinutes(30));
		}

		@Test
		void 캐시가_있으면_CI_결제수단_기기_중_최댓값() {
			when(ops.multiGet(anyCollection())).thenReturn(Arrays.asList("20", "85", null, "2026-11-23T05:59:00Z"));
			assertThat(svc.knownScore(ACTIVE)).hasValue(85);
		}

		@Test
		void 이용_제한_계정은_100점() {
			assertThat(svc.knownScore(RESTRICTED)).hasValue(100);
		}

		@Test
		void Redis가_죽으면_빈_값_대기열처럼_100점이_아님() {
			when(ops.multiGet(anyCollection())).thenThrow(new RedisConnectionFailureException("down"));
			assertThat(svc.knownScore(ACTIVE)).isEmpty();
		}

		@Test
		void 동기화_표시가_없으면_Oracle에서_읽는다() {
			when(ops.multiGet(anyCollection())).thenReturn(Arrays.asList(null, null, null, null));
			when(fallback.maxScore(ACTIVE)).thenReturn(42.0);
			assertThat(svc.knownScore(ACTIVE)).hasValue(42);
		}

		@Test
		void 표시도_없고_Oracle도_실패하면_빈_값() {
			when(ops.multiGet(anyCollection())).thenReturn(Arrays.asList(null, null, null, null));
			when(fallback.maxScore(ACTIVE)).thenThrow(new IllegalStateException("oracle down"));
			assertThat(svc.knownScore(ACTIVE)).isEmpty();
		}
	}

	@Nested
	@DisplayName("자동 멈춤·본인 재확인 (11-30)")
	class SelfCheck {
		RiskCheckStore store = mock(RiskCheckStore.class);

		PaymentRiskGuard withStore() {
			PaymentRiskGuard g = guard(true);
			g.setChecks(provider(store));
			return g;
		}

		@Test
		void 케이스로_멈춘_회원은_점수가_낮아도_막고_오늘_첫번째면_재확인() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(10));
			when(store.paused(7)).thenReturn(true);
			when(store.canSelfCheck(7)).thenReturn(true);
			var v = withStore().check(7);
			assertThat(v.blocked()).isTrue();
			assertThat(v.paused()).isTrue();
			assertThat(v.selfCheck()).isTrue();
			assertThat(count("self_check")).isEqualTo(1);
		}

		@Test
		void 점수가_기준_이상이어도_오늘_첫번째면_좌석을_두고_재확인() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(90));
			when(store.canSelfCheck(7)).thenReturn(true);
			var v = withStore().check(7);
			assertThat(v.blocked()).isTrue();
			assertThat(v.paused()).isFalse();
			assertThat(v.selfCheck()).isTrue();
		}

		@Test
		void 재확인을_통과하면_점수가_높아도_결제를_이어_간다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(95));
			when(store.passed(7)).thenReturn(true);
			when(store.paused(7)).thenReturn(true);
			var v = withStore().check(7);
			assertThat(v.blocked()).isFalse();
			assertThat(v.score()).isEqualTo(95);
			assertThat(count("passed")).isEqualTo(1);
		}

		@Test
		void 오늘_기회를_썼으면_관리자만_좌석은_원래대로_풀림() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(10));
			when(store.paused(7)).thenReturn(true);
			when(store.canSelfCheck(7)).thenReturn(false);
			var v = withStore().check(7);
			assertThat(v.blocked()).isTrue();
			assertThat(v.selfCheck()).isFalse();
			assertThat(count("blocked")).isEqualTo(1);
		}

		@Test
		void 이용_제한_회원은_통과_표시가_있어도_막고_재확인도_없다() {
			when(members.find(8)).thenReturn(Optional.of(RESTRICTED));
			when(risk.knownScore(RESTRICTED)).thenReturn(OptionalDouble.of(100));
			when(store.passed(8)).thenReturn(true);
			when(store.canSelfCheck(8)).thenReturn(true);
			var v = withStore().check(8);
			assertThat(v.blocked()).isTrue();
			assertThat(v.selfCheck()).isFalse();
		}

		@Test
		void 멈춤_상태를_못_읽으면_점수만_본다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(10));
			when(store.passed(7)).thenThrow(new RedisConnectionFailureException("down"));
			var v = withStore().check(7);
			assertThat(v.blocked()).isFalse();
		}

		@Test
		void 판단만_할_때는_지표를_남기지_않는다() {
			when(risk.knownScore(ACTIVE)).thenReturn(OptionalDouble.of(90));
			when(store.canSelfCheck(7)).thenReturn(true);
			assertThat(withStore().evaluate(7).blocked()).isTrue();
			assertThat(count("self_check") + count("blocked") + count("passed")).isZero();
		}
	}
}
