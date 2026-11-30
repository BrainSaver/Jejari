package com.jejari.risk.admin;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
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
 *   <li><b>멈춘 지 얼마나</b>: 멈춘 케이스 중 가장 먼저 열린 케이스의 {@code opened_at} (길동현 11-30). 진짜 사람이 판정을 기다리며
 *       오래 묶여 있는지 관리자가 보고 먼저 처리할 수 있게. 멈춤 SET에는 시각이 없어서 케이스 표에서 읽는다</li>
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
	 * @param pausedSince   멈춘 시각 = 멈춘 케이스 중 가장 먼저 열린 시각. 멈춤이 아니거나 못 읽으면 null
	 * @param pausedSec     멈춘 지 몇 초 (서버 시계 기준, 화면 시계가 틀려도 맞게). 멈춤이 아니면 0
	 */
	public record PaymentState(long memberId, String state, boolean paused, List<Long> pausedCaseIds, long passLeftSec,
			int selfCheckUsed, int selfCheckPerDay, Instant pausedSince, long pausedSec) {
	}

	private final PaymentRiskGuard guard;
	private final RiskCheckStore store;
	private final JdbcTemplate jdbc;
	private final boolean enabled;

	public CasePaymentStates(PaymentRiskGuard guard, RiskCheckStore store, JdbcTemplate jdbc,
			@Value("${jejari.payment.risk-block:true}") boolean enabled) {
		this.guard = guard;
		this.store = store;
		this.jdbc = jdbc;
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
			Instant since = pausedSince(memberId, ids);
			long sec = since == null ? 0 : Math.max(0, Instant.now().getEpochSecond() - since.getEpochSecond());
			if (!enabled) {
				return new PaymentState(memberId, "OFF", !ids.isEmpty(), ids, 0, used, perDay, since, sec);
			}
			PaymentRiskGuard.Verdict v = guard.evaluate(memberId);
			long left = store.passLeftSec(memberId);
			// 통과 표시는 evaluate가 먼저 보고 통과시킨다 (ACTIVE일 때만). 멈춤이 아니라 점수로 막혔다가 통과한 사람도 PASSED
			String state = !v.blocked() ? (left > 0 ? "PASSED" : "OPEN")
					: v.selfCheck() ? "SELF_CHECK" : "ADMIN";
			return new PaymentState(memberId, state, !ids.isEmpty(), ids, "PASSED".equals(state) ? left : 0, used, perDay,
					since, sec);
		} catch (RuntimeException e) {
			log.warn("케이스 결제 상태를 못 읽음 member={}: {}", memberId, e.toString());
			return new PaymentState(memberId, "UNKNOWN", false, List.of(), 0, 0, 0, null, 0);
		}
	}

	/** 멈춘 케이스 중 가장 먼저 열린 시각. 케이스 표에 없는 ID(지워진 케이스 등)는 빼고, 못 읽으면 null (상태 표시는 그대로) */
	private Instant pausedSince(long memberId, List<Long> ids) {
		if (ids.isEmpty()) {
			return null;
		}
		try {
			String marks = String.join(", ", Collections.nCopies(ids.size(), "?"));
			Timestamp t = jdbc.queryForObject("SELECT MIN(opened_at) FROM suspicious_case WHERE case_id IN (" + marks + ")",
					Timestamp.class, ids.toArray());
			return t == null ? null : t.toInstant();
		} catch (RuntimeException e) {
			log.warn("멈춘 시각을 못 읽음 member={}: {}", memberId, e.toString());
			return null;
		}
	}
}
