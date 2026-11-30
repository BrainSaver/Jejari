package com.jejari.group;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import com.jejari.common.config.AppPolicy;
import com.jejari.common.error.BusinessException;
import com.jejari.common.error.CommonErrorCode;
import com.jejari.member.MemberAuthEnabled;
import com.jejari.reservation.ReservationCancelService;
import com.jejari.reservation.ReservationCancelService.CancelResponse;
import com.jejari.reservation.ReservationCancelService.GroupSeatsCancel;
import com.jejari.reservation.ReservationCancelService.Quote;

/**
 * 단체 취소 (concurrency.md §18.6a). <b>대표자(신청자)만</b> 한다.
 *
 * <ul>
 * <li><b>일부 취소</b>: 고른 탑승자(대표자 제외)의 좌석만 뺀다. 결제 전(HOLD)이면 돈이 오가지 않고, 결제 뒤(CONFIRMED)면
 *     그 사람들 몫만 단체 위약금(group_fee_policy)을 빼고 환불한다.</li>
 * <li><b>기준 인원 밑이면 일괄 취소</b>: 취소한 뒤 남는 인원이 {@code group.min_size}(기본 11명)보다 적으면 단체가 아니므로
 *     <b>단체 전체를 취소</b>한다. 사용자가 모르고 누르지 않게, 확인({@code confirmCancelAll = true}) 없이 오면
 *     {@link GroupErrorCode#GROUP_CANCEL_ALL_CONFIRM_REQUIRED}로 거절하고 화면이 경고를 띄운다. 미리보기도 같은 판단을 쓴다.</li>
 * <li><b>우선권 없음</b>: 풀린 좌석은 개인 취소와 똑같이 일반 취소표 대기자에게 먼저 간다 (§9, BLOCKED 복귀 없음).
 *     취소된 단체 인원이 다시 표를 구하려면 일반 취소표 대기에 새로 신청하고, 순서는 신청 시각 기준이라 맨 뒤다.</li>
 * </ul>
 *
 * 동시에 두 번 눌러도(같은 사람 두 명 취소 등) 한 번만 된다: group_booking을 먼저 잠그고(§18.7) 그 안에서 남은 인원을 센다.
 */
@Service
@MemberAuthEnabled
public class GroupCancelService {

	private static final Logger log = LoggerFactory.getLogger(GroupCancelService.class);

	/**
	 * 미리보기 (확정 전 경고용).
	 *
	 * @param cancelAll       이 요청이 단체 전체 취소가 되는가
	 * @param cancelAllReason ALL_SELECTED(전체를 골랐음) / BELOW_MIN(남는 인원이 기준 밑) / null
	 * @param fee             이번 취소의 위약금 (결제 전이면 0)
	 * @param refund          이번 취소의 환불 예정액
	 */
	public record Preview(long groupId, String reservationStatus, int activeCount, int cancelCount, int remainingCount,
			int minSize, boolean cancelAll, String cancelAllReason, long fee, long refund) {
	}

	/** @param refundStatus 환불 상태 (DONE / FAILED / REQUESTED), 결제 전 취소면 null */
	public record Result(long groupId, boolean canceledAll, int canceledCount, int remainingCount, long fee,
			long refund, String refundStatus) {
	}

	/** 판단 결과 (순수 계산, 단위 테스트 대상) */
	record Plan(boolean cancelAll, String reason, int cancelCount, int remainingCount) {
	}

	private record Pax(int no, boolean rep, Long seatId) {
	}

	private record Locked(long reservationId, String reservationStatus, List<Pax> active) {
	}

	private final JdbcTemplate jdbc;
	private final TransactionTemplate tx;
	private final ReservationCancelService cancels;
	private final AppPolicy policy;

	public GroupCancelService(JdbcTemplate jdbc, TransactionTemplate tx, ReservationCancelService cancels,
			AppPolicy policy) {
		this.jdbc = jdbc;
		this.tx = tx;
		this.cancels = cancels;
		this.policy = policy;
	}

	/**
	 * 남은 인원으로 일부/전체를 정한다.
	 *
	 * @param selected 고른 순번 (비었으면 전체)
	 */
	static Plan plan(List<Integer> activeNos, int repNo, Set<Integer> selected, int minSize) {
		int active = activeNos.size();
		if (selected.isEmpty() || selected.size() >= active) {
			if (!selected.isEmpty() && !activeNos.containsAll(selected)) {
				throw new BusinessException(CommonErrorCode.INVALID_REQUEST, "명단에 없거나 이미 취소한 순번이 있습니다.");
			}
			return new Plan(true, "ALL_SELECTED", active, 0);
		}
		if (!activeNos.containsAll(selected)) {
			throw new BusinessException(CommonErrorCode.INVALID_REQUEST, "명단에 없거나 이미 취소한 순번이 있습니다.");
		}
		if (selected.contains(repNo)) {
			throw new BusinessException(GroupErrorCode.GROUP_REP_CANNOT_LEAVE);
		}
		int remaining = active - selected.size();
		if (remaining < minSize) {
			return new Plan(true, "BELOW_MIN", active, 0);
		}
		return new Plan(false, null, selected.size(), remaining);
	}

	public Preview preview(long memberId, long groupId, List<Integer> passengerNos) {
		Set<Integer> selected = clean(passengerNos);
		Locked g = load(memberId, groupId, false);
		int min = minSize();
		Plan p = plan(nos(g), repNo(g), selected, min);
		Quote q;
		if (p.cancelAll()) {
			q = "HOLD".equals(g.reservationStatus()) ? null : cancels.quoteWholeGroup(memberId, g.reservationId());
		} else {
			q = cancels.quoteGroupSeats(memberId, g.reservationId(), seatIds(g, selected));
		}
		return new Preview(groupId, g.reservationStatus(), g.active().size(), p.cancelCount(), p.remainingCount(), min,
				p.cancelAll(), p.reason(), q == null ? 0 : q.fee(), q == null ? 0 : q.refund());
	}

	/**
	 * @param passengerNos     취소할 탑승자 순번 (비었거나 null이면 단체 전체)
	 * @param confirmCancelAll 단체 전체가 취소되는 요청이면 true여야 한다 (경고를 본 뒤)
	 */
	public Result cancel(long memberId, long groupId, List<Integer> passengerNos, boolean confirmCancelAll) {
		Set<Integer> selected = clean(passengerNos);
		int min = minSize();
		record Step(Plan plan, long reservationId, GroupSeatsCancel partial) {
		}
		Step step = tx.execute(st -> {
			Locked g = load(memberId, groupId, true); // group_booking 먼저 (§18.7)
			Plan p = plan(nos(g), repNo(g), selected, min);
			if (p.cancelAll()) {
				if (!confirmCancelAll) {
					throw new BusinessException(GroupErrorCode.GROUP_CANCEL_ALL_CONFIRM_REQUIRED);
				}
				return new Step(p, g.reservationId(), null); // 전체 취소는 트랜잭션 밖에서 (환불 §0.6)
			}
			GroupSeatsCancel c = cancels.cancelGroupSeatsInCurrentTx(memberId, g.reservationId(), seatIds(g, selected));
			markRefunded(groupId, selected);
			return new Step(p, g.reservationId(), c);
		});

		if (step.partial() != null) {
			String refundStatus = cancels.refundGroupSeats(step.partial());
			log.info("단체 {} 일부 취소 {}명 (남은 {}명)", groupId, step.plan().cancelCount(), step.plan().remainingCount());
			return new Result(groupId, false, step.plan().cancelCount(), step.plan().remainingCount(),
					step.partial().fee(), step.partial().refund(), refundStatus);
		}

		CancelResponse r = cancels.cancelWholeGroup(memberId, step.reservationId());
		String reason = "BELOW_MIN".equals(step.plan().reason()) ? "남은 인원이 " + min + "명 미만이라 단체 전체 일괄 취소"
				: "대표자 단체 전체 취소";
		tx.executeWithoutResult(st -> {
			// 확정 취소는 같은 트랜잭션에서 이미 바꿨고, 결제 전 취소는 여기서 (두 번 해도 같다)
			jdbc.update("""
					UPDATE group_passenger SET status = 'REFUNDED', updated_at = SYSTIMESTAMP
					 WHERE group_id = ? AND status = 'ACTIVE'""", groupId);
			jdbc.update("""
					UPDATE group_booking SET cancel_reason = ?, updated_at = SYSTIMESTAMP
					 WHERE group_id = ? AND cancel_reason IS NULL""", reason, groupId);
		});
		log.info("단체 {} 전체 취소 ({})", groupId, step.plan().reason());
		return new Result(groupId, true, step.plan().cancelCount(), 0, r.cancelFee(), r.refundAmount(),
				r.refundStatus());
	}

	// ---------------------------------------------------------------- 내부

	private Locked load(long memberId, long groupId, boolean lock) {
		record G(long rep, String status, Long reservationId, String resvStatus) {
		}
		List<G> rows = jdbc.query("""
				SELECT b.rep_member_id, b.status, b.reservation_id,
				       (SELECT r.status FROM reservation r WHERE r.reservation_id = b.reservation_id)
				  FROM group_booking b WHERE b.group_id = ?""" + (lock ? " FOR UPDATE OF b.status" : ""),
				(rs, i) -> {
					long rid = rs.getLong(3);
					return new G(rs.getLong(1), rs.getString(2), rs.wasNull() ? null : rid, rs.getString(4));
				}, groupId);
		if (rows.isEmpty() || rows.get(0).rep() != memberId) {
			throw new BusinessException(GroupErrorCode.GROUP_NOT_FOUND); // 대표자만 (남의 단체는 없는 것과 같게)
		}
		G g = rows.get(0);
		if (!"APPROVED".equals(g.status()) || g.reservationId() == null
				|| !("HOLD".equals(g.resvStatus()) || "CONFIRMED".equals(g.resvStatus()))) {
			throw new BusinessException(GroupErrorCode.GROUP_NOT_CANCELABLE);
		}
		List<Pax> active = jdbc.query("""
				SELECT passenger_no, rep_yn, seat_id FROM group_passenger
				 WHERE group_id = ? AND status = 'ACTIVE' ORDER BY passenger_no""", (rs, i) -> {
			long seat = rs.getLong(3);
			return new Pax(rs.getInt(1), "Y".equals(rs.getString(2)), rs.wasNull() ? null : seat);
		}, groupId);
		return new Locked(g.reservationId(), g.resvStatus(), active);
	}

	private static List<Integer> nos(Locked g) {
		return g.active().stream().map(Pax::no).toList();
	}

	private static int repNo(Locked g) {
		return g.active().stream().filter(Pax::rep).map(Pax::no).findFirst().orElse(1);
	}

	private static List<Long> seatIds(Locked g, Set<Integer> selected) {
		Map<Integer, Long> byNo = new TreeMap<>();
		g.active().forEach(p -> byNo.put(p.no(), p.seatId()));
		List<Long> out = new ArrayList<>();
		for (int no : selected) {
			Long seat = byNo.get(no);
			if (seat == null) {
				throw new IllegalStateException("배정 좌석이 없는 단체 탑승자 " + no);
			}
			out.add(seat);
		}
		return out;
	}

	private void markRefunded(long groupId, Set<Integer> nos) {
		for (int no : nos) {
			int n = jdbc.update("""
					UPDATE group_passenger SET status = 'REFUNDED', updated_at = SYSTIMESTAMP
					 WHERE group_id = ? AND passenger_no = ? AND status = 'ACTIVE'""", groupId, no);
			if (n != 1) {
				throw new IllegalStateException("단체 " + groupId + " 탑승자 " + no + "를 취소로 바꾸지 못함");
			}
		}
	}

	private static Set<Integer> clean(List<Integer> passengerNos) {
		Set<Integer> out = new LinkedHashSet<>();
		if (passengerNos != null) {
			for (Integer n : passengerNos) {
				if (n == null || n < 1) {
					throw new BusinessException(CommonErrorCode.INVALID_REQUEST);
				}
				out.add(n);
			}
		}
		return out;
	}

	private int minSize() {
		return (int) policy.getLong(AppPolicy.GROUP_MIN_SIZE);
	}
}
