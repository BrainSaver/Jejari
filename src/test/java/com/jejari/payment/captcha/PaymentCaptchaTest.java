package com.jejari.payment.captcha;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.LinkedHashSet;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.data.redis.core.ZSetOperations;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import com.jejari.payment.PaymentRiskGuard.Verdict;
import com.jejari.payment.captcha.CaptchaVerifier.Result;
import com.jejari.payment.captcha.PaymentCaptcha.Outcome;
import com.jejari.risk.check.RiskCheckStore;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

/**
 * 결제 전 캡챠 (concurrency.md §7.5-8): 누구에게 요구하나, 토큰 확인 결과에 따라 이어 가나·막나·좌석을 푸나. Redis·DB·Cloudflare 없이.
 * 기준: 2026-11-30 봇 대결에서 botc 35점·botrotate 5점(새 계정)이 걸려야 하고, 오래된 평범한 계정은 안 걸려야 한다.
 */
class PaymentCaptchaTest {

	static final Clock CLOCK = Clock.fixed(Instant.parse("2026-11-30T06:00:00Z"), ZoneId.of("Asia/Seoul"));
	static final LocalDateTime NOW = LocalDateTime.now(CLOCK);
	static final long M = 7, R = 100;

	CaptchaVerifier verifier = mock(CaptchaVerifier.class);
	StringRedisTemplate redis = mock(StringRedisTemplate.class);
	@SuppressWarnings("unchecked")
	ValueOperations<String, String> ops = mock(ValueOperations.class);
	JdbcTemplate jdbc = mock(JdbcTemplate.class);
	RiskCheckStore store = mock(RiskCheckStore.class);
	SimpleMeterRegistry meters = new SimpleMeterRegistry();
	Map<String, Long> fails = new HashMap<>();
	@SuppressWarnings("unchecked")
	ZSetOperations<String, String> zset = mock(ZSetOperations.class);
	Map<String, Double> pending = new TreeMap<>(); // captcha:pending
	com.jejari.seat.SeatReleaseService seatRelease = mock(com.jejari.seat.SeatReleaseService.class);

	@SuppressWarnings("unchecked")
	ObjectProvider<RiskCheckStore> checks = mock(ObjectProvider.class);

	@BeforeEach
	void setUp() {
		when(redis.opsForValue()).thenReturn(ops);
		when(ops.increment(anyString())).thenAnswer(a -> fails.merge(a.getArgument(0), 1L, Long::sum));
		when(redis.delete(anyString())).thenAnswer(a -> fails.remove(a.getArgument(0)) != null);
		when(checks.getIfAvailable()).thenReturn(store);
		when(redis.opsForZSet()).thenReturn(zset);
		when(zset.addIfAbsent(eq(PaymentCaptcha.PENDING_KEY), anyString(), org.mockito.ArgumentMatchers.anyDouble()))
				.thenAnswer(a -> pending.putIfAbsent(a.getArgument(1), a.getArgument(2)) == null);
		when(zset.remove(eq(PaymentCaptcha.PENDING_KEY), any())).thenAnswer(a -> pending.remove((String) a.getArgument(1)) != null ? 1L : 0L);
		when(zset.rangeByScore(eq(PaymentCaptcha.PENDING_KEY), org.mockito.ArgumentMatchers.anyDouble(),
				org.mockito.ArgumentMatchers.anyDouble(), anyLong(), anyLong())).thenAnswer(a -> {
					double max = a.getArgument(2);
					var out = new LinkedHashSet<String>();
					pending.forEach((k, v) -> {
						if (v <= max) out.add(k);
					});
					return out;
				});
		joined(NOW.minusDays(30)); // 기본: 오래된 계정
	}

	@SuppressWarnings("unchecked")
	void joined(LocalDateTime at) {
		when(jdbc.query(anyString(), any(RowMapper.class), anyLong())).thenReturn(List.of(at));
	}

	PaymentCaptcha captcha(boolean enabled) {
		return new PaymentCaptcha(verifier, redis, jdbc, checks, meters, CLOCK, enabled, "site", "secret", 30, 7, 3, 120);
	}

	PaymentCaptcha captchaAt(Clock clock) {
		return new PaymentCaptcha(verifier, redis, jdbc, checks, meters, clock, true, "site", "secret", 30, 7, 3, 120);
	}

	static Verdict score(double s) {
		return new Verdict(false, s, 80);
	}

	double count(String result) {
		var c = meters.find("jejari.payment.captcha").tag("result", result).counter();
		return c == null ? 0 : c.count();
	}

	@Nested
	@DisplayName("누구에게 요구하나")
	class Who {

		@Test
		void 꺼져_있으면_아무에게도_안_묻는다() {
			assertThat(captcha(false).check(M, R, score(99), null)).isEqualTo(Outcome.PROCEED);
			assertThat(count("off")).isEqualTo(1);
			assertThat(captcha(false).config().enabled()).isFalse();
		}

		@Test
		void 켰어도_키가_없으면_끈다() {
			var c = new PaymentCaptcha(verifier, redis, jdbc, checks, meters, CLOCK, true, "", "", 30, 7, 3, 120);
			assertThat(c.config().enabled()).isFalse();
			assertThat(c.check(M, R, score(99), null)).isEqualTo(Outcome.PROCEED);
		}

		@Test
		void 오래된_계정에_점수가_낮으면_안_묻는다() {
			assertThat(captcha(true).check(M, R, score(29.9), null)).isEqualTo(Outcome.PROCEED);
			assertThat(count("not_needed")).isEqualTo(1);
		}

		@Test
		void 점수_30_이상이면_묻는다_botc_35점() {
			assertThat(captcha(true).check(M, R, score(35), null)).isEqualTo(Outcome.REQUIRED);
			assertThat(count("required")).isEqualTo(1);
		}

		@Test
		void 가입_7일_이내면_점수가_낮아도_묻는다_botrotate_5점() {
			joined(NOW.minusDays(6));
			assertThat(captcha(true).check(M, R, score(5), null)).isEqualTo(Outcome.REQUIRED);
		}

		@Test
		void 가입_7일이_넘으면_새_계정이_아니다() {
			joined(NOW.minusDays(7).minusMinutes(1));
			assertThat(captcha(true).check(M, R, score(5), null)).isEqualTo(Outcome.PROCEED);
		}

		@Test
		void 점수를_몰라도_새_계정이면_묻는다_배치_전_첫_1분() {
			joined(NOW.minusMinutes(3));
			assertThat(captcha(true).check(M, R, score(Double.NaN), null)).isEqualTo(Outcome.REQUIRED);
		}

		@Test
		void 본인_재확인을_통과한_15분_안에는_안_묻는다() {
			when(store.passed(M)).thenReturn(true);
			joined(NOW.minusMinutes(3));
			assertThat(captcha(true).check(M, R, score(95), null)).isEqualTo(Outcome.PROCEED);
		}

		@Test
		@SuppressWarnings("unchecked")
		void 가입일을_못_읽으면_새_계정_조건은_안_본다() {
			when(jdbc.query(anyString(), any(RowMapper.class), anyLong()))
					.thenThrow(new DataAccessResourceFailureException("oracle down"));
			assertThat(captcha(true).check(M, R, score(5), null)).isEqualTo(Outcome.PROCEED);
			assertThat(captcha(true).check(M, R, score(30), null)).isEqualTo(Outcome.REQUIRED);
		}
	}

	@Nested
	@DisplayName("토큰 확인")
	class Token {

		@Test
		void 진짜_토큰이면_이어_가고_실패_횟수를_지운다() {
			when(verifier.verify("good")).thenReturn(Result.PASSED);
			fails.put(PaymentCaptcha.failKey(M, R), 2L);
			assertThat(captcha(true).check(M, R, score(35), "good")).isEqualTo(Outcome.PROCEED);
			assertThat(fails).isEmpty();
			assertThat(count("passed")).isEqualTo(1);
		}

		@Test
		void 틀리면_좌석은_두고_세_번째에_좌석을_푼다() {
			when(verifier.verify("bad")).thenReturn(Result.FAILED);
			var c = captcha(true);
			assertThat(c.check(M, R, score(35), "bad")).isEqualTo(Outcome.FAILED);
			assertThat(c.check(M, R, score(35), "bad")).isEqualTo(Outcome.FAILED);
			assertThat(c.check(M, R, score(35), "bad")).isEqualTo(Outcome.RELEASE);
			assertThat(count("failed")).isEqualTo(2);
			assertThat(count("released")).isEqualTo(1);
			verify(redis, org.mockito.Mockito.atLeastOnce()).expire(eq(PaymentCaptcha.failKey(M, R)), eq(PaymentCaptcha.FAIL_TTL));
		}

		@Test
		void 실패_횟수는_예약마다_따로_센다() {
			when(verifier.verify("bad")).thenReturn(Result.FAILED);
			var c = captcha(true);
			c.check(M, R, score(35), "bad");
			c.check(M, R, score(35), "bad");
			assertThat(c.check(M, R + 1, score(35), "bad")).isEqualTo(Outcome.FAILED);
		}

		@Test
		void 확인_서버가_응답하지_않으면_막지_않는다() {
			when(verifier.verify("t")).thenReturn(Result.UNAVAILABLE);
			assertThat(captcha(true).check(M, R, score(35), "t")).isEqualTo(Outcome.PROCEED);
			assertThat(count("unavailable")).isEqualTo(1);
		}

		@Test
		void 필요_없는_사람은_토큰을_확인하지_않는다() {
			captcha(true).check(M, R, score(10), "anything");
			verify(verifier, never()).verify(anyString());
		}
	}

	@Nested
	@DisplayName("시간 안에 안 풀면 좌석 반환 (12-01, botc가 상자를 그냥 두고 좌석을 쥠)")
	class Deadline {

		static final String MR = M + ":" + R;

		@Test
		void 처음_요구할_때_2분_마감을_건다() {
			assertThat(captcha(true).check(M, R, score(35), null)).isEqualTo(Outcome.REQUIRED);
			assertThat(pending).containsEntry(MR, (double) CLOCK.millis() + 120_000);
		}

		@Test
		void 토큰_없이_다시_보내도_마감은_뒤로_밀리지_않는다() {
			captcha(true).check(M, R, score(35), null);
			captchaAt(Clock.offset(CLOCK, java.time.Duration.ofSeconds(90))).check(M, R, score(35), null);
			assertThat(pending).containsEntry(MR, (double) CLOCK.millis() + 120_000);
		}

		@Test
		void 통과하면_마감을_지운다() {
			when(verifier.verify("good")).thenReturn(Result.PASSED);
			var c = captcha(true);
			c.check(M, R, score(35), null);
			c.check(M, R, score(35), "good");
			assertThat(pending).isEmpty();
		}

		@Test
		void 틀려도_마감은_그대로다() {
			when(verifier.verify("bad")).thenReturn(Result.FAILED);
			var c = captcha(true);
			c.check(M, R, score(35), null);
			c.check(M, R, score(35), "bad");
			assertThat(pending).containsKey(MR);
		}

		@Test
		void 마감이_지난_것만_한_번_가져간다() {
			captcha(true).check(M, R, score(35), null);
			var later = captchaAt(Clock.offset(CLOCK, java.time.Duration.ofSeconds(119)));
			assertThat(later.claimExpired(100)).isEmpty();
			var after = captchaAt(Clock.offset(CLOCK, java.time.Duration.ofSeconds(121)));
			assertThat(after.claimExpired(100)).singleElement().satisfies(x -> assertThat(x).containsExactly(M, R));
			assertThat(after.claimExpired(100)).isEmpty();
		}

		@Test
		void 스위퍼가_좌석을_풀고_세어_둔다() {
			captcha(true).check(M, R, score(35), null);
			var after = captchaAt(Clock.offset(CLOCK, java.time.Duration.ofMinutes(3)));
			when(seatRelease.releaseForRiskBlock(M, R)).thenReturn(true);
			new CaptchaTimeoutSweeper(after, seatRelease).sweep();
			verify(seatRelease).releaseForRiskBlock(M, R);
			assertThat(count("timeout")).isEqualTo(1);
		}

		@Test
		void 꺼져_있으면_스위퍼는_아무것도_안_한다() {
			new CaptchaTimeoutSweeper(captcha(false), seatRelease).sweep();
			verify(seatRelease, never()).releaseForRiskBlock(anyLong(), anyLong());
		}
	}

	@Nested
	@DisplayName("관리자 화면에서 켜고 끄기 (app_policy payment.captcha_enabled, 12-01)")
	class Switch {

		void policy(String v) {
			when(jdbc.queryForList(anyString(), eq(String.class), eq(PaymentCaptcha.POLICY_KEY))).thenReturn(v == null ? List.of() : List.of(v));
		}

		@Test
		void 설정이_N이면_env가_켜져_있어도_끈다() {
			policy("N");
			var c = captcha(true);
			assertThat(c.enabled()).isFalse();
			assertThat(c.check(M, R, score(35), null)).isEqualTo(Outcome.PROCEED);
			assertThat(c.config().siteKey()).isEmpty();
		}

		@Test
		void 설정이_Y이면_env가_꺼져_있어도_켠다() {
			policy("Y");
			var c = captcha(false);
			assertThat(c.enabled()).isTrue();
			assertThat(c.check(M, R, score(35), null)).isEqualTo(Outcome.REQUIRED);
			assertThat(c.config().siteKey()).isEqualTo("site");
		}

		@Test
		void 설정_행이_없으면_env를_따른다() {
			policy(null);
			assertThat(captcha(true).enabled()).isTrue();
			assertThat(captcha(false).enabled()).isFalse();
		}

		@Test
		void 키가_없으면_Y여도_꺼진다() {
			policy("Y");
			var c = new PaymentCaptcha(verifier, redis, jdbc, checks, meters, CLOCK, true, "", "", 30, 7, 3, 120);
			assertThat(c.enabled()).isFalse();
			assertThat(c.configured()).isFalse();
		}

		@Test
		void 설정을_못_읽으면_env를_따른다() {
			when(jdbc.queryForList(anyString(), eq(String.class), eq(PaymentCaptcha.POLICY_KEY)))
					.thenThrow(new DataAccessResourceFailureException("db down"));
			assertThat(captcha(true).enabled()).isTrue();
		}

		@Test
		void 관리자_화면은_Y_N만_받는다() {
			assertThat(captcha(true).allowedValues()).containsEntry(PaymentCaptcha.POLICY_KEY, java.util.Set.of("Y", "N"));
		}

		@Test
		void 끄면_기다리던_사람의_좌석을_풀지_않는다() {
			captcha(true).check(M, R, score(35), null);
			policy("N");
			var after = captchaAt(Clock.offset(CLOCK, java.time.Duration.ofMinutes(3)));
			new CaptchaTimeoutSweeper(after, seatRelease).sweep();
			verify(seatRelease, never()).releaseForRiskBlock(anyLong(), anyLong());
			verify(redis).delete(PaymentCaptcha.PENDING_KEY);
		}
	}
}
