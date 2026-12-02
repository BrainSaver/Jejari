package com.jejari.risk.check.web;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.jejari.auth.AuthPrincipal;
import com.jejari.member.MemberAuthEnabled;
import com.jejari.reservation.ReservationQueryService;
import com.jejari.reservation.ReservationQueryService.Summary;

/**
 * 걸린 이용자의 표 회수 안내 (concurrency.md §7.5-11). 화면이 들어올 때 불러, 있으면 창을 띄운다.
 *
 * <pre>
 * GET /api/v1/me/risk-recalls → {"items":[{"reservationId","trainNo","from","to","departureAt","seatCount","refundAmount","canceledAt"}]}
 * </pre>
 *
 * 최근 7일 안에 시스템(SYSTEM)이 확정 예약을 취소한 것 = 표 회수뿐이다 (다른 확정 취소는 USER·ADMIN).
 * 한 번 본 창은 화면이 브라우저에 기억해 다시 띄우지 않는다 (서버에 "읽음"을 따로 두지 않음 — 새 테이블·키 없이).
 */
@RestController
@RequestMapping("/api/v1/me/risk-recalls")
@MemberAuthEnabled
public class RiskRecallController {

	static final Duration RECENT = Duration.ofDays(7);

	public record Item(long reservationId, String trainNo, String from, String to, Instant departureAt, int seatCount,
			long refundAmount, Instant canceledAt) {
	}

	public record Items(List<Item> items) {
	}

	private final JdbcTemplate jdbc;
	private final ObjectProvider<ReservationQueryService> queries;
	private final Clock clock;

	public RiskRecallController(JdbcTemplate jdbc, ObjectProvider<ReservationQueryService> queries, Clock clock) {
		this.jdbc = jdbc;
		this.queries = queries;
		this.clock = clock;
	}

	@GetMapping
	public ResponseEntity<Items> list(@AuthenticationPrincipal AuthPrincipal me) {
		record Row(long reservationId, long refund, Timestamp at) {
		}
		List<Row> rows = jdbc.query("""
				SELECT r.reservation_id, NVL(c.refund_amount, 0), h.changed_at
				  FROM reservation r
				  JOIN reservation_history h ON h.reservation_id = r.reservation_id
				  LEFT JOIN cancellation c ON c.reservation_id = r.reservation_id AND c.cancel_type = 'ADMIN'
				 WHERE r.member_id = ? AND r.status = 'CANCELED'
				   AND h.from_status = 'CONFIRMED' AND h.to_status = 'CANCELED' AND h.actor_type = 'SYSTEM'
				   AND h.changed_at >= ?
				 ORDER BY h.changed_at DESC FETCH FIRST 20 ROWS ONLY""",
				(rs, i) -> new Row(rs.getLong(1), rs.getLong(2), rs.getTimestamp(3)), me.memberId(),
				Timestamp.from(clock.instant().minus(RECENT)));
		ReservationQueryService q = queries.getIfAvailable();
		List<Item> out = new ArrayList<>();
		for (Row r : rows) {
			Summary s = q == null ? null : q.detail(me.memberId(), r.reservationId()).summary();
			out.add(new Item(r.reservationId(), s == null ? null : s.trainNo(), s == null ? null : s.from().name(),
					s == null ? null : s.to().name(), s == null ? null : s.from().time(), s == null ? 0 : s.seatCount(),
					r.refund(), r.at().toInstant()));
		}
		return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Items(out));
	}
}
