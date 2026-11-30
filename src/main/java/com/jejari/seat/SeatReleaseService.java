package com.jejari.seat;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import com.jejari.common.config.AppPolicy;
import com.jejari.common.error.BusinessException;
import com.jejari.seat.SeatReleaseTx.Released;
import com.jejari.seat.SeatReleaseTx.ReturnedSold;
import com.jejari.train.RunInfo;
import com.jejari.train.TrainRunReader;

import io.micrometer.core.instrument.MeterRegistry;

/**
 * 좌석 해제 (concurrency.md §7). 결제 기한 초과 자동 반환(RSV-03), 결제 전 취소(RSV-05), 결제 실패(PAY-03, Saga)가
 * 모두 이 한 곳을 지납니다. 확정 예약 취소(CNL-02, §8)의 좌석 반환도 {@link #returnSoldSeatsInCurrentTx}로 여기를 지납니다.
 *
 * <pre>
 * DB 트랜잭션 (§7.1, SeatReleaseTx): 예약 상태 전이 → HOLD 행 삭제 → 카운터 감소 → Saga·이력·outbox
 * 커밋 후 (§7.2, §14.3 빠른 경로): 좌석 키 → REOFFER:R (대기자 먼저), 한도 감소(limit_decr.lua, 예약당 한 번)
 * </pre>
 *
 * 커밋 후 보상이 앱 종료로 유실돼도, 같은 트랜잭션에 남긴 RESERVATION_EXPIRED·CANCELED 이벤트를
 * seat-release 소비자가 받아 같은 두 스크립트를 다시 실행합니다(보장 경로). 두 스크립트는 두 번 돌려도 결과가 같습니다.
 */
@Service
public class SeatReleaseService {

	private static final Logger log = LoggerFactory.getLogger(SeatReleaseService.class);

	/** 결제 전 취소 결과 */
	public record CancelResult(long reservationId, String status, Long runId, int seatCount) {
	}

	/**
	 * 확정 취소로 돌려준 좌석 (§8.1-2·3).
	 *
	 * @param seatIds       돌려준 좌석 ID 오름차순
	 * @param fromStationId 예약의 승차역 (취소표 제안 §9가 빈 구간을 정할 때 씀)
	 */
	public record ReturnedSeats(long reservationId, long runId, int seatCount, List<Long> seatIds, String fromStationId,
			String toStationId) {

		/**
		 * RESERVATION_CANCELED 이벤트 내용의 좌석 부분. seat-release 소비자(§9)가 이 모양으로 빈 좌석을 읽는다.
		 * CNL 쪽은 여기에 reason·cancelFee·refundAmount를 더해 outbox에 넣는다.
		 */
		public Map<String, Object> eventPayload() {
			return SeatReleaseTx.seatPayload(reservationId, runId, seatIds, fromStationId, toStationId, seatCount);
		}
	}

	private final SeatReleaseTx releaseTx;
	private final TrainRunReader runs;
	private final SeatScripts scripts;
	private final AppPolicy policy;
	private final StringRedisTemplate redis;
	private final JdbcTemplate jdbc;
	private final TransactionTemplate tx;
	private final MeterRegistry meters;
	private final SeatMapService seatMap;

	public SeatReleaseService(SeatReleaseTx releaseTx, TrainRunReader runs, SeatScripts scripts, AppPolicy policy,
			StringRedisTemplate redis, JdbcTemplate jdbc, TransactionTemplate tx, MeterRegistry meters,
			SeatMapService seatMap) {
		this.releaseTx = releaseTx;
		this.runs = runs;
		this.scripts = scripts;
		this.policy = policy;
		this.redis = redis;
		this.jdbc = jdbc;
		this.tx = tx;
		this.meters = meters;
		this.seatMap = seatMap;
	}

	/**
	 * RSV-03: 결제 기한이 지난 HOLD 예약 하나를 만료시킨다 (§6.1 스캐너가 건마다 부름).
	 * 앱이 여러 대라 같은 예약을 동시에 잡아도 조건부 UPDATE가 한쪽만 1행이 되므로 안전하다.
	 *
	 * @return 이번에 만료시켰으면 true, 이미 다른 경로가 처리했으면 false
	 */
	public boolean expire(long reservationId) {
		Released done = tx.execute(st -> releaseTx.release(reservationId, ReleaseReason.TIMEOUT, null));
		return afterCommit(done);
	}

	/**
	 * RSV-05 결제 전 취소 (§7.4). HOLD만 취소된다. 수수료가 없고 cancellation 행도 만들지 않는다.
	 * 같은 요청을 다시 보내면(이미 CANCELED) 그대로 성공을 돌려준다.
	 */
	public CancelResult cancelBeforePay(long memberId, long reservationId) {
		Released done = tx.execute(st -> releaseTx.release(reservationId, ReleaseReason.USER_BEFORE_PAY, memberId));
		if (done != null) {
			afterCommit(done);
			return new CancelResult(reservationId, "CANCELED", done.runId(), done.seatCount());
		}
		// 0행: 왜 안 됐는지 알려 준다 (남의 예약은 없는 예약과 같게 404)
		record Row(String status, long runId, int seatCount) {
		}
		List<Row> rows = jdbc.query("SELECT status, run_id, seat_count FROM reservation WHERE reservation_id = ? AND member_id = ?",
				(rs, i) -> new Row(rs.getString(1), rs.getLong(2), rs.getInt(3)), reservationId, memberId);
		if (rows.isEmpty()) {
			throw new BusinessException(SeatErrorCode.RESERVATION_NOT_FOUND);
		}
		Row row = rows.get(0);
		return switch (row.status()) {
			case "CANCELED" -> new CancelResult(reservationId, "CANCELED", row.runId(), row.seatCount());
			case "PAYMENT_PENDING" -> throw new BusinessException(SeatErrorCode.PAYMENT_IN_PROGRESS);
			case "EXPIRED" -> throw new BusinessException(SeatErrorCode.RESERVATION_EXPIRED);
			default -> throw new BusinessException(SeatErrorCode.RESERVATION_NOT_HOLD); // CONFIRMED는 확정 취소(CNL-02)
		};
	}

	/**
	 * §7.5 결제 단계 차단 (PaymentRiskGuard, 11-23): 위험 점수가 높아 결제를 막을 때 그 사람의 HOLD를 바로 풀어
	 * 다른 사람이 살 수 있게 한다. 본인 예약이고 HOLD일 때만 1행이 되며, 이미 결제 중·만료·취소면 아무것도 하지 않는다.
	 * actor SYSTEM이라 위험 점수의 사용자 취소 수에 세지 않는다.
	 *
	 * @return 풀었으면 true
	 */
	public boolean releaseForRiskBlock(long memberId, long reservationId) {
		Released done = tx.execute(st -> releaseTx.release(reservationId, ReleaseReason.RISK_BLOCKED, memberId));
		return afterCommit(done);
	}

	/**
	 * Saga·결제 쪽(C 길동현)이 부르는 해제. <b>이미 열린 트랜잭션 안에서</b> §7.1을 실행하고,
	 * 그 트랜잭션이 커밋되면 Redis 보상을 한다. 예: §5.2 결제 실패는 payment FAILED 기록과 같은 트랜잭션에서
	 * {@code releaseInCurrentTx(R, ReleaseReason.PAY_FAILED)}. 예약 행 락은 호출하는 쪽이 먼저 잡아도 되고 안 잡아도 된다.
	 *
	 * @return 해제했으면 true, 상태가 이미 바뀌어 아무것도 안 했으면 false (두 번 불러도 결과가 같다)
	 */
	public boolean releaseInCurrentTx(long reservationId, ReleaseReason reason) {
		requireTx("releaseInCurrentTx");
		Released done = releaseTx.release(reservationId, reason, null);
		if (done == null) {
			return false;
		}
		TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
			@Override
			public void afterCommit() {
				SeatReleaseService.this.afterCommit(done);
			}
		});
		return true;
	}

	/**
	 * CNL-02 확정 예약 취소(§8, D 강다인)가 부르는 좌석 반환. <b>이미 열린 트랜잭션 안에서</b> SOLD 행을 지우고
	 * 매수 카운터를 줄이며(§8.1-2·3), 그 트랜잭션이 커밋되면 좌석 키를 REOFFER:R로 바꿔 대기자에게 먼저 넘기고
	 * 한도를 되돌린다(§8.2, §14.3 빠른 경로).
	 *
	 * <p>순서: 호출하는 쪽이 먼저 {@code UPDATE reservation … CONFIRMED → CANCELED}(1행) → 이 메서드 →
	 * cancellation INSERT·이력·outbox {@code RESERVATION_CANCELED}(내용은 {@link ReturnedSeats#eventPayload()}에 덧붙임).
	 * 예약이 CANCELED가 아니면 IllegalStateException (순서를 잘못 부른 것).
	 *
	 * @return 돌려준 좌석. 이미 돌려줬으면 null (두 번 불러도 카운터는 한 번만 준다)
	 */
	public ReturnedSeats returnSoldSeatsInCurrentTx(long reservationId) {
		requireTx("returnSoldSeatsInCurrentTx");
		ReturnedSold done = releaseTx.returnSold(reservationId);
		if (done == null) {
			return null;
		}
		TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
			@Override
			public void afterCommit() {
				compensate(done.reservationId(), done.runId(), done.ciHash(), done.seatCount(), done.purchaseDay(),
						done.saleEventId(), done.seatIds(), "CONFIRMED_CANCEL", done.group());
			}
		});
		return new ReturnedSeats(done.reservationId(), done.runId(), done.seatCount(), done.seatIds(),
				done.fromStationId(), done.toStationId());
	}

	/**
	 * 단체 일부 취소(§18.6a, 길동현)가 부르는 좌석 반환. <b>이미 열린 트랜잭션 안에서</b> 이 예약의 좌석 중 고른 것만
	 * seat_inventory 행(HOLD 또는 SOLD)을 지우고, 커밋되면 그 좌석 키만 REOFFER:R로 바꿔 일반 대기자에게 먼저 넘긴다.
	 * 예약은 그대로 살아 있다(HOLD·CONFIRMED). 단체는 매수 카운터를 올리지 않았으므로 줄이지도 않는다 (§18.5).
	 *
	 * <p>호출하는 쪽이 reservation 행 락을 먼저 쥐고, 이 메서드 뒤에 reservation_seat 삭제·seat_count 감소·outbox
	 * {@code RESERVATION_CANCELED}(partial)를 같은 트랜잭션에 남긴다.
	 *
	 * @return 돌려준 좌석. 고른 좌석 중 하나라도 이 예약의 HOLD·SOLD 행이 아니면 IllegalStateException (전체 롤백)
	 */
	public ReturnedSeats returnGroupSeatsInCurrentTx(long reservationId, List<Long> seatIds) {
		requireTx("returnGroupSeatsInCurrentTx");
		if (seatIds == null || seatIds.isEmpty()) {
			throw new IllegalArgumentException("돌려줄 좌석이 없습니다");
		}
		record Row(long runId, String from, String to, String source, String status) {
		}
		Row row = jdbc.queryForObject("""
				SELECT run_id, from_station_id, to_station_id, source, status FROM reservation WHERE reservation_id = ?""",
				(rs, i) -> new Row(rs.getLong(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5)),
				reservationId);
		if (!"GROUP".equals(row.source()) || !("HOLD".equals(row.status()) || "CONFIRMED".equals(row.status()))) {
			throw new IllegalStateException("일부 좌석 반환은 살아 있는 단체 예약만: " + reservationId + " " + row.status());
		}
		List<Long> sorted = seatIds.stream().distinct().sorted().toList();
		String in = String.join(", ", java.util.Collections.nCopies(sorted.size(), "?"));
		List<Object> args = new ArrayList<>();
		args.add(reservationId);
		args.addAll(sorted);
		int deleted = jdbc.update("DELETE FROM seat_inventory WHERE reservation_id = ? AND status IN ('HOLD', 'SOLD')"
				+ " AND seat_id IN (" + in + ")", args.toArray());
		if (deleted != sorted.size()) {
			throw new IllegalStateException("예약 " + reservationId + "의 좌석 " + sorted.size() + "개 중 " + deleted + "개만 반환됨");
		}
		long runId = row.runId();
		TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
			@Override
			public void afterCommit() {
				reofferOnly(reservationId, runId, sorted, "GROUP_PARTIAL");
			}
		});
		return new ReturnedSeats(reservationId, runId, sorted.size(), sorted, row.from(), row.to());
	}

	/** 좌석 키만 REOFFER:R로 (한도는 건드리지 않음). 실패해도 seat-release 소비자가 다시 한다 */
	private void reofferOnly(long reservationId, long runId, List<Long> seatIds, String reasonTag) {
		meters.counter("jejari.seat.released", "reason", reasonTag).increment();
		try {
			if (!seatIds.isEmpty()) {
				List<String> seatKeys = seatIds.stream().map(id -> SeatKeys.hold(runId, id, HoldPlan.SEGMENT_NO)).toList();
				redis.execute(scripts.reoffer, seatKeys, Long.toString(reservationId),
						Long.toString(policy.getLong(AppPolicy.REOFFER_HOLD_SEC) * 1000));
			}
			seatMap.evict(runId);
		} catch (RuntimeException e) {
			log.warn("예약 {} 일부 좌석 반환 후 Redis 보상 실패 (seat-release가 다시 함)", reservationId, e);
		}
	}

	/** §7.2 커밋 후 보상 (빠른 경로) */
	private boolean afterCommit(Released done) {
		if (done == null) {
			return false;
		}
		compensate(done.reservationId(), done.runId(), done.ciHash(), done.seatCount(), done.purchaseDay(),
				done.saleEventId(), done.seatIds(), done.reason().name(), done.group());
		return true;
	}

	/**
	 * §14.3 <b>보장 경로</b>. 해제한 쪽이 커밋 직후 바로 하는 빠른 경로가 앱이 죽어 유실될 수 있어,
	 * {@code seat-release} 소비자가 빈 좌석 이벤트를 받아 같은 두 스크립트를 다시 돌린다.
	 * 두 번 돌려도 결과가 같다 ({@code reoffer.lua}는 이미 REOFFER면 TTL을 늘리지 않고,
	 * {@code limit_decr.lua}는 예약당 한 번만 감소한다).
	 *
	 * <p>값은 이벤트에서 믿지 않고 Oracle에서 다시 읽는다. 이벤트는 누가 넣었는지 모르고,
	 * 그 사이 상태가 바뀌었을 수도 있다.
	 *
	 * <p>예약을 못 읽으면 아무 일도 하지 않는다 (지워졌거나 아직 안 보이는 것이라 다음 전달에 다시 한다).
	 */
	public void compensateAfterRelease(long reservationId) {
		compensateAfterRelease(reservationId, List.of());
	}

	/**
	 * @param eventSeatIds 이벤트에 적힌 빈 좌석. 예약이 아직 살아 있는 단체 예약(일부 취소, §18.6a)일 때만 쓴다:
	 *                     그 좌석 중 이 예약이 DB에서 더 이상 쥐고 있지 않은 것만 REOFFER로 바꾼다. 남은 탑승자의 좌석
	 *                     (SOLD:R)은 건드리지 않는다. 예약이 끝났으면(CANCELED·EXPIRED) 예전처럼 reservation_seat 전부
	 */
	public void compensateAfterRelease(long reservationId, List<Long> eventSeatIds) {
		record Row(long runId, String ciHash, int seatCount, LocalDateTime createdAt, Long saleEventId, boolean group,
				String status) {
		}
		List<Row> rows = jdbc.query("""
				SELECT r.run_id, r.ci_hash, r.seat_count, r.created_at, r.source, r.status,
				       (SELECT tr.sale_event_id FROM train_run tr WHERE tr.run_id = r.run_id) AS sale_event_id
				  FROM reservation r WHERE r.reservation_id = ?""", (rs, i) -> {
			long se = rs.getLong("sale_event_id");
			Long saleEventId = rs.wasNull() ? null : se;
			return new Row(rs.getLong("run_id"), rs.getString("ci_hash"), rs.getInt("seat_count"),
					rs.getObject("created_at", LocalDateTime.class), saleEventId,
					"GROUP".equals(rs.getString("source")), rs.getString("status"));
		}, reservationId);
		if (rows.isEmpty()) {
			return;
		}
		Row row = rows.get(0);
		if (row.group() && ("HOLD".equals(row.status()) || "PAYMENT_PENDING".equals(row.status())
				|| "CONFIRMED".equals(row.status()))) {
			// 단체 일부 취소: 예약은 살아 있다. 이벤트 좌석 중 이 예약이 더 이상 쥐지 않은 것만 (값은 DB로 다시 확인)
			if (eventSeatIds == null || eventSeatIds.isEmpty()) {
				return;
			}
			java.util.Set<Long> stillMine = new java.util.HashSet<>(jdbc.queryForList(
					"SELECT seat_id FROM seat_inventory WHERE reservation_id = ?", Long.class, reservationId));
			List<Long> freed = eventSeatIds.stream().distinct().filter(id -> !stillMine.contains(id)).sorted().toList();
			reofferOnly(reservationId, row.runId(), freed, "GUARANTEE");
			return;
		}
		List<Long> seatIds = jdbc.queryForList(
				"SELECT seat_id FROM reservation_seat WHERE reservation_id = ? ORDER BY seat_id",
				Long.class, reservationId);
		if (row.group() && eventSeatIds != null && !eventSeatIds.isEmpty()) {
			// 단체가 일부 취소 뒤 전체 취소된 경우: 앞서 일부 취소한 좌석은 reservation_seat에서 빠졌으므로 이벤트 좌석도 함께.
			// 예약이 끝났으니 이 예약 값(R·SOLD:R)인 키는 모두 풀어도 된다 (reoffer.lua가 남의 키는 건드리지 않음)
			java.util.TreeSet<Long> all = new java.util.TreeSet<>(seatIds);
			all.addAll(eventSeatIds);
			seatIds = List.copyOf(all);
		}
		// 감소는 "지금"이 아니라 그 예약을 만든 날짜다 (자정 넘김 버그 방지, §10.2 · T37)
		compensate(reservationId, row.runId(), row.ciHash(), row.seatCount(),
				SeatHoldTx.yyyymmdd(row.createdAt()), row.saleEventId(), seatIds, "GUARANTEE", row.group());
	}

	/**
	 * 커밋 후 Redis 보상 (§14.3 빠른 경로): 내 값(R 또는 SOLD:R)인 좌석 키를 REOFFER:R로, 한도는 예약당 한 번만 감소.
	 * 실패해도 예외를 던지지 않는다: DB는 이미 커밋됐고 seat-release 소비자(보장 경로)가 같은 두 스크립트를 다시 돌린다.
	 *
	 * @param group 단체 예약이면 한도 감소를 건너뛴다 (§18.5). 좌석 키는 일반 예약과 똑같이 REOFFER로
	 */
	private void compensate(long reservationId, long runId, String ciHash, int seatCount, long purchaseDay,
			Long saleEventId, List<Long> seatIds, String reasonTag, boolean group) {
		meters.counter("jejari.seat.released", "reason", reasonTag).increment();
		try {
			List<String> seatKeys = seatIds.stream().map(id -> SeatKeys.hold(runId, id, HoldPlan.SEGMENT_NO)).toList();
			if (!seatKeys.isEmpty()) {
				// 마감 뒤 유예(reservation.hold_release_grace_sec) 안이면 키가 아직 R이라 REOFFER로 바뀐다. 유예가 지나 사라졌으면(스캐너 지연·유예 0) 아무 일 없음
				redis.execute(scripts.reoffer, seatKeys, Long.toString(reservationId),
						Long.toString(policy.getLong(AppPolicy.REOFFER_HOLD_SEC) * 1000));
			}
			if (group) {
				seatMap.evict(runId);
				return;
			}
			RunInfo run = runs.find(runId).orElse(null);
			List<String> keys = new ArrayList<>();
			keys.add(SeatKeys.limitDec(reservationId));
			keys.add(SeatKeys.limitRun(runId, ciHash));
			keys.add(SeatKeys.limitDay(purchaseDay, ciHash));
			if (saleEventId != null) {
				keys.add(SeatKeys.limitEvent(saleEventId, ciHash));
			}
			redis.execute(scripts.limitDecr, keys, Integer.toString(seatCount), Long.toString(markExpiry(run)));
			seatMap.evict(runId);
		} catch (RuntimeException e) {
			log.warn("예약 {} 해제 후 Redis 보상 실패 (seat-release가 다시 함)", reservationId, e);
		}
	}

	/**
	 * §9.1-9: 대기자 제안이 끝난 뒤, 아직 {@code REOFFER:R}인 좌석 키를 지워 일반 판매로 돌린다 (T43·T30 뒷부분).
	 * compare-and-delete라 대기자에게 넘어간 좌석(값이 새 예약 R')이나 그 사이 다른 값이 된 키는 건드리지 않는다.
	 * 같은 이벤트가 다시 와도 결과가 같다. 이걸 안 하면 대기자가 없는 좌석도 {@code waitlist.reoffer_hold_sec}(기본 60초)
	 * 동안 아무도 못 산다.
	 *
	 * @return 일반 판매로 돌린 좌석 수
	 */
	public long releaseUnofferedReoffer(long reservationId, long runId, List<Long> seatIds) {
		if (seatIds.isEmpty()) {
			return 0;
		}
		List<String> keys = seatIds.stream().sorted().map(id -> SeatKeys.hold(runId, id, HoldPlan.SEGMENT_NO)).toList();
		Long n = redis.execute(scripts.release, keys, SeatKeys.reoffer(reservationId));
		if (n != null && n > 0) {
			seatMap.evict(runId);
		}
		return n == null ? 0 : n;
	}

	static void requireTx(String method) {
		if (!TransactionSynchronizationManager.isActualTransactionActive()) {
			throw new IllegalStateException(method + "는 트랜잭션 안에서 불러야 합니다");
		}
	}

	/** limit:dec 표시 키 만료: 운행 출발·행사 종료 중 늦은 쪽 (§14.1). 운행을 못 읽으면 넉넉히 하루 뒤 */
	private long markExpiry(RunInfo run) {
		java.time.ZoneId zone = java.time.ZoneId.of("Asia/Seoul");
		LocalDateTime t = LocalDateTime.now(zone).plusDays(1);
		if (run != null) {
			LocalDateTime dep = run.departureAt() != null ? run.departureAt() : run.runDate().plusDays(1).atStartOfDay();
			t = dep.isAfter(t) ? dep : t;
			if (run.eventEndDate() != null && run.eventEndDate().plusDays(1).atStartOfDay().isAfter(t)) {
				t = run.eventEndDate().plusDays(1).atStartOfDay();
			}
		}
		return t.atZone(zone).toInstant().toEpochMilli();
	}
}
