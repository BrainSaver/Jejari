package com.jejari.risk.check;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.jejari.reservation.ReservationCancelService;
import com.jejari.reservation.ReservationQueryService;
import com.jejari.risk.SubjectType;
import com.jejari.risk.batch.RiskInputReader;

import io.micrometer.core.instrument.MeterRegistry;

/**
 * 걸린 이용자의 표 회수 (concurrency.md §7.5-11, 12-01 팀 결정 "걸리자마자 바로 취소").
 *
 * <p>위험 점수 케이스가 열리면(규칙 적중 = 수상한 움직임) 그 대상(명의·기기·결제 수단)에 묶인 계정이 <b>수상한 행동 시간대</b>에
 * 결제 완료한 표를 바로 취소한다. 결제 단계 차단은 앞으로의 결제만 막아서, 걸리기 전에 매크로가 이미 산 표가 그대로 남았기 때문이다.
 *
 * <pre>
 * 시간대 = 케이스의 window_from ~ max(window_to, opened_at), 앞뒤로 {@code jejari.risk.recall.margin}(기본 30분)
 * 대상 표 = 그 시간대에 confirmed_at이 있는 CONFIRMED 예약, 출발 전, 단체 예약 제외, 케이스당 최대 {@value #MAX_PER_CASE}건
 * 취소 = {@link ReservationCancelService#cancelForRisk}: 수수료 0·전액 환불, 이력 SYSTEM, 좌석은 취소표 대기자 먼저
 * 알림 = 이용자가 다음에 들어오면 화면이 창으로 보여 준다 (GET /api/v1/me/risk-recalls)
 * </pre>
 *
 * <ul>
 * <li><b>단체 예약은 뺀다</b>: 대표 한 명 때문에 같이 탄 다른 사람들의 표까지 사라지므로. 케이스에서 관리자가 따로 본다</li>
 * <li><b>실패해도 케이스는 그대로</b>: 표 하나가 실패하면 로그만 남기고 다음 표로. 케이스·자동 멈춤은 이미 커밋돼 있다</li>
 * <li><b>되돌리지 않는다</b>: 오탐으로 해제(CLEAR)해도 취소한 표는 돌아오지 않는다 (환불은 이미 나감). 그래서 끌 수 있게 둔다</li>
 * <li><b>끄기</b>: {@code jejari.risk.recall=false}</li>
 * </ul>
 * 지표: {@code jejari_risk_recall_total{result=canceled|skipped|failed}}
 */
@Component
public class RiskTicketRecall {

	private static final Logger log = LoggerFactory.getLogger(RiskTicketRecall.class);
	static final int MAX_PER_CASE = 20;

	private final JdbcTemplate jdbc;
	private final ObjectProvider<ReservationCancelService> cancels;
	private final ObjectProvider<ReservationQueryService> queries;
	private final MeterRegistry meters;
	private final Clock clock;
	private final boolean enabled;
	private final Duration margin;

	public RiskTicketRecall(JdbcTemplate jdbc, ObjectProvider<ReservationCancelService> cancels,
			ObjectProvider<ReservationQueryService> queries, MeterRegistry meters, Clock clock,
			@Value("${jejari.risk.recall:true}") boolean enabled,
			@Value("${jejari.risk.recall-margin:30m}") Duration margin) {
		this.jdbc = jdbc;
		this.cancels = cancels;
		this.queries = queries;
		this.meters = meters;
		this.clock = clock;
		this.enabled = enabled;
		this.margin = margin;
	}

	/** 회수할 표 하나 */
	record Ticket(long reservationId, long memberId) {
	}

	/** 케이스가 열린 뒤 (트랜잭션 커밋 뒤). 예외를 던지지 않는다. @return 취소한 표 수 */
	public int onCaseOpened(long caseId, SubjectType type, String hash) {
		ReservationCancelService cancel = cancels.getIfAvailable();
		if (!enabled || cancel == null) {
			return 0;
		}
		List<Ticket> tickets;
		try {
			tickets = tickets(caseId, type, hash);
		} catch (RuntimeException e) {
			log.warn("케이스 {} 표 회수 대상 조회 실패 (케이스는 그대로): {}", caseId, e.toString());
			return 0;
		}
		int done = 0;
		for (Ticket t : tickets) {
			try {
				if (departed(t)) {
					count("skipped");
					continue;
				}
				cancel.cancelForRisk(t.memberId(), t.reservationId(), caseId);
				done++;
				count("canceled");
			} catch (RuntimeException e) {
				// 그 사이 사용자가 취소했거나(RESERVATION_NOT_CONFIRMED) DB 오류. 다음 표는 계속
				count("failed");
				log.warn("케이스 {} 표 회수 실패 예약 {}: {}", caseId, t.reservationId(), e.toString());
			}
		}
		if (!tickets.isEmpty()) {
			log.info("케이스 {} 열림 → 수상한 시간대에 결제한 표 {}건 중 {}건 취소(전액 환불)", caseId, tickets.size(), done);
		}
		return done;
	}

	/** 케이스 시간대 ± margin 안에 결제 완료한 확정 예약 (그 대상에 묶인 계정, 단체 제외) */
	List<Ticket> tickets(long caseId, SubjectType type, String hash) {
		List<Timestamp[]> win = jdbc.query("SELECT window_from, window_to, opened_at FROM suspicious_case WHERE case_id = ?",
				(rs, i) -> new Timestamp[] {rs.getTimestamp(1), rs.getTimestamp(2), rs.getTimestamp(3)}, caseId);
		if (win.isEmpty()) {
			return List.of();
		}
		Instant opened = win.get(0)[2].toInstant();
		Instant from = win.get(0)[0] == null ? opened.minus(Duration.ofHours(1)) : win.get(0)[0].toInstant();
		Instant to = win.get(0)[1] == null || win.get(0)[1].toInstant().isBefore(opened) ? opened : win.get(0)[1].toInstant();
		return jdbc.query("""
				SELECT reservation_id, member_id FROM reservation
				 WHERE member_id IN (""" + RiskInputReader.membersOf(type) + """
				 ) AND status = 'CONFIRMED' AND source <> 'GROUP'
				   AND confirmed_at >= ? AND confirmed_at <= ?
				 ORDER BY confirmed_at FETCH FIRST %d ROWS ONLY""".formatted(MAX_PER_CASE),
				(rs, i) -> new Ticket(rs.getLong(1), rs.getLong(2)), hash, Timestamp.from(from.minus(margin)),
				Timestamp.from(to.plus(margin)));
	}

	/** 이미 출발한 표는 취소하지 않는다 (탄 표를 돌려줄 수는 없음). 출발 시각을 모르면 취소한다 */
	private boolean departed(Ticket t) {
		ReservationQueryService q = queries.getIfAvailable();
		if (q == null) {
			return false;
		}
		Instant dep = q.detail(t.memberId(), t.reservationId()).summary().from().time();
		return dep != null && !dep.isAfter(clock.instant());
	}

	private void count(String result) {
		meters.counter("jejari.risk.recall", "result", result).increment();
	}
}
