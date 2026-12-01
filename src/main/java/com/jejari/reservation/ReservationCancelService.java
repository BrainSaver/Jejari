package com.jejari.reservation;

import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import com.jejari.common.error.BusinessException;
import com.jejari.event.EventType;
import com.jejari.event.outbox.OutboxRecorder;
import com.jejari.payment.pg.PgClient;
import com.jejari.payment.pg.PgClient.RefundResult;
import com.jejari.reservation.ReservationQueryService.CancelInfo;
import com.jejari.reservation.ReservationQueryService.Detail;
import com.jejari.risk.admin.CaseActionService;
import com.jejari.seat.SeatErrorCode;
import com.jejari.seat.SeatReleaseService;
import com.jejari.seat.SeatReleaseService.ReturnedSeats;

/**
 * CNL-01 취소 수수료 미리보기, CNL-02 확정 예약 취소·환불 (concurrency.md §8). 결제 전 취소(RSV-05)는 좌석 쪽
 * {@link SeatReleaseService#cancelBeforePay}가 하고, 취소 요청 하나({@code POST /reservations/{id}/cancel})를
 * 상태에 따라 나눠 보낸다 ({@link #cancel}).
 *
 * <pre>
 * 확정 취소 트랜잭션 (§8.1, actor USER)
 *  0. reservation 행 FOR UPDATE (내 예약, §0.4 락 순서의 첫 행)
 *  1. 상태 CONFIRMED 확인 → 수수료 다시 계산 (미리보기와 같은 계산, 잠근 뒤라 그 사이 바뀐 것 없음)
 *  2. reservation CONFIRMED → CANCELED (조건부 UPDATE)
 *  3. 좌석 SOLD 행 삭제 + 매수 카운터 감소 (SeatReleaseService.returnSoldSeatsInCurrentTx, 커밋 뒤 REOFFER)
 *  4. cancellation INSERT (USER, 수수료·환불액·구매 후 분·출발 전 분, refund_status REQUESTED, resold_yn N)
 *  5. outbox RESERVATION_CANCELED + reservation_history (CONFIRMED → CANCELED, USER)
 * 커밋 뒤 (§8.2): PG 환불 → 성공하면 cancellation DONE + payment REFUNDED (같은 트랜잭션), 실패하면 FAILED (CNL-03 재시도 대상)
 * </pre>
 *
 * <ul>
 *   <li><b>수수료를 잠근 뒤 다시 계산</b>: 미리보기 값을 클라이언트에서 받지 않는다. 남이 보낸 수수료를 믿으면 0원으로 바꿔 보낼 수 있다.</li>
 *   <li><b>환불은 트랜잭션 밖</b> (§0.6): PG 호출 중에 DB 락을 잡고 있지 않는다. 환불 키 {@code cancel:<cancel_id>}로 재시도해도 한 번만 환불된다.</li>
 *   <li>관리자 강제 취소(ADM-07, {@link #cancelByAdmin})도 같은 트랜잭션을 actor ADMIN으로 쓴다: 기본은 수수료 면제·전액 환불,
 *       면제하지 않으면(매크로 판정) 사용자 취소와 같은 수수료(단체는 단체 위약금). admin_action 기록.</li>
 *   <li>사용자 취소(USER)만 위험 점수 신호다. 이 취소는 예약 이벤트로 risk-signal이 받아 다음 1분 배치에 반영한다.</li>
 * </ul>
 */
@Service
public class ReservationCancelService {
	private static final Logger log = LoggerFactory.getLogger(ReservationCancelService.class);

	private final JdbcTemplate jdbc;
	private final TransactionTemplate tx;
	private final ReservationQueryService queries;
	private final SeatReleaseService seats;
	private final OutboxRecorder outbox;
	private final PgClient pg;
	private final Clock clock;

	public ReservationCancelService(JdbcTemplate jdbc, TransactionTemplate tx, ReservationQueryService queries,
			SeatReleaseService seats, OutboxRecorder outbox, PgClient pg, Clock clock) {
		this.jdbc = jdbc;
		this.tx = tx;
		this.queries = queries;
		this.seats = seats;
		this.outbox = outbox;
		this.pg = pg;
		this.clock = clock;
	}

	// ------------------------------------------------------------ CNL-01

	/**
	 * @param paidAmount             결제 금액
	 * @param departureAt            승차역 출발 시각
	 * @param minutesBeforeDeparture 출발까지 남은 분 (출발 후면 음수)
	 * @param feeRate                적용 수수료율
	 * @param fee                    수수료
	 * @param refund                 환불 예정액
	 */
	public record Quote(long reservationId, long paidAmount, Instant departureAt, long minutesBeforeDeparture,
			BigDecimal feeRate, long fee, long refund) {
	}

	public Quote quote(long memberId, long reservationId) {
		rejectGroup(memberId, reservationId);
		return quoteWholeGroup(memberId, reservationId);
	}

	/** 단체 전체 취소 미리보기 (단체 화면 전용, 확정 예약). 계산은 개인과 같은 {@link #toQuote} (cancelInfo가 단체 위약금으로 나눔) */
	public Quote quoteWholeGroup(long memberId, long reservationId) {
		Detail d = queries.detail(memberId, reservationId); // 남의 예약·없는 예약은 여기서 404
		return toQuote(d);
	}

	/** 단체 예약은 단체 화면에서 대표자가 취소한다: 일부 취소로 기준 인원 밑이면 전체 일괄 취소 경고를 먼저 보여 줘야 해서 (§18.6a) */
	private void rejectGroup(long memberId, long reservationId) {
		List<String> src = jdbc.queryForList("SELECT source FROM reservation WHERE reservation_id = ? AND member_id = ?",
				String.class, reservationId, memberId);
		if (!src.isEmpty() && "GROUP".equals(src.get(0))) {
			throw new BusinessException(ReservationErrorCode.GROUP_CANCEL_VIA_GROUP);
		}
	}

	private static Quote toQuote(Detail d) {
		if (!"CONFIRMED".equals(d.summary().status())) {
			throw new BusinessException(ReservationErrorCode.RESERVATION_NOT_CONFIRMED);
		}
		CancelInfo c = d.cancel();
		if (!c.cancelable()) {
			if (!"CANCEL_NOT_ALLOWED".equals(c.reason())) {
				log.error("확정 예약 {}의 수수료를 정할 수 없음 ({}) → 취소 불가", d.summary().reservationId(), c.reason());
			}
			throw new BusinessException(ReservationErrorCode.CANCEL_NOT_ALLOWED);
		}
		long paid = c.fee() + c.refund(); // = 결제 금액 (단체가 일부 취소했으면 남은 금액, cancelInfo가 계산)
		return new Quote(d.summary().reservationId(), paid, d.summary().from().time(), c.minutesBeforeDeparture(),
				c.feeRate(), c.fee(), c.refund());
	}

	// ------------------------------------------------------------ 취소 요청 나누기

	/**
	 * @param kind         BEFORE_PAY (결제 전 취소) / CONFIRMED (확정 취소)
	 * @param refundStatus 확정 취소의 환불 상태 (DONE / FAILED / REQUESTED), 결제 전 취소면 null
	 */
	public record CancelResponse(long reservationId, String status, String kind, Long runId, int seatCount,
			long cancelFee, long refundAmount, String refundStatus) {
	}

	/**
	 * 취소 요청 하나를 상태에 따라 나눈다. HOLD·PAYMENT_PENDING은 결제 전 취소(좌석 쪽 규칙: PAYMENT_PENDING은 409),
	 * CONFIRMED는 확정 취소. 상태를 읽은 뒤 바뀌어도 각 경로가 조건부 UPDATE라 안전하다.
	 */
	public CancelResponse cancel(long memberId, long reservationId) {
		rejectGroup(memberId, reservationId);
		return cancelAny(memberId, reservationId);
	}

	/**
	 * 단체 전체 취소 (§18.6a). 단체 화면({@code GroupCancelService})이 대표자 확인·경고를 마친 뒤 부른다.
	 * 결제 전(HOLD)이면 결제 전 취소, 확정이면 단체 위약금으로 확정 취소. 열린 트랜잭션 밖에서 불러야 한다 (환불 §0.6).
	 */
	public CancelResponse cancelWholeGroup(long repMemberId, long reservationId) {
		return cancelAny(repMemberId, reservationId);
	}

	private CancelResponse cancelAny(long memberId, long reservationId) {
		List<String> st = jdbc.queryForList("SELECT status FROM reservation WHERE reservation_id = ? AND member_id = ?",
				String.class, reservationId, memberId);
		if (st.isEmpty()) {
			throw new BusinessException(SeatErrorCode.RESERVATION_NOT_FOUND);
		}
		if (!"CONFIRMED".equals(st.get(0))) {
			SeatReleaseService.CancelResult r = seats.cancelBeforePay(memberId, reservationId);
			return new CancelResponse(r.reservationId(), r.status(), "BEFORE_PAY", r.runId(), r.seatCount(), 0, 0,
					null);
		}
		return cancelConfirmed(memberId, reservationId);
	}

	// ------------------------------------------------------------ CNL-02

	private record Done(long cancelId, long paymentId, String pgTxId, long refund, long runId, int seatCount,
			long fee, long actionId) {
	}

	CancelResponse cancelConfirmed(long memberId, long reservationId) {
		return cancelConfirmed(memberId, reservationId, null).cancel();
	}

	// ------------------------------------------------------------ ADM-07

	/** 취소 결과. actionId = 관리자 강제 취소를 남긴 admin_action 행 (사용자 취소면 0) */
	public record AdminCancelResponse(CancelResponse cancel, long actionId) {
	}

	/**
	 * 관리자 정보 (§8.1 ADMIN). admin_action에 누가·왜를 남긴다.
	 * adminId가 null이면 사람이 아닌 시스템 취소(§7.5-11 걸린 이용자의 표 회수, riskCaseId) — admin_action 없이 이력은 SYSTEM
	 */
	private record AdminActor(Long adminId, String memo, boolean waiveFee, Long riskCaseId) {
	}

	/**
	 * §7.5-11 걸린 이용자의 표 회수: 위험 점수 케이스가 열리면 그 수상한 행동 시간대에 결제한 확정 예약을 바로 취소한다.
	 * 관리자 강제 취소와 같은 계산(수수료 0·전액 환불, cancel_type ADMIN이라 위험 점수의 사용자 취소로 세지 않음)이고,
	 * 다른 점은 admin_action을 남기지 않고 이력 actor가 SYSTEM, 이벤트 reason이 RISK_RECALL(caseId 포함)이라는 것.
	 * 좌석은 취소표 대기자에게 먼저 간다 (§8.2). 이미 취소됐으면 RESERVATION_NOT_CONFIRMED
	 */
	public CancelResponse cancelForRisk(long memberId, long reservationId, long caseId) {
		return cancelConfirmed(memberId, reservationId, new AdminActor(null, null, true, caseId)).cancel();
	}

	/**
	 * ADM-07 예약 강제 취소 (§8.1 actor ADMIN). 사용자 확정 취소와 같은 트랜잭션이고 다른 점은 셋:
	 * 남의 예약이어도 되고, 수수료 0·결제 금액 전액 환불(출발 뒤여도), admin_action(CANCEL_RESERVATION)에 관리자·사유를 남긴다.
	 * cancel_type ADMIN은 위험 점수에서 세지 않는다 ({@code RiskInputReader}·{@code SuspiciousCaseOpener}가 USER만 셈).
	 * 확정 예약만 받는다. 결제 전 예약은 기한이 지나면 스스로 풀리므로 강제 취소할 일이 없다.
	 *
	 * @param memo 사유 (5~500자, 필수)
	 */
	public AdminCancelResponse cancelByAdmin(long adminId, long reservationId, String memo) {
		return cancelByAdmin(adminId, reservationId, memo, true);
	}

	/**
	 * @param waiveFee true(기본)면 수수료 면제·전액 환불 (오탐·운영 사유). false면 사용자 취소와 같은 수수료를 받는다
	 *                 (매크로로 판정한 취소, 단체는 group_fee_policy). 그 계산이 불가(출발 뒤 한도·도착 뒤·정책 없음)면
	 *                 CANCEL_NOT_ALLOWED로 거절 — 면제로 다시 취소한다 (concurrency.md §8.1-4)
	 */
	public AdminCancelResponse cancelByAdmin(long adminId, long reservationId, String memo, boolean waiveFee) {
		String reason = CaseActionService.memo(memo);
		List<Long> owner = jdbc.queryForList("SELECT member_id FROM reservation WHERE reservation_id = ?", Long.class,
				reservationId);
		if (owner.isEmpty()) {
			throw new BusinessException(SeatErrorCode.RESERVATION_NOT_FOUND);
		}
		AdminActor actor = new AdminActor(adminId, reason, waiveFee, null);
		return cancelConfirmed(owner.get(0), reservationId, actor);
	}

	/** @param admin null이면 사용자 취소(USER), 아니면 관리자 강제 취소(ADMIN) */
	private AdminCancelResponse cancelConfirmed(long memberId, long reservationId, AdminActor admin) {
		String actorType = admin == null ? "USER" : "ADMIN";
		boolean system = admin != null && admin.adminId() == null; // §7.5-11 표 회수
		String historyActor = system ? "SYSTEM" : actorType;
		Done done = tx.execute(st -> {
			List<Timestamp> locked = jdbc.queryForList("""
					SELECT confirmed_at FROM reservation
					 WHERE reservation_id = ? AND member_id = ? AND status = 'CONFIRMED' FOR UPDATE""",
					Timestamp.class, reservationId, memberId);
			if (locked.isEmpty()) {
				// 그 사이 취소·환불됐거나 애초에 확정이 아님 (없는·남의 예약은 cancel()에서 이미 걸러짐)
				throw new BusinessException(ReservationErrorCode.RESERVATION_NOT_CONFIRMED);
			}
			Detail detail = queries.detail(memberId, reservationId);
			boolean waived = admin != null && admin.waiveFee();
			Quote q = waived ? adminQuote(detail, queries.alreadyCanceledAmount(reservationId)) : toQuote(detail); // 단체 여부는 detail.cancel()이 이미 나눔 (§18.6)
			Long policyId = waived ? null : detail.cancel().policyId();

			int n = jdbc.update("""
					UPDATE reservation SET status = 'CANCELED', canceled_at = SYSTIMESTAMP, updated_at = SYSTIMESTAMP,
					       version = version + 1
					 WHERE reservation_id = ? AND status = 'CONFIRMED' AND member_id = ?""", reservationId, memberId);
			if (n != 1) {
				throw new IllegalStateException("잠근 확정 예약을 취소하지 못함: " + reservationId);
			}
			ReturnedSeats returned = seats.returnSoldSeatsInCurrentTx(reservationId);
			// 단체 예약이면 남은 탑승자도 모두 취소(환불)로 (관리자 취소 포함, §18.6a). 개인 예약이면 0행
			jdbc.update("""
					UPDATE group_passenger SET status = 'REFUNDED', updated_at = SYSTIMESTAMP
					 WHERE status = 'ACTIVE' AND group_id IN (SELECT group_id FROM group_booking WHERE reservation_id = ?)""",
					reservationId);

			Instant now = clock.instant();
			long actionId = admin == null || system ? 0 : adminAction(admin, memberId, reservationId, now);
			Timestamp confirmedAt = locked.get(0);
			long minutesAfterPurchase = confirmedAt == null ? 0
					: Math.max(0, Duration.between(confirmedAt.toInstant(), now).toMinutes());
			long cancelId = jdbc.queryForObject("SELECT cancellation_seq.NEXTVAL FROM dual", Long.class);
			jdbc.update("""
					INSERT INTO cancellation (cancel_id, reservation_id, cancel_type, canceled_at, minutes_after_purchase,
					  minutes_before_departure, refund_amount, cancel_fee, fee_policy_id, refund_status, resold_yn)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'REQUESTED', 'N')""",
					cancelId, reservationId, actorType, Timestamp.from(now), minutesAfterPurchase,
					q.minutesBeforeDeparture(), q.refund(), q.fee(), policyId);

			Map<String, Object> payload = returned != null ? returned.eventPayload()
					: new LinkedHashMap<>(Map.of("reservationId", (Object) reservationId));
			payload.put("reason", system ? "RISK_RECALL" : actorType);
			if (system) {
				payload.put("caseId", admin.riskCaseId());
			}
			payload.put("cancelFee", q.fee());
			if (admin != null) {
				payload.put("feeWaived", waived);
			}
			payload.put("refundAmount", q.refund());
			payload.put("minutesAfterPurchase", minutesAfterPurchase);
			payload.put("minutesBeforeDeparture", q.minutesBeforeDeparture());
			String eventId = outbox.recordReservation(reservationId, EventType.RESERVATION_CANCELED, payload);
			jdbc.update("""
					INSERT INTO reservation_history (history_id, reservation_id, from_status, to_status, event_id, actor_type, changed_at)
					VALUES (reservation_history_seq.NEXTVAL, ?, 'CONFIRMED', 'CANCELED', ?, ?, SYSTIMESTAMP)""",
					reservationId, eventId, historyActor);

			List<Map<String, Object>> pay = jdbc.queryForList("""
					SELECT payment_id, pg_tx_id FROM payment WHERE reservation_id = ? AND status = 'APPROVED'""",
					reservationId);
			long paymentId = pay.isEmpty() ? 0 : ((Number) pay.get(0).get("PAYMENT_ID")).longValue();
			String pgTxId = pay.isEmpty() ? null : (String) pay.get(0).get("PG_TX_ID");
			return new Done(cancelId, paymentId, pgTxId, q.refund(),
					returned == null ? 0 : returned.runId(), returned == null ? 0 : returned.seatCount(), q.fee(),
					actionId);
		});

		String refundStatus = refund(reservationId, done);
		return new AdminCancelResponse(new CancelResponse(reservationId, "CANCELED", "CONFIRMED",
				done.runId() == 0 ? null : done.runId(), done.seatCount(), done.fee(), done.refund(), refundStatus),
				done.actionId());
	}

	// ------------------------------------------------------------ §18.6a 단체 일부 취소 (길동현)

	/**
	 * 단체 일부 취소 결과. cancelId는 확정 예약일 때만 (결제 전이면 돈이 오가지 않아 cancellation을 만들지 않음)
	 *
	 * @param fromStatus 취소할 때 예약 상태 (HOLD / CONFIRMED). 예약은 그대로 이 상태
	 */
	public record GroupSeatsCancel(long reservationId, String fromStatus, int seatCount, int remainingSeatCount,
			long fee, long refund, Long cancelId, long paymentId, String pgTxId) {
	}

	/** 단체 일부 취소 미리보기: 고른 좌석만 group_fee_policy로 (결제 전이면 0원) */
	public Quote quoteGroupSeats(long memberId, long reservationId, List<Long> seatIds) {
		Detail d = queries.detail(memberId, reservationId);
		String status = d.summary().status();
		long sum = seatAmounts(reservationId, seatIds).values().stream().mapToLong(Long::longValue).sum();
		if ("HOLD".equals(status)) {
			return new Quote(reservationId, sum, d.summary().from().time(), 0, BigDecimal.ZERO, 0, 0);
		}
		if (!"CONFIRMED".equals(status)) {
			throw new BusinessException(ReservationErrorCode.RESERVATION_NOT_CONFIRMED);
		}
		return groupSeatsQuote(d, seatAmounts(reservationId, seatIds));
	}

	private Quote groupSeatsQuote(Detail d, Map<Long, Long> amounts) {
		long sum = amounts.values().stream().mapToLong(Long::longValue).sum();
		CancelFeeCalculator.Quote q = GroupFeeCalculator.quote(queries.groupBands(), d.summary().from().time(),
				d.summary().to().time(), clock.instant(), List.copyOf(amounts.values()), sum);
		if (!q.cancelable()) {
			throw new BusinessException(ReservationErrorCode.CANCEL_NOT_ALLOWED);
		}
		return new Quote(d.summary().reservationId(), sum, d.summary().from().time(), q.minutesBeforeDeparture(),
				q.feeRate(), q.fee(), q.refund());
	}

	/** 이 예약의 좌석 중 고른 것의 금액 (좌석 ID 순). 하나라도 이 예약 좌석이 아니면 400 */
	private Map<Long, Long> seatAmounts(long reservationId, List<Long> seatIds) {
		if (seatIds == null || seatIds.isEmpty()) {
			throw new BusinessException(com.jejari.common.error.CommonErrorCode.INVALID_REQUEST);
		}
		List<Long> ids = seatIds.stream().distinct().sorted().toList();
		String in = String.join(", ", java.util.Collections.nCopies(ids.size(), "?"));
		List<Object> args = new java.util.ArrayList<>();
		args.add(reservationId);
		args.addAll(ids);
		Map<Long, Long> out = new java.util.TreeMap<>();
		jdbc.query("SELECT seat_id, amount FROM reservation_seat WHERE reservation_id = ? AND seat_id IN (" + in + ")",
				rs -> {
					out.put(rs.getLong(1), rs.getLong(2));
				}, args.toArray());
		if (out.size() != ids.size()) {
			throw new BusinessException(com.jejari.common.error.CommonErrorCode.INVALID_REQUEST, "이 예약의 좌석이 아닌 것이 있습니다.");
		}
		return out;
	}

	/**
	 * 단체 일부 취소 (§18.6a). <b>이미 열린 트랜잭션 안에서</b>, group_booking을 먼저 잠근 쪽(GroupCancelService)이 부른다.
	 * 예약은 살아 있고 고른 좌석만 뺀다.
	 *
	 * <pre>
	 *  0. reservation 행 FOR UPDATE (대표자 예약, 단체, HOLD 또는 CONFIRMED)
	 *  1. 고른 좌석 금액 → 확정이면 group_fee_policy 위약금 (잠근 뒤 다시 계산), 결제 전이면 0
	 *  2. seat_inventory 그 좌석 행 삭제 (커밋 뒤 REOFFER → 일반 대기자 먼저, §9)
	 *  3. reservation_seat 그 좌석 삭제, reservation.seat_count·total_amount 감소
	 *  4. 확정이면 cancellation INSERT (USER, 그 좌석의 위약금·환불액)
	 *  5. outbox RESERVATION_CANCELED (partial = true, 그 좌석만) — seat-release가 이 좌석만 대기자에게
	 * 커밋 뒤: {@link #refundGroupSeats} (일부 환불, 결제는 APPROVED 유지)
	 * </pre>
	 */
	public GroupSeatsCancel cancelGroupSeatsInCurrentTx(long repMemberId, long reservationId, List<Long> seatIds) {
		if (!TransactionSynchronizationManager.isActualTransactionActive()) {
			throw new IllegalStateException("cancelGroupSeatsInCurrentTx는 트랜잭션 안에서");
		}
		List<Map<String, Object>> locked = jdbc.queryForList("""
				SELECT status, confirmed_at, seat_count FROM reservation
				 WHERE reservation_id = ? AND member_id = ? AND source = 'GROUP' FOR UPDATE""", reservationId, repMemberId);
		if (locked.isEmpty()) {
			throw new BusinessException(SeatErrorCode.RESERVATION_NOT_FOUND);
		}
		String status = (String) locked.get(0).get("STATUS");
		if ("PAYMENT_PENDING".equals(status)) {
			throw new BusinessException(SeatErrorCode.PAYMENT_IN_PROGRESS);
		}
		if (!"HOLD".equals(status) && !"CONFIRMED".equals(status)) {
			throw new BusinessException(ReservationErrorCode.CANCEL_NOT_ALLOWED);
		}
		boolean confirmed = "CONFIRMED".equals(status);
		Map<Long, Long> amounts = seatAmounts(reservationId, seatIds);
		int seatCount = ((Number) locked.get(0).get("SEAT_COUNT")).intValue();
		if (amounts.size() >= seatCount) {
			throw new IllegalStateException("일부 취소로 모든 좌석을 뺄 수 없음 (전체 취소로): " + reservationId);
		}
		long sum = amounts.values().stream().mapToLong(Long::longValue).sum();
		Detail detail = queries.detail(repMemberId, reservationId);
		Quote q = confirmed ? groupSeatsQuote(detail, amounts)
				: new Quote(reservationId, sum, detail.summary().from().time(), 0, BigDecimal.ZERO, 0, 0);

		List<Long> ids = List.copyOf(amounts.keySet());
		ReturnedSeats returned = seats.returnGroupSeatsInCurrentTx(reservationId, ids);
		String in = String.join(", ", java.util.Collections.nCopies(ids.size(), "?"));
		List<Object> args = new java.util.ArrayList<>();
		args.add(reservationId);
		args.addAll(ids);
		jdbc.update("DELETE FROM reservation_seat WHERE reservation_id = ? AND seat_id IN (" + in + ")", args.toArray());
		jdbc.update("""
				UPDATE reservation SET seat_count = seat_count - ?, total_amount = total_amount - ?,
				       updated_at = SYSTIMESTAMP, version = version + 1
				 WHERE reservation_id = ?""", ids.size(), sum, reservationId);

		Instant now = clock.instant();
		Long cancelId = null;
		long minutesAfterPurchase = 0;
		if (confirmed) {
			Timestamp confirmedAt = (Timestamp) locked.get(0).get("CONFIRMED_AT");
			minutesAfterPurchase = confirmedAt == null ? 0
					: Math.max(0, Duration.between(confirmedAt.toInstant(), now).toMinutes());
			cancelId = jdbc.queryForObject("SELECT cancellation_seq.NEXTVAL FROM dual", Long.class);
			jdbc.update("""
					INSERT INTO cancellation (cancel_id, reservation_id, cancel_type, canceled_at, minutes_after_purchase,
					  minutes_before_departure, refund_amount, cancel_fee, fee_policy_id, refund_status, resold_yn)
					VALUES (?, ?, 'USER', ?, ?, ?, ?, ?, NULL, 'REQUESTED', 'N')""",
					cancelId, reservationId, Timestamp.from(now), minutesAfterPurchase, q.minutesBeforeDeparture(),
					q.refund(), q.fee());
		}
		Map<String, Object> payload = returned.eventPayload();
		payload.put("reason", "USER");
		payload.put("partial", true); // 예약은 살아 있음. seats만 빈 좌석 (seat-release·위험 신호가 구분)
		payload.put("remainingSeatCount", seatCount - ids.size());
		payload.put("cancelFee", q.fee());
		payload.put("refundAmount", q.refund());
		payload.put("minutesAfterPurchase", minutesAfterPurchase);
		payload.put("minutesBeforeDeparture", q.minutesBeforeDeparture());
		outbox.recordReservation(reservationId, EventType.RESERVATION_CANCELED, payload);

		long paymentId = 0;
		String pgTxId = null;
		if (confirmed) {
			List<Map<String, Object>> pay = jdbc.queryForList("""
					SELECT payment_id, pg_tx_id FROM payment WHERE reservation_id = ? AND status = 'APPROVED'""",
					reservationId);
			paymentId = pay.isEmpty() ? 0 : ((Number) pay.get(0).get("PAYMENT_ID")).longValue();
			pgTxId = pay.isEmpty() ? null : (String) pay.get(0).get("PG_TX_ID");
		}
		return new GroupSeatsCancel(reservationId, status, ids.size(), seatCount - ids.size(), q.fee(), q.refund(),
				cancelId, paymentId, pgTxId);
	}

	/** 단체 일부 취소의 커밋 뒤 환불 (§8.2와 같은 {@link #refund}, 환불 키 cancel:&lt;cancel_id&gt;). 결제 전 취소면 null */
	public String refundGroupSeats(GroupSeatsCancel c) {
		if (c.cancelId() == null) {
			return null;
		}
		return refund(c.reservationId(), new Done(c.cancelId(), c.paymentId(), c.pgTxId(), c.refund(), 0,
				c.seatCount(), c.fee(), 0));
	}

	/**
	 * CNL-03 환불 재시도: 사용자·관리자 취소 한 건의 환불을 다시 요청한다. 처음 환불과 같은 {@link #refund}를 쓰므로
	 * 환불 키({@code cancel:<cancel_id>})가 같아 PG에서 한 번만 환불되고, DONE으로 바꾼 쪽만 REFUND_COMPLETED를 남긴다.
	 *
	 * @return 이번 결과 (DONE / FAILED). 이미 DONE이거나 없는 건이면 그 상태 또는 null
	 */
	public String retryRefund(long cancelId) {
		List<Map<String, Object>> rows = jdbc.queryForList("""
				SELECT c.reservation_id, c.refund_amount, c.cancel_fee, c.refund_status, p.payment_id, p.pg_tx_id
				  FROM cancellation c
				  LEFT JOIN payment p ON p.reservation_id = c.reservation_id AND p.status = 'APPROVED'
				 WHERE c.cancel_id = ? AND c.cancel_type IN ('USER', 'ADMIN')""", cancelId);
		if (rows.isEmpty()) {
			return null;
		}
		Map<String, Object> c = rows.get(0);
		if ("DONE".equals(c.get("REFUND_STATUS"))) {
			return "DONE";
		}
		long reservationId = ((Number) c.get("RESERVATION_ID")).longValue();
		Number paymentId = (Number) c.get("PAYMENT_ID");
		Done d = new Done(cancelId, paymentId == null ? 0 : paymentId.longValue(), (String) c.get("PG_TX_ID"),
				((Number) c.get("REFUND_AMOUNT")).longValue(), 0, 0, ((Number) c.get("CANCEL_FEE")).longValue(), 0);
		return refund(reservationId, d);
	}

	/** §8.1-4 ADMIN: 운영 사유 취소라 수수료 0, 결제 금액 전액. 출발 뒤여도 된다 (사용자 취소 규칙과 무관) */
	private static Quote adminQuote(Detail d, long alreadyCanceled) {
		// 단체가 앞서 일부 취소했으면 그만큼은 이미 돌려줬거나 위약금으로 받았다 (§18.6a). 개인 예약은 0
		long paid = d.payment() != null && "APPROVED".equals(d.payment().status())
				? Math.max(0, d.payment().amount() - alreadyCanceled)
				: d.summary().totalAmount();
		Instant departure = d.summary().from().time();
		Long before = d.cancel() == null ? null : d.cancel().minutesBeforeDeparture();
		return new Quote(d.summary().reservationId(), paid, departure, before == null ? 0 : before, BigDecimal.ZERO, 0,
				paid);
	}

	/**
	 * 강제 취소 기록. 예약 대상 조치는 그 예약 회원의 CI를 subject로, reservation_id를 채운다 (ERD admin_action).
	 * 취소와 같은 트랜잭션이라 기록 없이 취소만 되는 일은 없다.
	 */
	private long adminAction(AdminActor admin, long memberId, long reservationId, Instant at) {
		String ciHash = jdbc.queryForObject("SELECT ci_hash FROM member WHERE member_id = ?", String.class, memberId);
		long id = jdbc.queryForObject("SELECT admin_action_seq.NEXTVAL FROM dual", Long.class);
		jdbc.update("""
				INSERT INTO admin_action (action_id, admin_id, subject_type, subject_hash, action_type, memo, reservation_id, acted_at)
				VALUES (?, ?, 'CI', ?, 'CANCEL_RESERVATION', ?, ?, ?)""",
				id, admin.adminId(), ciHash, admin.memo(), reservationId, Timestamp.from(at));
		return id;
	}

	/**
	 * 커밋 뒤 PG 환불 (§8.2). 실패해도 취소는 이미 커밋됐으므로 예외를 던지지 않고 FAILED로 남긴다
	 * (환불 재시도 배치 CNL-03의 대상, 1차는 로그만).
	 */
	String refund(long reservationId, Done d) {
		if (TransactionSynchronizationManager.isActualTransactionActive()) {
			throw new IllegalStateException("환불은 트랜잭션 밖에서 (§0.6)");
		}
		RefundResult r;
		if (d.refund() == 0) {
			r = new RefundResult(true, null, null); // 돌려줄 돈이 없음 (수수료 100%)
		} else if (d.paymentId() == 0) {
			r = new RefundResult(false, null, "NO_APPROVED_PAYMENT");
		} else {
			try {
				r = pg.refund(d.paymentId(), d.pgTxId(), d.refund(), "cancel:" + d.cancelId());
			} catch (RuntimeException e) {
				log.warn("PG 환불 요청 실패 (취소 {}), 재시도 대상으로 남김: {}", d.cancelId(), e.toString());
				r = new RefundResult(false, null, "PG_ERROR");
			}
		}
		RefundResult result = r;
		tx.executeWithoutResult(st -> {
			if (result.done()) {
				int changed = jdbc.update("""
						UPDATE cancellation SET refund_status = 'DONE', refund_pg_tx_id = ?, updated_at = SYSTIMESTAMP
						 WHERE cancel_id = ? AND refund_status <> 'DONE'""", result.refundTxId(), d.cancelId());
				// 결제 전체가 돌려졌을 때만 REFUNDED: 단체 일부 취소(§18.6a)는 예약이 살아 있어 결제도 APPROVED로 남긴다.
				// 일부 취소 환불이 아직 안 끝났으면 그 재시도(CNL-03)가 APPROVED 결제를 찾아야 하므로 마찬가지
				jdbc.update("""
						UPDATE payment SET status = 'REFUNDED', updated_at = SYSTIMESTAMP
						 WHERE reservation_id = ? AND status = 'APPROVED'
						   AND EXISTS (SELECT 1 FROM reservation r WHERE r.reservation_id = payment.reservation_id
						                  AND r.status = 'CANCELED')
						   AND NOT EXISTS (SELECT 1 FROM cancellation c WHERE c.reservation_id = payment.reservation_id
						                      AND c.refund_status <> 'DONE')""", reservationId);
				// 환불 완료 이벤트 (CNL-03, 기능설계서 8장) → 알림(REFUNDED). DONE으로 바꾼 쪽만 남겨 한 번만 나간다.
				// 돌려준 돈이 없으면(수수료 100%) 환불이 아니므로 남기지 않는다 (길동현 추가)
				if (changed == 1 && d.refund() > 0) {
					Map<String, Object> payload = new LinkedHashMap<>();
					payload.put("reservationId", reservationId);
					payload.put("cancelId", d.cancelId());
					payload.put("refundAmount", d.refund());
					payload.put("refundPgTxId", result.refundTxId());
					outbox.recordReservation(reservationId, EventType.REFUND_COMPLETED, payload);
				}
			} else {
				jdbc.update("""
						UPDATE cancellation SET refund_status = 'FAILED', updated_at = SYSTIMESTAMP
						 WHERE cancel_id = ? AND refund_status = 'REQUESTED'""", d.cancelId());
				log.error("환불 실패 (취소 {}, 사유 {}) → refund_status FAILED", d.cancelId(), result.reason());
			}
		});
		return result.done() ? "DONE" : "FAILED";
	}

}
