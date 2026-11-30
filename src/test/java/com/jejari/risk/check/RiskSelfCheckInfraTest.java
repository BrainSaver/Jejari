package com.jejari.risk.check;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;

import com.jejari.common.error.BusinessException;
import com.jejari.member.verify.MockIdentityProvider;
import com.jejari.member.verify.MockIdentityProvider.Provider;
import com.jejari.payment.PaymentService;
import com.jejari.queue.redis.QueueKeys;
import com.jejari.risk.SubjectType;
import com.jejari.risk.admin.CaseActionService;
import com.jejari.risk.admin.CaseActionService.ActionCommand;
import com.jejari.risk.cache.RiskScoreCache;
import com.jejari.seat.SeatHoldService;
import com.jejari.seat.SeatHoldService.HoldCommand;
import com.jejari.seat.SeatHoldService.SeatRequest;
import com.jejari.support.NoRunningApp;

/**
 * 걸린 사람 처리 흐름 (11-30, docs/길동현/features/2단계-봇-탐지-설계.md):
 * 케이스가 열리면 자동 멈춤 → 결제 때 좌석을 두고 본인 재확인 → 하루 한 번 → 관리자가 차단·해제.
 * 실제 Oracle·Redis로 결제 시작(PaymentService)부터 관리자 판정(CaseActionService)까지.
 */
@Tag("infra")
@ExtendWith(NoRunningApp.class)
@SpringBootTest(properties = {
		"spring.data.redis.database=15",
		"jejari.queue.scheduler-enabled=false",
		"jejari.risk.cache-resync-enabled=false",
		"jejari.seat.expiry-scanner-enabled=false",
		"jejari.payment.recheck-scanner-enabled=false",
		"jejari.event.relay.enabled=false"})
class RiskSelfCheckInfraTest { // T48, T49 (concurrency.md §16)

	static final long RUN = 9001;
	static final String FROM = "3900023";
	static final String TO = "3900114";
	/** 다른 통합 테스트와 겹치지 않는 회원 대역 (916001~916999) */
	static final long MEMBER_BASE = 916_000;
	static final AtomicLong NEXT = new AtomicLong(MEMBER_BASE + 1);
	static final long ADMIN = 916_999;
	static final String NAME = "한결";
	static final String PHONE = "01024681357";
	static final String CARD = "4111222233334441";

	@Autowired
	PaymentService payments;
	@Autowired
	SeatHoldService hold;
	@Autowired
	RiskAutoPause autoPause;
	@Autowired
	RiskSelfCheckService selfCheck;
	@Autowired
	RiskCheckStore store;
	@Autowired
	CaseActionService actions;
	@Autowired
	MockIdentityProvider identity;
	@Autowired
	JdbcTemplate jdbc;
	@Autowired
	StringRedisTemplate redis;

	String ci;
	long member;
	long caseId;
	List<Long> seatIds;
	int seatCursor;

	@BeforeEach
	void setUp() {
		cleanDb();
		redis.execute((RedisCallback<Object>) c -> {
			c.serverCommands().flushDb();
			return null;
		});
		jdbc.update("INSERT INTO admin_user (admin_id, login_id, password_hash, role, status) VALUES (?, ?, 'x', 'SUPERVISOR', 'ACTIVE')",
				ADMIN, "self-check-test");
		seatIds = jdbc.queryForList("SELECT seat_id FROM seat WHERE train_id = 1 ORDER BY seat_id DESC", Long.class)
				.subList(40, 80); // 카드 상한 테스트(맨 뒤 좌석)와 겹치지 않게
		seatCursor = 0;
		ci = identity.verify(NAME, PHONE, Provider.MOCK_PASS).ciHash();
		member = NEXT.getAndIncrement();
		jdbc.update("INSERT INTO member (member_id, email, ci_hash, name, status) VALUES (?, ?, ?, ?, 'ACTIVE')",
				member, "selfcheck" + member + "@infra-test.jejari.dev", ci, NAME);
		caseId = jdbc.queryForObject("SELECT suspicious_case_seq.NEXTVAL FROM dual", Long.class);
		jdbc.update("""
				INSERT INTO suspicious_case (case_id, subject_type, subject_hash, trigger_type, status, opened_at)
				VALUES (?, 'CI', ?, 'RULE', 'OPEN', SYSTIMESTAMP)""", caseId, ci);
	}

	@AfterEach
	void tearDown() {
		cleanDb();
	}

	// ------------------------------------------------------------ 자동 멈춤 → 좌석 유지

	@Test
	void 케이스가_열리면_점수가_낮아도_결제가_멈추고_좌석은_그대로다() {
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		assertThat(store.paused(member)).isTrue();

		long r = holdSeat();
		assertThat(code(() -> payments.start(member, r, key(), CARD))).isEqualTo("PAYMENT_CHECK_REQUIRED");
		assertThat(status(r)).isEqualTo("HOLD");
		assertThat(selfCheck.status(member)).isEqualTo(new RiskSelfCheckService.Status(true, true));
	}

	@Test
	void 본인_재확인을_통과하면_같은_예약을_결제한다() {
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		long r = holdSeat();
		code(() -> payments.start(member, r, key(), CARD));

		var passed = selfCheck.check(member, NAME, "010-2468-1357");
		assertThat(passed.passed()).isTrue();
		assertThat(passed.validSec()).isEqualTo(900);
		assertThat(payments.start(member, r, key(), CARD)).isNotNull();
		assertThat(status(r)).isIn("PAYMENT_PENDING", "CONFIRMED");
		assertThat(jdbc.queryForObject(
				"SELECT COUNT(*) FROM identity_verification WHERE member_id = ? AND result = 'SUCCESS'", Integer.class, member))
				.isEqualTo(1);
		// 케이스는 관리자 판단을 기다리며 그대로
		assertThat(store.paused(member)).isTrue();
	}

	@Test
	void 다른_사람_정보로는_풀리지_않고_기회도_쓰지_않는다() {
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		assertThat(code(() -> selfCheck.check(member, "남이", "01099998888"))).isEqualTo("RISK_CHECK_MISMATCH");
		assertThat(store.usedToday(member)).isZero();
		assertThat(jdbc.queryForObject(
				"SELECT COUNT(*) FROM identity_verification WHERE member_id = ? AND result = 'FAIL'", Integer.class, member))
				.isEqualTo(1);
		assertThat(selfCheck.check(member, NAME, PHONE).passed()).isTrue();
	}

	@Test
	void 하루_한_번만_두_번째는_관리자만이고_좌석도_풀린다() {
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		long r = holdSeat(); // 재확인 기회가 남아 있을 때 잡은 좌석
		selfCheck.check(member, NAME, PHONE);
		redis.delete(RiskCheckStore.passKey(member)); // 15분이 지남

		assertThat(code(() -> selfCheck.check(member, NAME, PHONE))).isEqualTo("RISK_CHECK_LIMIT");
		assertThat(code(() -> payments.start(member, r, key(), CARD))).isEqualTo("PAYMENT_RISK_BLOCKED");
		assertThat(status(r)).isEqualTo("CANCELED");
	}

	// ------------------------------------------------------------ 선점 단계 (§2.1-0a): 재확인으로도 못 푸는 사람만 막음

	@Test
	void 처음_걸린_ACTIVE_회원은_선점하고_재확인_뒤_결제까지_간다() {
		redis.opsForValue().set(RiskScoreCache.key(SubjectType.CI, ci), "85.00");
		redis.opsForValue().set(QueueKeys.RISK_SYNCED_AT, Instant.now().toString());
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);

		long r = holdSeat(); // SEAT_RISK_BLOCKED가 아님
		assertThat(status(r)).isEqualTo("HOLD");
		assertThat(code(() -> payments.start(member, r, key(), CARD))).isEqualTo("PAYMENT_CHECK_REQUIRED");
		assertThat(selfCheck.check(member, NAME, PHONE).passed()).isTrue();
		assertThat(payments.start(member, r, key(), CARD)).isNotNull();
		assertThat(status(r)).isIn("PAYMENT_PENDING", "CONFIRMED");
	}

	@Test
	void 오늘_재확인을_쓴_회원은_통과_시간이_지나면_선점에서_막히고_아무것도_남지_않는다() {
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		selfCheck.check(member, NAME, PHONE);
		long during = holdSeat(); // 통과 15분 안에는 잡을 수 있음 (risk:pass)
		assertThat(status(during)).isEqualTo("HOLD");
		redis.delete(RiskCheckStore.passKey(member)); // 15분이 지남

		int before = reservations();
		assertThat(code(this::holdSeat)).isEqualTo("SEAT_RISK_BLOCKED");
		assertThat(reservations()).isEqualTo(before);
	}

	@Test
	void 제한_회원은_오늘_기회가_남아도_선점에서_막힌다() {
		jdbc.update("UPDATE member SET status = 'RESTRICTED' WHERE member_id = ?", member);
		assertThat(store.canSelfCheck(member)).isTrue();
		assertThat(code(this::holdSeat)).isEqualTo("SEAT_RISK_BLOCKED");
		assertThat(reservations()).isZero();
	}

	@Test
	void 점수가_기준_이상이면_케이스_없이도_재확인을_요구한다() {
		redis.opsForValue().set(RiskScoreCache.key(SubjectType.CI, ci), "85.00");
		redis.opsForValue().set(QueueKeys.RISK_SYNCED_AT, Instant.now().toString()); // 캐시가 살아 있다는 표시 (없으면 Oracle 원본을 봄)
		long r = holdSeat();
		assertThat(code(() -> payments.start(member, r, key(), CARD))).isEqualTo("PAYMENT_CHECK_REQUIRED");
		assertThat(status(r)).isEqualTo("HOLD");
		selfCheck.check(member, NAME, PHONE);
		assertThat(payments.start(member, r, key(), CARD)).isNotNull();
	}

	@Test
	void 막혀_있지_않으면_재확인_기회를_쓰지_않는다() {
		assertThat(selfCheck.check(member, NAME, PHONE).validSec()).isZero();
		assertThat(store.usedToday(member)).isZero();
	}

	// ------------------------------------------------------------ 관리자 판정

	@Test
	void 관리자가_오탐으로_해제하면_멈춤이_풀리고_재확인_기회도_돌아온다() {
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		selfCheck.check(member, NAME, PHONE);
		redis.delete(RiskCheckStore.passKey(member));

		actions.act(ADMIN, caseId, new ActionCommand("NORMAL", "CLEAR", "가족 표를 차례로 산 사람"));
		assertThat(store.paused(member)).isFalse();
		assertThat(store.usedToday(member)).isZero();
		long r = holdSeat();
		assertThat(payments.start(member, r, key(), CARD)).isNotNull();
	}

	@Test
	void 관리자가_제한하면_멈춤은_풀리지만_제한이_이어받아_재확인으로_못_푼다() {
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		actions.act(ADMIN, caseId, new ActionCommand("MACRO", "RESTRICT", "고정 간격 0.3초 반복"));
		assertThat(store.paused(member)).isFalse();
		assertThat(selfCheck.status(member)).isEqualTo(new RiskSelfCheckService.Status(true, false));
		assertThat(code(() -> selfCheck.check(member, NAME, PHONE))).isEqualTo("RISK_CHECK_UNAVAILABLE");
	}

	@Test
	void 다른_케이스가_아직_열려_있으면_하나를_닫아도_멈춰_있다() {
		long other = jdbc.queryForObject("SELECT suspicious_case_seq.NEXTVAL FROM dual", Long.class);
		String card = "pay-" + UUID.randomUUID();
		jdbc.update("""
				INSERT INTO suspicious_case (case_id, subject_type, subject_hash, trigger_type, status, opened_at)
				VALUES (?, 'PAYMENT', ?, 'RULE', 'OPEN', SYSTIMESTAMP)""", other, card);
		autoPause.onCaseOpened(caseId, SubjectType.CI, ci);
		store.pause(List.of(member), other); // 카드 케이스로도 묶임

		actions.act(ADMIN, caseId, new ActionCommand("NORMAL", "CLEAR", "명의 케이스는 오탐"));
		assertThat(store.paused(member)).isTrue();
		jdbc.update("DELETE FROM suspicious_case WHERE case_id = ?", other);
	}

	// ------------------------------------------------------------ 도우미

	private long holdSeat() {
		long seatId = seatIds.get(seatCursor++);
		return hold.hold(member, new HoldCommand(RUN, FROM, TO, List.of(new SeatRequest(seatId, "ADULT")), "WEB", key()))
				.reservationId();
	}

	private int reservations() {
		return jdbc.queryForObject("SELECT COUNT(*) FROM reservation WHERE member_id = ?", Integer.class, member);
	}

	private static String key() {
		return UUID.randomUUID().toString();
	}

	private String status(long reservationId) {
		return jdbc.queryForObject("SELECT status FROM reservation WHERE reservation_id = ?", String.class, reservationId);
	}

	private static String code(Runnable call) {
		try {
			call.run();
		} catch (BusinessException e) {
			return e.getErrorCode().code();
		}
		throw new AssertionError("BusinessException이 나야 함");
	}

	private void cleanDb() {
		long lo = MEMBER_BASE + 1;
		long hi = MEMBER_BASE + 998;
		String mine = "SELECT reservation_id FROM reservation WHERE member_id BETWEEN " + lo + " AND " + hi;
		jdbc.update("DELETE FROM outbox_event WHERE aggregate_type = 'RESERVATION' AND aggregate_id IN (SELECT TO_CHAR(reservation_id) FROM reservation WHERE member_id BETWEEN ? AND ?)",
				lo, hi);
		jdbc.update("DELETE FROM cancellation WHERE reservation_id IN (" + mine + ")");
		jdbc.update("DELETE FROM payment WHERE reservation_id IN (" + mine + ")");
		jdbc.update("DELETE FROM payment_method WHERE member_id BETWEEN ? AND ?", lo, hi);
		jdbc.update("DELETE FROM reservation_history WHERE reservation_id IN (" + mine + ")");
		jdbc.update("DELETE FROM saga_instance WHERE reservation_id IN (" + mine + ")");
		jdbc.update("DELETE FROM reservation_seat WHERE reservation_id IN (" + mine + ")");
		jdbc.update("DELETE FROM seat_inventory WHERE reservation_id IN (" + mine + ")");
		jdbc.update("DELETE FROM reservation WHERE member_id BETWEEN ? AND ?", lo, hi);
		jdbc.update("DELETE FROM identity_verification WHERE member_id BETWEEN ? AND ?", lo, hi);
		if (ci != null) {
			jdbc.update("DELETE FROM purchase_counter WHERE ci_hash = ?", ci);
			jdbc.update("DELETE FROM suspicious_case WHERE subject_hash = ?", ci);
			jdbc.update("DELETE FROM admin_action WHERE subject_hash = ?", ci);
			jdbc.update("DELETE FROM risk_score_history WHERE subject_hash = ?", ci);
			jdbc.update("DELETE FROM risk_score WHERE subject_hash = ?", ci);
		}
		jdbc.update("DELETE FROM member WHERE member_id BETWEEN ? AND ?", lo, hi);
		jdbc.update("DELETE FROM admin_user WHERE admin_id = ?", ADMIN);
	}
}
