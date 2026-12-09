package com.jejari.group;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import com.jejari.common.error.BusinessException;
import com.jejari.common.error.ErrorCode;
import com.jejari.common.hmac.Pseudonymizer;
import com.jejari.group.GroupApplyService.ApplyCommand;
import com.jejari.group.GroupApplyService.ApplyResult;
import com.jejari.group.GroupApplyService.PassengerInput;
import com.jejari.group.GroupCancelService.Preview;
import com.jejari.group.GroupCancelService.Result;
import com.jejari.reservation.ReservationCancelService;
import com.jejari.reservation.ReservationErrorCode;
import com.jejari.seat.SeatKeys;
import com.jejari.seat.SeatPaymentService;
import com.jejari.seat.SeatReleaseService;
import com.jejari.support.FullStackInfraTest;

/**
 * 단체 취소 (concurrency.md §18.6a)를 실제 Oracle·Redis로 확인한다.
 *
 * <ul>
 * <li>G9: 일부 취소 → 고른 좌석만 풀림(REOFFER = 일반 대기자 먼저), 남은 좌석은 그대로</li>
 * <li>G10: 남는 인원이 11명 밑이면 확인 없이는 거절, 확인하면 단체 전체 취소</li>
 * <li>G11: 결제 뒤 일부 취소 → 그 사람 몫만 단체 위약금·일부 환불, 결제는 APPROVED 유지. 뒤이은 전체 취소는 남은 금액만</li>
 * <li>G12: seat-release 보장 경로가 다시 돌아도 남은 탑승자 좌석(SOLD:R)은 건드리지 않음</li>
 * <li>G13: 대표자만, 대표자는 빠질 수 없음, 예약 화면에서는 단체 취소 불가</li>
 * </ul>
 */
@FullStackInfraTest
class GroupCancelInfraTest {

	static final long RUN = FullStackInfraTest.ON_SALE_RUN; // 출발 45일 뒤 → 단체 위약금 1인 400원 구간
	static final long TRAIN = 1;
	static final String FROM = "3900023";
	static final String TO = "3900114";
	static final long MEMBER_BASE = 770_000; // 다른 통합 테스트와 겹치지 않는 대역 (정리 범위 +1~+9999 포함, 12-02)
	static final AtomicLong NEXT = new AtomicLong(MEMBER_BASE + 1);
	static final AtomicLong PHONE = new AtomicLong(20_000_000L + System.nanoTime() % 70_000_000L);
	static final ZoneId ZONE = ZoneId.of("Asia/Seoul");

	@Autowired
	GroupApplyService apply;
	@Autowired
	GroupCancelService cancel;
	@Autowired
	ReservationCancelService reservationCancel;
	@Autowired
	SeatPaymentService seatPay;
	@Autowired
	SeatReleaseService release;
	@Autowired
	Pseudonymizer pseudonymizer;
	@Autowired
	JdbcTemplate jdbc;
	@Autowired
	TransactionTemplate tx;
	@Autowired
	StringRedisTemplate redis;

	@BeforeEach
	void setUp() {
		cleanDb();
		redis.execute((RedisCallback<Object>) c -> {
			c.serverCommands().flushDb();
			return null;
		});
	}

	@AfterEach
	void tearDown() {
		cleanDb();
	}

	// ------------------------------------------------------------ 결제 전 (HOLD)

	@Test
	void 결제_전_일부_취소는_고른_좌석만_풀고_예약은_남은_인원으로_HOLD() {
		Group g = approved(13);
		long before = amount(g.reservationId());
		List<Long> gone = List.of(seatOf(g, 12), seatOf(g, 13));
		long goneAmount = count("SELECT SUM(amount) FROM reservation_seat WHERE reservation_id = ? AND seat_id IN (?, ?)",
				g.reservationId(), gone.get(0), gone.get(1));

		Preview p = cancel.preview(g.rep(), g.groupId(), List.of(12, 13));
		assertThat(p.cancelAll()).isFalse();
		assertThat(p.remainingCount()).isEqualTo(11);
		assertThat(p.fee()).as("결제 전이라 돈이 오가지 않음").isZero();

		Result r = cancel.cancel(g.rep(), g.groupId(), List.of(12, 13), false);

		assertThat(r.canceledAll()).isFalse();
		assertThat(r.canceledCount()).isEqualTo(2);
		assertThat(r.remainingCount()).isEqualTo(11);
		assertThat(r.refundStatus()).isNull();
		long res = g.reservationId();
		assertThat(str("SELECT status FROM reservation WHERE reservation_id = ?", res)).isEqualTo("HOLD");
		assertThat(count("SELECT seat_count FROM reservation WHERE reservation_id = ?", res)).isEqualTo(11);
		assertThat(amount(res)).isEqualTo(before - goneAmount);
		assertThat(count("SELECT COUNT(*) FROM seat_inventory WHERE reservation_id = ? AND status = 'HOLD'", res)).isEqualTo(11);
		assertThat(count("SELECT COUNT(*) FROM reservation_seat WHERE reservation_id = ?", res)).isEqualTo(11);
		assertThat(count("SELECT COUNT(*) FROM group_passenger WHERE group_id = ? AND status = 'REFUNDED'", g.groupId())).isEqualTo(2);
		assertThat(count("SELECT COUNT(*) FROM cancellation WHERE reservation_id = ?", res)).as("결제 전이라 취소 기록 없음").isZero();
		// 풀린 좌석은 일반 대기자 먼저 (REOFFER), 남은 좌석은 그대로 R
		for (long s : gone) {
			assertThat(redis.opsForValue().get(SeatKeys.hold(RUN, s, 0))).isEqualTo("REOFFER:" + res);
		}
		assertThat(redis.opsForValue().get(SeatKeys.hold(RUN, seatOf(g, 2), 0))).isEqualTo(Long.toString(res));
		String payload = str("""
				SELECT payload FROM outbox_event WHERE aggregate_id = ? AND event_type = 'RESERVATION_CANCELED'""",
				Long.toString(res));
		assertThat(payload).contains("\"partial\":true").contains("\"remainingSeatCount\":11");
	}

	@Test
	void 남는_인원이_11명_밑이면_확인_없이는_거절하고_확인하면_단체_전체를_취소한다() {
		Group g = approved(12);
		long res = g.reservationId();

		Preview p = cancel.preview(g.rep(), g.groupId(), List.of(12, 11));
		assertThat(p.cancelAll()).isTrue();
		assertThat(p.cancelAllReason()).isEqualTo("BELOW_MIN");
		assertThat(p.cancelCount()).isEqualTo(12);

		assertThat(code(() -> cancel.cancel(g.rep(), g.groupId(), List.of(12, 11), false)))
				.isEqualTo(GroupErrorCode.GROUP_CANCEL_ALL_CONFIRM_REQUIRED);
		assertThat(str("SELECT status FROM reservation WHERE reservation_id = ?", res)).as("거절이면 아무것도 안 바뀜").isEqualTo("HOLD");
		assertThat(count("SELECT COUNT(*) FROM group_passenger WHERE group_id = ? AND status = 'ACTIVE'", g.groupId())).isEqualTo(12);

		Result r = cancel.cancel(g.rep(), g.groupId(), List.of(12, 11), true);

		assertThat(r.canceledAll()).isTrue();
		assertThat(r.canceledCount()).isEqualTo(12);
		assertThat(str("SELECT status FROM reservation WHERE reservation_id = ?", res)).isEqualTo("CANCELED");
		assertThat(count("SELECT COUNT(*) FROM seat_inventory WHERE reservation_id = ?", res)).isZero();
		assertThat(count("SELECT COUNT(*) FROM group_passenger WHERE group_id = ? AND status = 'ACTIVE'", g.groupId())).isZero();
		assertThat(str("SELECT cancel_reason FROM group_booking WHERE group_id = ?", g.groupId())).contains("11명 미만");
		assertThat(redis.opsForValue().get(SeatKeys.hold(RUN, seatOf(g, 1), 0))).as("일반 대기자 먼저").isEqualTo("REOFFER:" + res);
	}

	// ------------------------------------------------------------ 결제 뒤 (CONFIRMED)

	@Test
	void 결제_뒤_일부_취소는_그_사람_몫만_위약금을_빼고_환불하고_이어진_전체_취소는_남은_금액만_돌려준다() {
		Group g = approved(13);
		long res = g.reservationId();
		long paid = confirm(g);
		List<Long> gone = List.of(seatOf(g, 13));
		long goneAmount = count("SELECT amount FROM reservation_seat WHERE reservation_id = ? AND seat_id = ?", res, gone.get(0));

		Result r1 = cancel.cancel(g.rep(), g.groupId(), List.of(13), false);

		assertThat(r1.canceledAll()).isFalse();
		assertThat(r1.fee()).as("출발 2일 전까지 1인 400원").isEqualTo(400);
		assertThat(r1.refund()).isEqualTo(goneAmount - 400);
		assertThat(r1.refundStatus()).isEqualTo("DONE");
		assertThat(str("SELECT status FROM reservation WHERE reservation_id = ?", res)).isEqualTo("CONFIRMED");
		assertThat(str("SELECT status FROM payment WHERE reservation_id = ?", res)).as("남은 인원 몫이 있어 결제는 그대로").isEqualTo("APPROVED");
		assertThat(count("SELECT COUNT(*) FROM seat_inventory WHERE reservation_id = ? AND status = 'SOLD'", res)).isEqualTo(12);
		assertThat(redis.opsForValue().get(SeatKeys.hold(RUN, gone.get(0), 0))).isEqualTo("REOFFER:" + res);
		assertThat(redis.opsForValue().get(SeatKeys.hold(RUN, seatOf(g, 2), 0))).isEqualTo("SOLD:" + res);

		// G12: seat-release 보장 경로가 이 이벤트로 다시 돌아도 남은 좌석은 SOLD:R 그대로
		release.compensateAfterRelease(res, List.of(gone.get(0), seatOf(g, 2)));
		assertThat(redis.opsForValue().get(SeatKeys.hold(RUN, seatOf(g, 2), 0))).isEqualTo("SOLD:" + res);
		assertThat(redis.opsForValue().get(SeatKeys.hold(RUN, gone.get(0), 0))).isEqualTo("REOFFER:" + res);

		// 미리보기·남은 결제액: 전체 취소면 남은 12명 몫만
		Preview p = cancel.preview(g.rep(), g.groupId(), List.of(12, 11));
		assertThat(p.cancelAll()).isTrue();
		assertThat(p.fee()).isEqualTo(12 * 400);
		assertThat(p.fee() + p.refund()).isEqualTo(paid - goneAmount);

		Result r2 = cancel.cancel(g.rep(), g.groupId(), List.of(12, 11), true);

		assertThat(r2.canceledAll()).isTrue();
		assertThat(r2.refund()).isEqualTo(paid - goneAmount - 12 * 400);
		long settled = count("SELECT SUM(refund_amount + cancel_fee) FROM cancellation WHERE reservation_id = ?", res);
		assertThat(settled).as("두 번 나눠 정산해도 결제 금액을 넘지 않음").isEqualTo(paid);
		assertThat(str("SELECT status FROM payment WHERE reservation_id = ?", res)).isEqualTo("REFUNDED");
		assertThat(count("SELECT COUNT(*) FROM group_passenger WHERE group_id = ? AND status = 'ACTIVE'", g.groupId())).isZero();
	}

	// ------------------------------------------------------------ 누가

	@Test
	void 대표자만_취소할_수_있고_대표자는_빠질_수_없고_예약_화면으로는_단체를_취소하지_않는다() {
		Group g = approved(13);
		long other = newRep().memberId();

		assertThat(code(() -> cancel.cancel(other, g.groupId(), List.of(13), false))).isEqualTo(GroupErrorCode.GROUP_NOT_FOUND);
		assertThat(code(() -> cancel.cancel(g.rep(), g.groupId(), List.of(1), false))).isEqualTo(GroupErrorCode.GROUP_REP_CANNOT_LEAVE);
		assertThat(code(() -> reservationCancel.cancel(g.rep(), g.reservationId())))
				.isEqualTo(ReservationErrorCode.GROUP_CANCEL_VIA_GROUP);
		assertThat(count("SELECT COUNT(*) FROM group_passenger WHERE group_id = ? AND status = 'ACTIVE'", g.groupId())).isEqualTo(13);
	}

	// ------------------------------------------------------------ 준비

	record Rep(long memberId, String ciHash, String phone) {
	}

	record Group(long groupId, long reservationId, long rep) {
	}

	private Group approved(int n) {
		makeQuota(n + 2);
		Rep rep = newRep();
		ApplyResult r = apply.apply(rep.memberId(), command(rep, n));
		assertThat(r.status()).isEqualTo("APPROVED");
		return new Group(r.groupId(), r.reservationId(), rep.memberId());
	}

	/** 결제 시작 → 좌석 확정 → CONFIRMED + 승인 결제 행 (PG 모의 거래 ID). 결제 금액을 돌려준다 */
	private long confirm(Group g) {
		long r = g.reservationId();
		LocalDateTime d = LocalDateTime.now(ZONE).plusMinutes(20);
		assertThat(Boolean.TRUE.equals(tx.execute(st -> {
			jdbc.update("""
					UPDATE reservation SET status = 'PAYMENT_PENDING', pay_deadline_at = ?, updated_at = SYSTIMESTAMP,
					       version = version + 1 WHERE reservation_id = ? AND status = 'HOLD'""", d, r);
			return seatPay.extendHoldInCurrentTx(r, d);
		}))).isTrue();
		assertThat(Boolean.TRUE.equals(tx.execute(st -> {
			jdbc.queryForObject("SELECT status FROM reservation WHERE reservation_id = ? FOR UPDATE", String.class, r);
			if (!seatPay.confirmSeatsInCurrentTx(r)) {
				st.setRollbackOnly();
				return false;
			}
			jdbc.update("""
					UPDATE reservation SET status = 'CONFIRMED', confirmed_at = SYSTIMESTAMP, updated_at = SYSTIMESTAMP,
					       version = version + 1 WHERE reservation_id = ? AND status = 'PAYMENT_PENDING'""", r);
			return true;
		}))).isTrue();
		long amount = amount(r);
		long method = jdbc.queryForObject("SELECT payment_method_seq.NEXTVAL FROM dual", Long.class);
		jdbc.update("INSERT INTO payment_method (method_id, member_id, method_hash, method_type, card_last4) VALUES (?, ?, ?, 'CARD', '4242')",
				method, g.rep(), "grpc-m-" + method);
		// 결제 번호 = 예약 번호 (앱 PaymentStartTx와 같은 규칙). payment_seq를 쓰면 앞선 테스트가 앱으로 결제한 DB에서
		// 예약 번호로 들어간 결제와 겹쳐 PK_PAYMENT 충돌 (테스트 순서에 따라 실패, 12-02 로컬 전체 테스트)
		jdbc.update("""
				INSERT INTO payment (payment_id, reservation_id, method_id, amount, status, pg_tx_id, idempotency_key,
				  requested_at, approved_at)
				VALUES (?, ?, ?, ?, 'APPROVED', ?, ?, SYSTIMESTAMP, SYSTIMESTAMP)""",
				r, r, method, amount, "mock-" + UUID.randomUUID(), UUID.randomUUID().toString());
		return amount;
	}

	private long seatOf(Group g, int passengerNo) {
		return jdbc.queryForObject("SELECT seat_id FROM group_passenger WHERE group_id = ? AND passenger_no = ?", Long.class,
				g.groupId(), passengerNo);
	}

	private long amount(long reservationId) {
		return count("SELECT total_amount FROM reservation WHERE reservation_id = ?", reservationId);
	}

	private Rep newRep() {
		long id = NEXT.getAndIncrement();
		String phone = "010" + PHONE.getAndIncrement();
		String ci = "grpc-ci-" + id;
		jdbc.update("""
				INSERT INTO member (member_id, email, ci_hash, name, phone_hash, status)
				VALUES (?, ?, ?, ?, ?, 'ACTIVE')""", id, "grpc" + id + "@infra-test.jejari.dev", ci, "대표", pseudonymizer.phone(phone));
		return new Rep(id, ci, phone);
	}

	private ApplyCommand command(Rep rep, int n) {
		List<PassengerInput> pax = new ArrayList<>();
		pax.add(new PassengerInput("대표자", rep.phone(), false, "ADULT", true));
		for (int i = 1; i < n; i++) {
			pax.add(new PassengerInput("탑승자", "010" + PHONE.getAndIncrement(), false, "ADULT", false));
		}
		return new ApplyCommand(RUN, FROM, TO, true, pax);
	}

	/** §18.1과 같은 모양: 일반실 객차 하나의 뒤쪽 좌석 q개를 BLOCKED + GROUP 키 */
	private void makeQuota(int q) {
		List<Long> seats = jdbc.queryForList("""
				SELECT seat_id FROM seat WHERE train_id = ? AND seat_grade = 'GENERAL'
				 AND car_no = (SELECT MAX(car_no) FROM seat WHERE train_id = ? AND seat_grade = 'GENERAL')
				 ORDER BY seat_id DESC FETCH FIRST ? ROWS ONLY""", Long.class, TRAIN, TRAIN, q);
		assertThat(seats).hasSize(q);
		for (long s : seats) {
			jdbc.update("""
					INSERT INTO seat_inventory (run_id, train_id, seat_id, segment_no, reservation_id, status, hold_expires_at)
					VALUES (?, ?, ?, 0, NULL, 'BLOCKED', NULL)""", RUN, TRAIN, s);
			redis.opsForValue().set(SeatKeys.hold(RUN, s, 0), SeatKeys.GROUP, Duration.ofDays(10));
		}
	}

	private static ErrorCode code(Runnable r) {
		try {
			r.run();
		} catch (BusinessException e) {
			return e.getErrorCode();
		}
		throw new AssertionError("BusinessException이 나야 함");
	}

	private String str(String sql, Object... args) {
		return jdbc.queryForObject(sql, String.class, args);
	}

	private long count(String sql, Object... args) {
		Long v = jdbc.queryForObject(sql, Long.class, args);
		return v == null ? 0 : v;
	}

	private void cleanDb() {
		long lo = MEMBER_BASE + 1;
		long hi = MEMBER_BASE + 9999;
		String mine = "SELECT reservation_id FROM reservation WHERE member_id BETWEEN " + lo + " AND " + hi;
		String groups = "SELECT group_id FROM group_booking WHERE rep_member_id BETWEEN " + lo + " AND " + hi;
		jdbc.update("DELETE FROM outbox_event WHERE aggregate_type = 'RESERVATION' AND aggregate_id IN (SELECT TO_CHAR(reservation_id) FROM reservation WHERE member_id BETWEEN ? AND ?)", lo, hi);
		jdbc.update("DELETE FROM group_passenger WHERE group_id IN (" + groups + ")");
		jdbc.update("DELETE FROM group_booking WHERE rep_member_id BETWEEN ? AND ?", lo, hi);
		for (String t : List.of("cancellation", "payment", "reservation_history", "saga_instance", "reservation_seat",
				"seat_inventory")) {
			jdbc.update("DELETE FROM " + t + " WHERE reservation_id IN (" + mine + ")");
		}
		jdbc.update("DELETE FROM seat_inventory WHERE run_id = ? AND status = 'BLOCKED'", RUN);
		jdbc.update("DELETE FROM payment_method WHERE member_id BETWEEN ? AND ?", lo, hi);
		jdbc.update("DELETE FROM reservation WHERE member_id BETWEEN ? AND ?", lo, hi);
		jdbc.update("DELETE FROM member WHERE member_id BETWEEN ? AND ?", lo, hi);
	}
}
