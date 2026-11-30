package com.jejari.risk.check;

import java.util.List;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.jejari.risk.SubjectType;
import com.jejari.risk.batch.RiskInputReader;

/**
 * 케이스가 열리면 연결 계정을 자동으로 멈추고, 관리자가 판정하면 푼다 (2단계 봇 탐지 처리 흐름 ①②④).
 *
 * <pre>
 * 규칙이 케이스를 엶 (RiskScoreBatch, 커밋 뒤) → 연결 계정마다 risk:pause:{m} 에 케이스 ID
 *   → 결제 시작 때 PaymentRiskGuard가 막음 (잡은 좌석은 그대로, 본인 재확인 기회)
 * 관리자 판정 (CaseActionService, 커밋 뒤) → 그 케이스 ID를 뺌. 오탐 해제면 본인 재확인 횟수도 되돌림
 * </pre>
 *
 * 멈춤은 <b>결제만</b> 막는다. 대기열·좌석 선점은 원래대로 점수만큼 늦출 뿐이다 (멈춘 사이 좌석을 잡아 두면 재확인 뒤 바로 결제).
 * Redis가 잠깐 안 돼도 케이스와 관리자 판정은 그대로 남게, 여기 실패는 로그만 남기고 삼킨다.
 * 끄기: {@code jejari.risk.auto-pause=false}
 */
@Component
public class RiskAutoPause {
	private static final Logger log = LoggerFactory.getLogger(RiskAutoPause.class);

	private final JdbcTemplate jdbc;
	private final RiskCheckStore store;
	private final boolean enabled;

	public RiskAutoPause(JdbcTemplate jdbc, RiskCheckStore store,
			@Value("${jejari.risk.auto-pause:true}") boolean enabled) {
		this.jdbc = jdbc;
		this.store = store;
		this.enabled = enabled;
	}

	List<Long> linkedMembers(SubjectType type, String hash) {
		return jdbc.queryForList(RiskInputReader.membersOf(type), Long.class, hash);
	}

	/** 케이스가 열린 뒤 (트랜잭션 커밋 뒤) */
	public void onCaseOpened(long caseId, SubjectType type, String hash) {
		if (!enabled) {
			return;
		}
		try {
			List<Long> members = linkedMembers(type, hash);
			store.pause(members, caseId);
			log.info("케이스 {} 열림 → 연결 계정 {}개 자동 멈춤 (결제 전 본인 재확인)", caseId, members.size());
		} catch (RuntimeException e) {
			log.warn("케이스 {} 자동 멈춤 실패 (케이스는 그대로): {}", caseId, e.toString());
		}
	}

	/**
	 * 관리자가 케이스를 판정한 뒤 (커밋 뒤). 차단·제한은 member.status가 이어받고, 오탐 해제는 재확인 기회를 되돌린다.
	 *
	 * @param cleared 오탐 해제(CLEAR)
	 */
	public void onCaseClosed(long caseId, SubjectType type, String hash, boolean cleared) {
		try {
			List<Long> members = linkedMembers(type, hash);
			store.unpause(members, caseId);
			if (cleared) {
				store.resetSelfCheck(members);
			}
		} catch (RuntimeException e) {
			log.warn("케이스 {} 판정 뒤 멈춤 해제 실패: {}", caseId, e.toString());
		}
	}
}
