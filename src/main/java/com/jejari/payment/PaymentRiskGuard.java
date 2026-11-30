package com.jejari.payment;

import java.time.Clock;
import java.util.OptionalDouble;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import com.jejari.queue.domain.RiskPenaltyService;
import com.jejari.queue.port.MemberIdentityPort;
import com.jejari.queue.port.MemberIdentityPort.MemberIdentity;
import com.jejari.risk.batch.RiskPolicySource;
import com.jejari.risk.check.RiskCheckStore;

import io.micrometer.core.instrument.MeterRegistry;

/**
 * 결제 단계 차단 (11-23 봇 대회 보강 7번): 위험 점수가 케이스 기준({@code risk.rule.case_threshold}, 기본 80) 이상이면
 * 결제를 시작하지 못하게 한다. 대기열은 점수만큼 늦게 들여보낼 뿐이라, 기다렸다 들어온 봇이 결제까지 가는 것을 마지막에 막는다.
 *
 * <ul>
 * <li><b>어디서</b>: {@link PaymentService#start} 처음 요청(멱등 키를 처음 잡은 때)에서, PG를 부르기 전. 돈이 나가기 전이라 환불이 없다.
 *     같은 키 재요청(이미 결제 중)은 막지 않고 상태만 돌려준다.</li>
 * <li><b>점수</b>: 대기열과 같은 규칙 — CI·결제 수단·기기 점수 중 최댓값, RESTRICTED 계정은 100 ({@link RiskPenaltyService#knownScore}).</li>
 * <li><b>모르면 통과</b>: Redis·Oracle에서 점수를 못 읽으면 막지 않고 지표({@code reason=unknown})만 남긴다.
 *     장애 한 번에 모든 결제가 멈추지 않게 (대기열에서 이미 한 번 걸렀다).</li>
 * <li><b>기준</b>: 케이스 기준을 그대로 쓴다. 관리자가 A-07에서 기준을 바꾸면 결제 차단도 같이 바뀐다 (새 설정 키를 만들지 않음).
 *     30초 캐시 (결제마다 app_policy를 읽지 않게).</li>
 * <li><b>끄기</b>: {@code jejari.payment.risk-block=false}.</li>
 * <li><b>자동 멈춤·본인 재확인</b> (11-30, 2단계 봇 탐지): 케이스가 열린 회원은 점수와 상관없이 막고, ACTIVE이고 오늘 기회가 남았으면
 *     좌석을 풀지 않은 채 본인 재확인을 요구한다 ({@link #evaluate}, concurrency.md §7.5).</li>
 * </ul>
 * 지표: {@code jejari_payment_risk_check_total{result=passed|blocked|self_check|unknown|off}}
 */
@Component
public class PaymentRiskGuard {

	private static final Logger log = LoggerFactory.getLogger(PaymentRiskGuard.class);
	static final long THRESHOLD_CACHE_MS = 30_000;

	/**
	 * 결과: 막을지와 그때 본 점수·기준 (점수를 모르면 score = NaN).
	 *
	 * @param selfCheck 막았지만 본인 재확인으로 풀 수 있음 (오늘 기회가 남은 ACTIVE 회원). 이때는 좌석을 풀지 않는다
	 * @param paused    케이스가 열려 자동으로 멈춘 회원 (점수와 상관없이 막음)
	 */
	public record Verdict(boolean blocked, double score, int threshold, boolean selfCheck, boolean paused) {
		public Verdict(boolean blocked, double score, int threshold) {
			this(blocked, score, threshold, false, false);
		}
	}

	/** 걸린 사람 처리 흐름 (2단계 봇 탐지): 자동 멈춤·본인 재확인 상태. 없으면(단위 시험) 점수만 본다 */
	private ObjectProvider<RiskCheckStore> checks;

	@Autowired
	void setChecks(ObjectProvider<RiskCheckStore> checks) {
		this.checks = checks;
	}

	private final ObjectProvider<MemberIdentityPort> members;
	private final ObjectProvider<RiskPenaltyService> risk;
	private final RiskPolicySource rules;
	private final MeterRegistry meters;
	private final Clock clock;
	private final boolean enabled;

	private volatile int cachedThreshold = -1;
	private volatile long cachedAt;

	public PaymentRiskGuard(ObjectProvider<MemberIdentityPort> members, ObjectProvider<RiskPenaltyService> risk,
			RiskPolicySource rules, MeterRegistry meters, Clock clock,
			@Value("${jejari.payment.risk-block:true}") boolean enabled) {
		this.members = members;
		this.risk = risk;
		this.rules = rules;
		this.meters = meters;
		this.clock = clock;
		this.enabled = enabled;
	}

	public Verdict check(long memberId) {
		if (!enabled) {
			count("off");
			return new Verdict(false, Double.NaN, -1);
		}
		Verdict v = evaluate(memberId);
		count(v.blocked() ? (v.selfCheck() ? "self_check" : "blocked")
				: Double.isNaN(v.score()) && !v.paused() ? "unknown" : "passed");
		return v;
	}

	/**
	 * 지표를 남기지 않고 판단만 (본인 재확인 화면이 "지금 확인이 필요한가"를 볼 때).
	 *
	 * <ol>
	 *   <li>본인 재확인을 통과한 ACTIVE 회원(risk:pass, 15분)은 통과 — 지금 잡은 좌석 결제를 이어 가게</li>
	 *   <li>자동 멈춤(케이스가 열림) 또는 점수 ≥ 기준이면 막음</li>
	 *   <li>막을 때 ACTIVE이고 오늘 재확인 기회가 남았으면 selfCheck (좌석은 그대로). RESTRICTED·두 번째는 관리자만</li>
	 * </ol>
	 */
	public Verdict evaluate(long memberId) {
		int threshold = threshold();
		MemberIdentity me = member(memberId);
		RiskCheckStore store = checks == null ? null : checks.getIfAvailable();
		boolean active = me != null && "ACTIVE".equals(me.status());
		OptionalDouble score = me == null ? OptionalDouble.empty() : score(me);
		double sc = score.isEmpty() ? Double.NaN : score.getAsDouble();
		boolean paused = false;
		if (store != null) {
			try {
				if (active && store.passed(memberId)) {
					return new Verdict(false, sc, threshold);
				}
				paused = store.paused(memberId);
			} catch (RuntimeException e) {
				log.warn("결제 단계 자동 멈춤 확인 실패 member={} → 점수만 봄: {}", memberId, e.toString());
			}
		}
		boolean blocked = paused || (score.isPresent() && sc >= threshold);
		if (!blocked) {
			return new Verdict(false, sc, threshold, false, false);
		}
		boolean selfCheck = false;
		if (active && store != null) {
			try {
				selfCheck = store.canSelfCheck(memberId);
			} catch (RuntimeException e) {
				log.warn("본인 재확인 횟수 확인 실패 member={}: {}", memberId, e.toString());
			}
		}
		return new Verdict(true, sc, threshold, selfCheck, paused);
	}

	private MemberIdentity member(long memberId) {
		MemberIdentityPort port = members.getIfAvailable();
		if (port == null) {
			return null;
		}
		try {
			return port.find(memberId).orElse(null);
		} catch (RuntimeException e) {
			log.warn("결제 단계 회원 확인 실패 member={} → 통과: {}", memberId, e.toString());
			return null;
		}
	}

	private OptionalDouble score(MemberIdentity me) {
		RiskPenaltyService service = risk.getIfAvailable();
		if (service == null) {
			return OptionalDouble.empty();
		}
		try {
			return service.knownScore(me);
		} catch (RuntimeException e) {
			log.warn("결제 단계 위험 점수 확인 실패 member={} → 통과: {}", me.memberId(), e.toString());
			return OptionalDouble.empty();
		}
	}

	/** 케이스 기준. RiskPolicySource가 DB를 못 읽으면 마지막 값(처음이면 기본 80)을 준다 */
	int threshold() {
		long now = clock.millis();
		if (cachedThreshold < 0 || now - cachedAt >= THRESHOLD_CACHE_MS) {
			cachedThreshold = rules.current().caseThreshold();
			cachedAt = now;
		}
		return cachedThreshold;
	}

	private void count(String result) {
		meters.counter("jejari.payment.risk.check", "result", result).increment();
	}
}
