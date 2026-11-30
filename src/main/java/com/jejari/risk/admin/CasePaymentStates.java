package com.jejari.risk.admin;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import com.jejari.payment.PaymentRiskGuard;
import com.jejari.risk.check.RiskCheckStore;

/**
 * A-06 케이스 상세의 "결제 상태" — 걸린 사람 처리 흐름(길동현 11-30)에서 연결 계정마다 지금 결제가 되는지.
 *
 * <ul>
 *   <li><b>결제 판정과 같은 답</b>: 막혔는지·본인 확인으로 풀 수 있는지는 결제가 쓰는 {@link PaymentRiskGuard#evaluate}를 그대로 부른다.
 *       화면이 따로 계산하면 "결제 가능"이라고 보였는데 실제로는 막히는 일이 생긴다</li>
 *   <li><b>멈춤 이유</b>: 자동 멈춤이면 어느 케이스 때문인지 ({@code risk:pause} SET). 이 케이스를 판정해도 다른 케이스가 열려 있으면
 *       계속 멈춰 있다는 것을 관리자가 알 수 있게</li>
 *   <li><b>읽기만</b>: Redis를 못 읽으면 그 계정은 UNKNOWN (상세 화면 전체가 실패하지 않게)</li>
 * </ul>
 */
@Component
public class CasePaymentStates {

	private static final Logger log = LoggerFactory.getLogger(CasePaymentStates.class);

	/**
	 * 결제 상태.
	 * <ul>
	 *   <li>OPEN: 지금 결제 가능</li>
	 *   <li>PASSED: 본인 확인 통과, {@code passLeftSec} 안에 결제 가능</li>
	 *   <li>SELF_CHECK: 막힘, 결제 화면에서 본인 확인하면 이어 결제 (오늘 기회 남음)</li>
	 *   <li>ADMIN: 막힘, 관리자 판정 전까지 (오늘 기회를 썼거나 ACTIVE가 아님)</li>
	 *   <li>OFF: 결제 단계 차단이 꺼져 있음 ({@code jejari.payment.risk-block=false})</li>
	 *   <li>UNKNOWN: 상태를 못 읽음</li>
	 * </ul>
	 *
	 * @param paused        자동 멈춤 중 (케이스가 열려서. 점수만으로 막힌 것과 구분)
	 * @param pausedCaseIds 멈춘 케이스 ID들 (이 케이스 말고 다른 케이스도 있을 수 있음)
	 */
	public record PaymentState(long memberId, String state, boolean paused, List<Long> pausedCaseIds, long passLeftSec,
			int selfCheckUsed, int selfCheckPerDay) {
	}

	private final PaymentRiskGuard guard;
	private final RiskCheckStore store;
	private final boolean enabled;

	public CasePaymentStates(PaymentRiskGuard guard, RiskCheckStore store,
			@Value("${jejari.payment.risk-block:true}") boolean enabled) {
		this.guard = guard;
		this.store = store;
		this.enabled = enabled;
	}

	public List<PaymentState> of(List<Long> memberIds) {
		List<PaymentState> out = new ArrayList<>(memberIds.size());
		for (long m : memberIds) {
			out.add(one(m));
		}
		return out;
	}

	PaymentState one(long memberId) {
		try {
			Set<Long> cases = store.pausedCases(memberId);
			int used = store.usedToday(memberId);
			int perDay = store.perDay();
			List<Long> ids = List.copyOf(cases);
			if (!enabled) {
				return new PaymentState(memberId, "OFF", !ids.isEmpty(), ids, 0, used, perDay);
			}
			PaymentRiskGuard.Verdict v = guard.evaluate(memberId);
			long left = store.passLeftSec(memberId);
			// 통과 표시는 evaluate가 먼저 보고 통과시킨다 (ACTIVE일 때만). 멈춤이 아니라 점수로 막혔다가 통과한 사람도 PASSED
			String state = !v.blocked() ? (left > 0 ? "PASSED" : "OPEN")
					: v.selfCheck() ? "SELF_CHECK" : "ADMIN";
			return new PaymentState(memberId, state, !ids.isEmpty(), ids, "PASSED".equals(state) ? left : 0, used, perDay);
		} catch (RuntimeException e) {
			log.warn("케이스 결제 상태를 못 읽음 member={}: {}", memberId, e.toString());
			return new PaymentState(memberId, "UNKNOWN", false, List.of(), 0, 0, 0);
		}
	}
}
