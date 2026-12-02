package com.jejari.risk.batch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Duration;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.data.redis.core.SetOperations;
import org.springframework.data.redis.core.StringRedisTemplate;

import com.jejari.queue.port.MemberIdentityPort;
import com.jejari.queue.port.MemberIdentityPort.MemberIdentity;
import com.jejari.risk.SubjectType;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

/**
 * 결제 직전 위험 점수 즉시 계산 (§7.5-10). Redis 집합·값은 맵으로 흉내 내고, 점수 계산(RiskScoreBatch.scoreNow)은 가짜로 바꾼다.
 */
class RiskScoreNowTest {

	static final long MEMBER = 7L;
	static final String CI = "a".repeat(64);
	static final String DEVICE = "b".repeat(64);
	static final String CARD = "c".repeat(64);

	Map<String, Set<String>> sets;
	RiskScoreBatch batch;
	MemberIdentityPort port;
	StringRedisTemplate redis;
	RiskScoreNow now;

	@BeforeEach
	@SuppressWarnings("unchecked")
	void setUp() {
		sets = new HashMap<>();
		redis = mock(StringRedisTemplate.class);
		SetOperations<String, String> setOps = mock(SetOperations.class);
		when(redis.opsForSet()).thenReturn(setOps);
		when(setOps.isMember(anyString(), any(Object[].class))).thenAnswer(inv -> {
			Set<String> s = sets.getOrDefault(inv.<String>getArgument(0), Set.of());
			Map<Object, Boolean> out = new HashMap<>();
			Object[] args = inv.getArguments();
			for (int i = 1; i < args.length; i++) {
				if (args[i] instanceof Object[] arr) {
					for (Object o : arr) {
						out.put(o, s.contains(o));
					}
				} else {
					out.put(args[i], s.contains(args[i]));
				}
			}
			return out;
		});

		batch = mock(RiskScoreBatch.class);
		port = mock(MemberIdentityPort.class);
		when(port.find(MEMBER))
				.thenReturn(Optional.of(new MemberIdentity(MEMBER, "ACTIVE", CI, List.of(CARD), List.of(DEVICE))));
		now = build(true, Duration.ofSeconds(2));
	}

	@AfterEach
	void tearDown() {
		now.destroy();
	}

	@SuppressWarnings("unchecked")
	RiskScoreNow build(boolean enabled, Duration timeout) {
		ObjectProvider<RiskScoreBatch> b = mock(ObjectProvider.class);
		when(b.getIfAvailable()).thenReturn(batch);
		ObjectProvider<MemberIdentityPort> m = mock(ObjectProvider.class);
		when(m.getIfAvailable()).thenReturn(port);
		return new RiskScoreNow(b, m, redis, new SimpleMeterRegistry(), enabled, Duration.ofSeconds(10), timeout);
	}

	void dirty(SubjectType type, String hash) {
		sets.computeIfAbsent(RiskDirtyQueue.DIRTY_KEY, k -> new HashSet<>()).add(type.name() + ":" + hash);
	}

	@Test
	void 새_신호가_없으면_계산하지_않는다() {
		assertThat(now.refresh(MEMBER)).isEqualTo("fresh");
		verify(batch, never()).scoreNow(anyCollection());
		// 신호가 없을 때는 10초 한 번도 쓰지 않는다 → 바로 다음 결제에 신호가 생기면 계산
		dirty(SubjectType.CI, CI);
		assertThat(now.refresh(MEMBER)).isEqualTo("scored");
	}

	@Test
	@SuppressWarnings("unchecked")
	void 새_신호가_있는_대상만_지금_계산하고_케이스가_열리면_opened() {
		dirty(SubjectType.CI, CI);
		// 배치가 넘겨받아 처리 중인 대상도 아직 계산 전이다
		sets.computeIfAbsent(RiskDirtyQueue.WORK_KEY, k -> new HashSet<>()).add("DEVICE:" + DEVICE);
		when(batch.scoreNow(anyCollection())).thenReturn(1);

		assertThat(now.refresh(MEMBER)).isEqualTo("opened");

		org.mockito.ArgumentCaptor<Collection<RiskSubject>> got = org.mockito.ArgumentCaptor.forClass(Collection.class);
		verify(batch).scoreNow(got.capture());
		assertThat(got.getValue()).containsExactly(new RiskSubject(SubjectType.CI, CI),
				new RiskSubject(SubjectType.DEVICE, DEVICE)); // 신호 없는 결제 수단은 빼고
	}

	@Test
	void 같은_회원은_10초_안에_다시_계산하지_않는다() {
		dirty(SubjectType.CI, CI);
		when(batch.scoreNow(anyCollection())).thenReturn(0);

		assertThat(now.refresh(MEMBER)).isEqualTo("scored");
		assertThat(now.refresh(MEMBER)).isEqualTo("cooldown");
		verify(batch, org.mockito.Mockito.times(1)).scoreNow(anyCollection());
	}

	@Test
	void 시간_한도를_넘으면_기다리지_않고_넘어간다() {
		now.destroy();
		now = build(true, Duration.ofMillis(100));
		dirty(SubjectType.CI, CI);
		when(batch.scoreNow(anyCollection())).thenAnswer(inv -> {
			Thread.sleep(1000);
			return 1;
		});

		long t = System.nanoTime();
		assertThat(now.refresh(MEMBER)).isEqualTo("timeout");
		assertThat(Duration.ofNanos(System.nanoTime() - t)).isLessThan(Duration.ofMillis(800));
	}

	@Test
	void 계산이_실패하거나_회원을_못_읽으면_결제를_막지_않고_넘어간다() {
		dirty(SubjectType.CI, CI);
		when(batch.scoreNow(anyCollection())).thenThrow(new IllegalStateException("DB 끊김"));
		assertThat(now.refresh(MEMBER)).isEqualTo("error");

		when(port.find(eq(99L))).thenThrow(new IllegalStateException("회원 조회 실패"));
		assertThat(now.refresh(99L)).isEqualTo("error");
	}

	@Test
	void 끄면_아무것도_하지_않는다() {
		now.destroy();
		now = build(false, Duration.ofSeconds(2));
		dirty(SubjectType.CI, CI);
		assertThat(now.refresh(MEMBER)).isEqualTo("off");
		verify(batch, never()).scoreNow(anyCollection());
	}

	@Test
	void 대상은_명의_기기_결제수단_순서로_형식이_틀린_해시는_뺀다() {
		List<String> devices = List.of("d".repeat(64), "e".repeat(64), "f".repeat(64), "1".repeat(64), "2".repeat(64),
				"3".repeat(64));
		List<RiskSubject> s = RiskScoreNow.subjectsOf(
				new MemberIdentity(MEMBER, "ACTIVE", "원문-명의", List.of(CARD, CARD), devices));
		assertThat(s).hasSize(RiskScoreNow.MAX_DEVICES + 1); // 명의는 형식이 틀려 빠지고, 같은 카드는 한 번
		assertThat(s.get(0).type()).isEqualTo(SubjectType.DEVICE);
		assertThat(s.get(s.size() - 1)).isEqualTo(new RiskSubject(SubjectType.PAYMENT, CARD));
	}
}
