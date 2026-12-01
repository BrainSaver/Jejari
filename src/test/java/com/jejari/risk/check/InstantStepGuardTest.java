package com.jejari.risk.check;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import com.jejari.common.config.AppPolicy;
import com.jejari.risk.RiskPolicy;
import com.jejari.risk.batch.RiskPolicySource;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

/**
 * 사람 손으로 불가능한 단계 속도를 그 자리에서 막기 (§2.1-0b·§7.5-9). Redis는 맵으로 흉내 내고 시계를 손으로 움직인다.
 * 기준은 규칙 기본값: 1초 미만, 명의별 2번째부터 막음.
 */
class InstantStepGuardTest {

	static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
	static final String CI = "ci-macro";

	Map<String, String> store;
	Instant now;
	JdbcTemplate jdbc;
	LocalDateTime heldAt;
	InstantStepGuard guard;

	@BeforeEach
	@SuppressWarnings("unchecked")
	void setUp() {
		store = new HashMap<>();
		now = Instant.parse("2026-12-01T03:00:00Z");
		StringRedisTemplate redis = mock(StringRedisTemplate.class);
		ValueOperations<String, String> ops = mock(ValueOperations.class);
		when(redis.opsForValue()).thenReturn(ops);
		when(ops.get(anyString())).thenAnswer(inv -> store.get(inv.getArgument(0)));
		org.mockito.Mockito.doAnswer(inv -> store.put(inv.getArgument(0), inv.getArgument(1))).when(ops)
				.set(anyString(), anyString(), any(Duration.class));
		when(ops.increment(anyString())).thenAnswer(inv -> {
			String k = inv.getArgument(0);
			long n = Long.parseLong(store.getOrDefault(k, "0")) + 1;
			store.put(k, Long.toString(n));
			return n;
		});
		RiskPolicySource rules = mock(RiskPolicySource.class);
		when(rules.current()).thenReturn(RiskPolicy.defaults());
		AppPolicy policy = mock(AppPolicy.class);
		when(policy.getLong(AppPolicy.RISK_INSTANT_STEP_WINDOW_SEC)).thenReturn(3600L);
		jdbc = mock(JdbcTemplate.class);
		when(jdbc.query(anyString(), any(RowMapper.class), anyLong(), anyLong())).thenAnswer(inv -> {
			if (heldAt == null) {
				return List.of();
			}
			java.sql.ResultSet rs = mock(java.sql.ResultSet.class);
			when(rs.getObject(1, LocalDateTime.class)).thenReturn(heldAt);
			when(rs.getString(2)).thenReturn(CI);
			return List.of(((RowMapper<?>) inv.getArgument(1)).mapRow(rs, 0));
		});
		Clock clock = new Clock() {
			@Override
			public ZoneId getZone() {
				return SEOUL;
			}

			@Override
			public Clock withZone(ZoneId zone) {
				return this;
			}

			@Override
			public Instant instant() {
				return now;
			}
		};
		guard = new InstantStepGuard(redis, jdbc, rules, policy, new SimpleMeterRegistry(), clock, true);
	}

	void after(long ms) {
		now = now.plusMillis(ms);
	}

	@Test
	void 좌석표를_보고_1초_안에_선점하면_첫_번째는_봐주고_두_번째는_막는다() {
		guard.seatMapShown(7, 100);
		after(400);
		assertThat(guard.holdTooFast(7, 100, CI)).as("한 번은 봐줌 (더블클릭·미리 고른 사람)").isFalse();

		guard.seatMapShown(7, 101);
		after(400);
		assertThat(guard.holdTooFast(7, 101, CI)).isTrue();
	}

	@Test
	void 사람처럼_1초_넘게_걸리면_세지_않는다() {
		for (int i = 0; i < 5; i++) {
			guard.seatMapShown(7, 100 + i);
			after(1500);
			assertThat(guard.holdTooFast(7, 100 + i, CI)).isFalse();
		}
		assertThat(store).doesNotContainKey(InstantStepGuard.fastKey(CI));
	}

	@Test
	void 좌석표를_본_기록이_없으면_통과한다() {
		assertThat(guard.holdTooFast(7, 100, CI)).isFalse();
		assertThat(guard.holdTooFast(7, 100, CI)).isFalse();
	}

	@Test
	void 선점_뒤_1초_안에_결제하면_선점_단계와_같이_세어_두_번째에_막는다() {
		guard.seatMapShown(7, 100);
		after(300);
		assertThat(guard.holdTooFast(7, 100, CI)).isFalse(); // 1번째 (선점)

		heldAt = LocalDateTime.ofInstant(now, SEOUL);
		after(500);
		assertThat(guard.payTooFast(7, 555)).as("2번째 (결제)").isTrue();
	}

	@Test
	void 결제는_선점_뒤_1초가_넘으면_통과() {
		heldAt = LocalDateTime.ofInstant(now, SEOUL);
		after(2700); // 2차 대회 진짜 사람 가장 빠른 단계 2.74초
		assertThat(guard.payTooFast(7, 555)).isFalse();
		after(10);
		heldAt = LocalDateTime.ofInstant(now, SEOUL);
		after(3000);
		assertThat(guard.payTooFast(7, 556)).isFalse();
	}

	@Test
	void 예약을_못_읽으면_통과() {
		heldAt = null;
		assertThat(guard.payTooFast(7, 555)).isFalse();
	}

	@Test
	void 좌석표를_오래_보고_있다가_선점하면_세지_않는다() {
		guard.seatMapShown(7, 100);
		after(60_000);
		assertThat(guard.holdTooFast(7, 100, CI)).isFalse();
	}

	@Test
	void 끄면_아무것도_막지_않는다() {
		InstantStepGuard off = new InstantStepGuard(mock(StringRedisTemplate.class), jdbc, mock(RiskPolicySource.class),
				mock(AppPolicy.class), new SimpleMeterRegistry(), Clock.systemUTC(), false);
		off.seatMapShown(7, 100);
		assertThat(off.holdTooFast(7, 100, CI)).isFalse();
		assertThat(off.payTooFast(7, 555)).isFalse();
	}

	@Test
	void Redis가_실패하면_통과() {
		StringRedisTemplate broken = mock(StringRedisTemplate.class);
		when(broken.opsForValue()).thenThrow(new org.springframework.data.redis.RedisConnectionFailureException("down"));
		RiskPolicySource rules = mock(RiskPolicySource.class);
		when(rules.current()).thenReturn(RiskPolicy.defaults());
		InstantStepGuard g = new InstantStepGuard(broken, jdbc, rules, mock(AppPolicy.class), new SimpleMeterRegistry(),
				Clock.systemUTC(), true);
		g.seatMapShown(7, 100);
		assertThat(g.holdTooFast(7, 100, CI)).isFalse();
		heldAt = LocalDateTime.now();
		assertThat(g.payTooFast(7, 555)).isFalse();
	}
}
