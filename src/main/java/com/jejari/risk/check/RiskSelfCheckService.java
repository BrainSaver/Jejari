package com.jejari.risk.check;

import java.sql.Timestamp;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import com.jejari.common.error.BusinessException;
import com.jejari.member.MemberAuthEnabled;
import com.jejari.member.verify.MockIdentityProvider;
import com.jejari.member.verify.MockIdentityProvider.Provider;
import com.jejari.member.verify.VerifiedIdentity;
import com.jejari.payment.PaymentRiskGuard;
import com.jejari.queue.port.MemberIdentityPort;
import com.jejari.queue.port.MemberIdentityPort.MemberIdentity;

import io.micrometer.core.instrument.MeterRegistry;

/**
 * 결제 전 본인 재확인 (걸린 사람 처리 흐름 ③, docs/길동현/features/2단계-봇-탐지-설계.md).
 *
 * <pre>
 * 결제 시작 → 403 PAYMENT_CHECK_REQUIRED (좌석 그대로)
 *   → 화면이 이름·휴대폰을 받아 POST /api/v1/me/risk-check
 *   → 모의 본인인증 → 가입 때 CI와 같으면 오늘 횟수 1 사용 + risk:pass 15분 → 같은 예약 다시 결제
 * </pre>
 *
 * <ul>
 *   <li><b>점수는 그대로</b>: 통과는 "지금 잡은 좌석 결제"만 이어 가게 한다. 위험 점수·케이스는 남아서 다음 예매는 대기열 뒤로 밀리고,
 *       15분이 지나 다시 결제하면 또 막힌다 (그때는 오늘 기회를 썼으니 관리자만).</li>
 *   <li><b>하루 한 번</b> ({@code jejari.risk.self-check.per-day}): 재확인은 "지금 사람이 있다"만 확인하고 "매크로가 아니다"는 확인하지
 *       못한다. 자기 번호로 가입한 사람이 매크로를 돌리면 통과하므로, 두 번째부터는 관리자 판단으로 넘긴다.</li>
 *   <li><b>본인만</b>: 가입 때 인증한 CI와 같아야 한다. 이름·휴대폰은 내 정보에서 바꿀 수 있지만 CI는 그대로라 비교 기준이 된다.</li>
 *   <li>이력: identity_verification에 SUCCESS·FAIL을 남긴다 (관리자가 케이스에서 볼 수 있게).</li>
 *   <li>모의 본인인증이라 시연용이다. 실제 서비스는 PASS 등 문자 인증으로 바꿔야 의미가 있다 ({@link MockIdentityProvider}).</li>
 * </ul>
 */
@Service
@MemberAuthEnabled
public class RiskSelfCheckService {
	private static final Logger log = LoggerFactory.getLogger(RiskSelfCheckService.class);

	/** 지금 확인이 필요한지 (결제 화면이 먼저 물어봄) */
	public record Status(boolean required, boolean selfCheck) {
	}

	/** 통과 결과: 몇 초 안에 결제해야 하는지 */
	public record Passed(boolean passed, long validSec) {
	}

	private final PaymentRiskGuard guard;
	private final RiskCheckStore store;
	private final MemberIdentityPort members;
	private final MockIdentityProvider identity;
	private final JdbcTemplate jdbc;
	private final MeterRegistry meters;

	public RiskSelfCheckService(PaymentRiskGuard guard, RiskCheckStore store, MemberIdentityPort members,
			MockIdentityProvider identity, JdbcTemplate jdbc, MeterRegistry meters) {
		this.guard = guard;
		this.store = store;
		this.members = members;
		this.identity = identity;
		this.jdbc = jdbc;
		this.meters = meters;
	}

	public Status status(long memberId) {
		PaymentRiskGuard.Verdict v = guard.evaluate(memberId);
		return new Status(v.blocked(), v.blocked() && v.selfCheck());
	}

	public Passed check(long memberId, String name, String phone) {
		MemberIdentity me = members.find(memberId).orElse(null);
		if (me == null || !"ACTIVE".equals(me.status())) {
			count("unavailable");
			throw new BusinessException(RiskCheckErrorCode.RISK_CHECK_UNAVAILABLE);
		}
		PaymentRiskGuard.Verdict v = guard.evaluate(memberId);
		if (!v.blocked()) {
			count("not_needed");
			return new Passed(true, 0); // 막혀 있지 않으면 기회를 쓰지 않는다
		}
		if (!v.selfCheck()) {
			count("limit");
			throw new BusinessException(RiskCheckErrorCode.RISK_CHECK_LIMIT);
		}
		VerifiedIdentity id = identity.verify(name, phone, Provider.MOCK_PASS); // 형식이 틀리면 AUTH_VERIFY_FAILED
		boolean same = me.ciHash() != null && me.ciHash().equals(id.ciHash());
		history(memberId, id, same);
		if (!same) {
			count("mismatch");
			throw new BusinessException(RiskCheckErrorCode.RISK_CHECK_MISMATCH);
		}
		if (!store.consumeAndPass(memberId)) {
			count("limit");
			throw new BusinessException(RiskCheckErrorCode.RISK_CHECK_LIMIT); // 동시에 두 번 누름
		}
		count("passed");
		log.info("결제 전 본인 재확인 통과 member={} 점수 {} 자동 멈춤 {} → {}초 안에 결제", memberId, v.score(), v.paused(),
				store.passTtl().toSeconds());
		return new Passed(true, store.passTtl().toSeconds());
	}

	private void history(long memberId, VerifiedIdentity id, boolean success) {
		try {
			jdbc.update("""
					INSERT INTO identity_verification (verification_id, member_id, ci_hash, provider, result, verified_at)
					VALUES (identity_verification_seq.NEXTVAL, ?, ?, ?, ?, ?)""",
					memberId, id.ciHash(), id.provider().name(), success ? "SUCCESS" : "FAIL",
					Timestamp.from(id.verifiedAt()));
		} catch (RuntimeException e) {
			log.warn("본인 재확인 이력 저장 실패 member={}: {}", memberId, e.toString());
		}
	}

	private void count(String result) {
		meters.counter("jejari.risk.self.check", "result", result).increment();
	}
}
