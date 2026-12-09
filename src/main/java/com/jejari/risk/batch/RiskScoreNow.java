package com.jejari.risk.batch;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

import com.jejari.queue.port.MemberIdentityPort;
import com.jejari.queue.port.MemberIdentityPort.MemberIdentity;
import com.jejari.risk.SubjectType;

import io.micrometer.core.instrument.MeterRegistry;

/**
 * 결제 직전에 그 회원의 위험 점수를 지금 계산한다 (concurrency.md §7.5-10, 12-01).
 *
 * <p>점수는 1분 배치({@link RiskScoreBatch})가 매기므로, 새 계정·새 기기로 도는 매크로는 첫 배치가 돌기 전에 매수 한도까지 다 사고
 * 끝났다 (화면 매크로 시연에서 방어가 한 번도 막지 못함). 결제 단계 차단({@code PaymentRiskGuard})이 점수를 보기 직전에 같은 엔진으로
 * 이 회원의 대상(명의·기기·결제 수단)만 계산해 두면, 규칙이 걸린 순간 케이스가 열리고 자동 멈춤이 걸려 그 결제부터 막힌다.
 *
 * <ul>
 * <li><b>새 신호가 있을 때만</b>: 대상이 다시 계산할 목록(risk:dirty·risk:dirty:work)에 있을 때만 계산한다.
 *     없으면 저장된 점수가 이미 최신이라 아무것도 하지 않는다 (평범한 결제는 Redis 조회 3번이 전부)</li>
 * <li><b>회원당 한 번</b>: 기본 10초 안에서는 다시 계산하지 않는다 (연타·여러 예약 동시 결제). 앱 메모리에 들고 있다 —
 *     새 Redis 키를 만들지 않으려고. 앱이 여러 대면 대마다 한 번이 되지만 계산 결과는 같아 문제없다</li>
 * <li><b>시간 한도</b>: 기본 1.5초 안에 끝나지 않으면 기다리지 않고 지금 점수로 판정한다. 계산은 뒤에서 마저 끝나 다음 결제부터 반영된다.
 *     전용 스레드 2개·대기 20건이라 몰리면 계산을 건너뛴다 (결제는 막지 않음)</li>
 * <li><b>모르면 통과</b>: 회원·Redis·DB를 못 읽거나 계산이 실패하면 건너뛴다. 결제 단계 차단은 원래대로 저장된 점수로 판정한다</li>
 * <li><b>끄기</b>: {@code jejari.risk.score-now=false}</li>
 * </ul>
 * 지표: {@code jejari_risk_score_now_total{result=scored|opened|fresh|cooldown|timeout|busy|error|off}}
 */
@Component
public class RiskScoreNow implements DisposableBean {

	private static final Logger log = LoggerFactory.getLogger(RiskScoreNow.class);
	/** 기기는 가족이 같이 쓰면 여럿일 수 있다. 계산 시간을 묶어 두려고 이만큼만 */
	static final int MAX_DEVICES = 5;
	static final int MAX_PAYMENTS = 3;

	private final ObjectProvider<RiskScoreBatch> batch;
	private final ObjectProvider<MemberIdentityPort> members;
	private final StringRedisTemplate redis;
	private final MeterRegistry meters;
	private final boolean enabled;
	private final Duration cooldown;
	private final Duration timeout;
	private final ThreadPoolExecutor pool;
	/** 회원 → 마지막으로 계산을 시작한 시각(nanoTime) */
	private final Map<Long, Long> lastRun = new ConcurrentHashMap<>();

	public RiskScoreNow(ObjectProvider<RiskScoreBatch> batch, ObjectProvider<MemberIdentityPort> members,
			StringRedisTemplate redis, MeterRegistry meters,
			@Value("${jejari.risk.score-now:true}") boolean enabled,
			@Value("${jejari.risk.score-now-cooldown:10s}") Duration cooldown,
			@Value("${jejari.risk.score-now-timeout:1500ms}") Duration timeout) {
		this.batch = batch;
		this.members = members;
		this.redis = redis;
		this.meters = meters;
		this.enabled = enabled;
		this.cooldown = cooldown;
		this.timeout = timeout;
		AtomicInteger n = new AtomicInteger();
		this.pool = new ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS, new ArrayBlockingQueue<>(20), r -> {
			Thread t = new Thread(r, "risk-now-" + n.incrementAndGet());
			t.setDaemon(true);
			return t;
		}, new ThreadPoolExecutor.AbortPolicy());
	}

	/**
	 * 결제 단계 차단 직전에 부른다. 예외를 던지지 않는다.
	 *
	 * @return 지표에 남긴 결과 (시험용)
	 */
	public String refresh(long memberId) {
		RiskScoreBatch b = batch.getIfAvailable();
		MemberIdentityPort port = members.getIfAvailable();
		if (!enabled || b == null || port == null) {
			return count("off");
		}
		List<RiskSubject> dirty;
		try {
			MemberIdentity me = port.find(memberId).orElse(null);
			if (me == null) {
				return count("error");
			}
			dirty = dirtyOf(subjectsOf(me));
			if (dirty.isEmpty()) {
				return count("fresh");
			}
			if (!claim(memberId)) {
				return count("cooldown");
			}
		} catch (RuntimeException e) {
			log.warn("결제 직전 위험 점수 계산 준비 실패 member={} → 저장된 점수로 판정: {}", memberId, e.toString());
			return count("error");
		}
		Future<Integer> f;
		try {
			f = pool.submit(() -> b.scoreNow(dirty));
		} catch (RejectedExecutionException e) {
			return count("busy");
		}
		try {
			int opened = f.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
			if (opened > 0) {
				log.info("결제 직전 위험 점수 계산 member={} 대상 {}개 → 케이스 {}건 열림 (자동 멈춤)", memberId, dirty.size(), opened);
				return count("opened");
			}
			return count("scored");
		} catch (TimeoutException e) {
			log.info("결제 직전 위험 점수 계산이 {}ms를 넘음 member={} → 지금 점수로 판정, 계산은 뒤에서 마저", timeout.toMillis(),
					memberId);
			return count("timeout");
		} catch (ExecutionException e) {
			log.warn("결제 직전 위험 점수 계산 실패 member={} → 저장된 점수로 판정: {}", memberId, e.getCause().toString());
			return count("error");
		} catch (InterruptedException e) {
			Thread.currentThread().interrupt();
			return count("error");
		}
	}

	/**
	 * 저장하지 않고 이 회원의 대상(명의·기기·결제 수단)마다 지금 점수를 계산한다 (시연 화면의 실시간 규칙 점수, 12-02).
	 * 결제 직전 계산과 같은 대상 목록. 대상이 없거나 배치를 못 쓰면 빈 목록
	 */
	public List<Preview> preview(long memberId) {
		RiskScoreBatch b = batch.getIfAvailable();
		MemberIdentityPort port = members.getIfAvailable();
		if (b == null || port == null) {
			return List.of();
		}
		MemberIdentity me = port.find(memberId).orElse(null);
		if (me == null) {
			return List.of();
		}
		List<Preview> out = new ArrayList<>();
		for (RiskSubject s : subjectsOf(me)) {
			out.add(new Preview(s.type(), b.preview(s)));
		}
		return out;
	}

	/** 지금 정책 (문턱·배점). 배치를 못 쓰면 null */
	public com.jejari.risk.RiskPolicy policy() {
		RiskScoreBatch b = batch.getIfAvailable();
		return b == null ? null : b.policy();
	}

	/** 대상 하나의 미리 계산한 결과 */
	public record Preview(SubjectType type, com.jejari.risk.RiskResult result) {
	}

	/** 같은 회원은 cooldown 안에 한 번만. 동시에 두 요청이 와도 하나만 true (compute는 키마다 원자적) */
	private boolean claim(long memberId) {
		long t = System.nanoTime();
		boolean[] mine = {false};
		lastRun.compute(memberId, (k, prev) -> {
			if (prev != null && t - prev < cooldown.toNanos()) {
				return prev;
			}
			mine[0] = true;
			return t;
		});
		if (lastRun.size() > 10_000) { // 오래된 것 정리 (메모리가 계속 늘지 않게)
			lastRun.values().removeIf(v -> t - v >= cooldown.toNanos());
		}
		return mine[0];
	}

	static List<RiskSubject> subjectsOf(MemberIdentity me) {
		List<RiskSubject> out = new ArrayList<>();
		add(out, SubjectType.CI, me.ciHash());
		if (me.deviceHashes() != null) {
			me.deviceHashes().stream().limit(MAX_DEVICES).forEach(h -> add(out, SubjectType.DEVICE, h));
		}
		if (me.paymentHashes() != null) {
			me.paymentHashes().stream().limit(MAX_PAYMENTS).forEach(h -> add(out, SubjectType.PAYMENT, h));
		}
		return out;
	}

	private static void add(List<RiskSubject> out, SubjectType type, String hash) {
		RiskSubject s = RiskSubject.ofNullable(type, hash);
		if (s != null && !out.contains(s)) {
			out.add(s);
		}
	}

	/** 새 신호가 있어 다시 계산할 목록에 올라 있는 대상만 (배치가 넘겨받아 처리 중인 것 포함) */
	private List<RiskSubject> dirtyOf(List<RiskSubject> subjects) {
		if (subjects.isEmpty()) {
			return subjects;
		}
		Object[] keys = subjects.stream().map(RiskSubject::member).toArray();
		Map<Object, Boolean> a = redis.opsForSet().isMember(RiskDirtyQueue.DIRTY_KEY, keys);
		Map<Object, Boolean> w = redis.opsForSet().isMember(RiskDirtyQueue.WORK_KEY, keys);
		List<RiskSubject> out = new ArrayList<>();
		for (RiskSubject s : subjects) {
			if (Boolean.TRUE.equals(a == null ? null : a.get(s.member()))
					|| Boolean.TRUE.equals(w == null ? null : w.get(s.member()))) {
				out.add(s);
			}
		}
		return out;
	}

	private String count(String result) {
		meters.counter("jejari.risk.score.now", "result", result).increment();
		return result;
	}

	@Override
	public void destroy() {
		pool.shutdownNow();
	}
}
