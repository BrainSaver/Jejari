package com.jejari.seat;

import java.time.Clock;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import com.jejari.common.error.BusinessException;
import com.jejari.common.error.CommonErrorCode;
import com.jejari.seat.PurchaseLimits.Limits;
import com.jejari.train.RunInfo;
import com.jejari.train.TrainRunReader;

/**
 * 구매 한도 미리 보기. 좌석을 고르기 전에 "지금 이 열차에서 몇 장까지 살 수 있는지"를 알려 줍니다.
 *
 * <p>선점(SeatHoldService)과 같은 정책 고르기({@link PurchaseLimits})와 같은 카운터({@code purchase_counter}, 최종 판정 원천)를 읽기만 합니다.
 * 판정은 여전히 선점 때 합니다. 이 값은 그 사이 다른 창에서 산 표만큼 늦을 수 있는 <b>안내</b>입니다.
 * 카운터에는 결제 전(HOLD)인 좌석도 들어 있어서, 잡아 두고 결제하지 않은 좌석도 한도를 씁니다 (§10).
 */
@Service
public class PurchaseLimitPreview {

	/**
	 * @param max       그 범위의 한도
	 * @param used      이미 쓴 매수 (결제 대기 포함)
	 * @param remaining 더 살 수 있는 매수 (0 이상)
	 */
	public record ScopeView(String scope, int max, int used, int remaining) {
	}

	/**
	 * @param perReservation 1회 한도. 정책이 없으면 null
	 * @param scopes         카운터로 세는 한도 중 정책이 있는 것만 (PER_RUN, PER_DAY, PER_HOLIDAY)
	 * @param maxNow         지금 한 번에 잡을 수 있는 최대 매수 = 1회 한도와 남은 한도 중 가장 작은 값. 제한이 없으면 null
	 * @param bindingScope   maxNow를 정한 범위 (PER_RESERVATION 등). 제한이 없으면 null
	 */
	public record LimitView(long runId, Integer perReservation, List<ScopeView> scopes, Integer maxNow,
			String bindingScope) {
	}

	private final TrainRunReader runs;
	private final PurchaseLimits limits;
	private final PurchaseCounters counters;
	private final JdbcTemplate jdbc;
	private final Clock clock;

	public PurchaseLimitPreview(TrainRunReader runs, PurchaseLimits limits, PurchaseCounters counters, JdbcTemplate jdbc,
			Clock clock) {
		this.runs = runs;
		this.limits = limits;
		this.counters = counters;
		this.jdbc = jdbc;
		this.clock = clock;
	}

	public LimitView preview(long memberId, long runId) {
		LocalDateTime now = LocalDateTime.now(clock);
		RunInfo run = runs.find(runId).orElseThrow(() -> new BusinessException(CommonErrorCode.NOT_FOUND, "운행을 찾을 수 없습니다."));
		List<String> ci = jdbc.queryForList("SELECT ci_hash FROM member WHERE member_id = ?", String.class, memberId);
		if (ci.isEmpty()) {
			throw new BusinessException(CommonErrorCode.AUTH_REQUIRED);
		}
		String ciHash = ci.get(0);
		Limits lim = limits.read(run, now);

		Integer maxNow = lim.perReservation();
		String binding = maxNow == null ? null : "PER_RESERVATION";
		List<ScopeView> scopes = new ArrayList<>();
		for (LimitScope s : List.of(LimitScope.PER_RUN, LimitScope.PER_DAY, LimitScope.PER_HOLIDAY)) {
			if (!lim.limited(s)) {
				continue;
			}
			// 선점이 쓰는 카운터 행과 같은 참조 ID (SeatHoldService.limitKeys)
			long ref = switch (s) {
				case PER_RUN -> run.runId();
				case PER_DAY -> SeatHoldTx.yyyymmdd(now);
				case PER_HOLIDAY -> run.saleEventId();
			};
			int max = lim.max(s);
			int used = ciHash == null ? 0 : counters.current(s, ref, ciHash);
			int remaining = Math.max(0, max - used);
			scopes.add(new ScopeView(s.name(), max, used, remaining));
			if (maxNow == null || remaining < maxNow) {
				maxNow = remaining;
				binding = s.name();
			}
		}
		return new LimitView(runId, lim.perReservation(), scopes, maxNow, binding);
	}
}
