package com.jejari.risk.live;

import java.math.BigDecimal;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import com.jejari.common.error.BusinessException;
import com.jejari.common.error.CommonErrorCode;
import com.jejari.risk.Reason;
import com.jejari.risk.RiskPolicy;
import com.jejari.risk.RiskResult;
import com.jejari.risk.RiskRule;
import com.jejari.risk.RiskSignals;
import com.jejari.risk.Tier;
import com.jejari.risk.batch.RiskScoreNow;
import com.jejari.risk.batch.RiskScoreNow.Preview;

/**
 * 시연용 실시간 규칙 점수 (12-02 팀 확정: 화면 매크로 옆에 케이스를 여는 규칙 8개가 오르는 모습을 세로로).
 *
 * <p>점수는 1분 배치가 매기고 저장한다. 이 서비스는 같은 증거·같은 엔진으로 <b>저장하지 않고</b> 지금 값만 계산해,
 * 규칙마다 "관측값 / 문턱 / 지금 점수"를 돌려준다. 케이스를 열거나 점수를 쓰지 않으므로 방어 동작은 바뀌지 않는다.
 *
 * <ul>
 * <li><b>시험 계정만</b>: 화면 매크로 계정({@code macro…}·{@code screen…}{@code @loadtest.example.com})이 아니면 403.
 *     실제 회원에게 규칙 문턱과 자기 관측값을 알려 주면 매크로가 문턱 바로 아래로 맞출 수 있다</li>
 * <li><b>회원당 1.5초에 한 번</b>: 화면이 2초마다 묻는다. 그 사이 다시 오면 앞 결과를 그대로 (Mongo·Oracle 조회를 묶어 둠)</li>
 * </ul>
 */
@Service
public class RiskLiveService {

	static final Pattern MACRO_ACCOUNT = Pattern.compile("^(macro|screen)[a-z0-9]{1,16}@loadtest\\.example\\.com$");
	static final long MIN_GAP_MS = 1_500;

	/** 화면에 세로로 보여 줄 순서 = 케이스를 여는 규칙 8개 (팀 정리 순서) */
	static final List<RiskRule> RULES = List.of(RiskRule.FAST_CLICK, RiskRule.SAME_SEAT_RETRY, RiskRule.CANCEL_AFTER_PAY,
			RiskRule.MULTI_ACCOUNT_SYNC, RiskRule.REGULAR_INTERVAL, RiskRule.LINEAR_MOUSE, RiskRule.HEADLESS_HOLD,
			RiskRule.INHUMAN_STEP);

	/**
	 * @param observed  지금 관측값 (REGULAR_INTERVAL은 모은 간격 수)
	 * @param threshold 1단계 문턱 (REGULAR_INTERVAL은 필요한 최소 간격 수)
	 * @param high      2단계 문턱 (없으면 null)
	 * @param points    지금 이 규칙이 주는 점수 (0이면 아직 안 걸림)
	 * @param maxPoints 이 규칙의 최대 점수
	 * @param subject   가장 많이 걸린 대상 (CI·DEVICE·PAYMENT, 없으면 null)
	 * @param cv        REGULAR_INTERVAL만: 간격의 변동계수 (작을수록 일정), 그 밖은 null
	 * @param maxCv     REGULAR_INTERVAL만: 이 이하면 기계로 봄
	 */
	public record Rule(String rule, double observed, double threshold, Double high, int points, int maxPoints,
			String subject, Double cv, Double maxCv) {
	}

	/**
	 * 점수만 올리는 신호 하나 (케이스를 직접 열지 않음: 연결 계정·조회 없이 대기열·카드 대입·가입 7일 미만 등)
	 *
	 * @param subject 이 점수가 붙은 대상 (점수가 가장 큰 대상의 근거)
	 */
	public record Extra(String rule, double observed, int points, String subject) {
	}

	/**
	 * @param score         지금 최종 점수 (대상 중 최댓값, 0~100)
	 * @param caseThreshold 이 점수 이상이면 케이스 (규칙이 하나라도 걸려도 케이스)
	 * @param caseLikely    지금 계산대로면 케이스가 열리는가 (점수 문턱 또는 케이스 규칙)
	 * @param trigger       케이스를 연다면 왜: RISK_THRESHOLD(점수 문턱) · RULE(케이스 규칙), 아니면 null
	 * @param extras        점수가 가장 큰 대상의 "점수만 올리는 신호" (점수 큰 순)
	 */
	public record Live(BigDecimal score, int caseThreshold, boolean caseLikely, String trigger, List<Rule> rules,
			List<Extra> extras, Instant at) {
	}

	private final ObjectProvider<RiskScoreNow> now;
	private final JdbcTemplate jdbc;
	private final Clock clock;
	private final Map<Long, Live> last = new ConcurrentHashMap<>();

	public RiskLiveService(ObjectProvider<RiskScoreNow> now, JdbcTemplate jdbc, Clock clock) {
		this.now = now;
		this.jdbc = jdbc;
		this.clock = clock;
	}

	public Live live(long memberId) {
		if (!MACRO_ACCOUNT.matcher(emailOf(memberId)).matches()) {
			throw new BusinessException(CommonErrorCode.ACCESS_DENIED, "실시간 규칙 점수는 화면 매크로 시험 계정만 볼 수 있어요.");
		}
		Instant t = clock.instant();
		Live prev = last.get(memberId);
		if (prev != null && t.toEpochMilli() - prev.at().toEpochMilli() < MIN_GAP_MS) {
			return prev;
		}
		RiskScoreNow n = now.getIfAvailable();
		RiskPolicy policy = n == null ? null : n.policy();
		if (policy == null) {
			throw new BusinessException(CommonErrorCode.SERVICE_UNAVAILABLE);
		}
		Live live = build(policy, n.preview(memberId), t);
		if (last.size() > 1_000) {
			last.clear(); // 시험 계정만이라 많지 않지만 계속 늘지 않게
		}
		last.put(memberId, live);
		return live;
	}

	private String emailOf(long memberId) {
		try {
			String e = jdbc.queryForObject("SELECT email FROM member WHERE member_id = ? AND withdrawn_at IS NULL",
					String.class, memberId);
			return e == null ? "" : e;
		} catch (EmptyResultDataAccessException e) {
			return "";
		}
	}

	static Live build(RiskPolicy p, List<Preview> previews, Instant at) {
		BigDecimal score = BigDecimal.ZERO;
		boolean openCase = false;
		String trigger = null;
		Preview top = null;
		for (Preview pv : previews) {
			if (top == null || pv.result().finalScore().compareTo(top.result().finalScore()) > 0) {
				top = pv;
			}
			score = score.max(pv.result().finalScore());
			openCase |= pv.result().openCase();
			// 점수 문턱이 규칙보다 강한 이유 (어느 대상이든 80 넘으면 점수로 막힘)
			if ("RISK_THRESHOLD".equals(pv.result().triggerType()) || trigger == null) {
				trigger = pv.result().triggerType() != null ? pv.result().triggerType() : trigger;
			}
		}
		List<Extra> extras = new ArrayList<>();
		if (top != null) {
			for (Reason r : top.result().reasons()) {
				if (!r.rule().marker()) {
					extras.add(new Extra(r.rule().name(), r.observed(), r.points(), top.type().name()));
				}
			}
		}
		List<Rule> rules = new ArrayList<>();
		for (RiskRule rule : RULES) {
			Rule best = null;
			for (Preview pv : previews) {
				Rule r = rule(p, rule, pv);
				if (best == null || better(r, best)) {
					best = r;
				}
			}
			rules.add(best != null ? best : rule(p, rule, null));
		}
		return new Live(score, p.caseThreshold(), openCase, openCase ? trigger : null, List.copyOf(rules), List.copyOf(extras), at);
	}

	private static boolean better(Rule a, Rule b) {
		if (a.points() != b.points()) {
			return a.points() > b.points();
		}
		return ratio(a) > ratio(b);
	}

	private static double ratio(Rule r) {
		return r.threshold() <= 0 ? 0 : r.observed() / r.threshold();
	}

	/** 대상 하나(pv, 없으면 빈 값)에서 규칙 하나의 관측값·문턱·점수 */
	static Rule rule(RiskPolicy p, RiskRule rule, Preview pv) {
		RiskResult res = pv == null ? null : pv.result();
		RiskSignals s = res == null ? null : res.signals();
		int points = 0;
		if (res != null) {
			for (Reason r : res.reasons()) {
				if (r.rule() == rule) {
					points = r.points();
				}
			}
		}
		String subject = pv == null ? null : pv.type().name();
		if (rule == RiskRule.REGULAR_INTERVAL) {
			double samples = s == null ? 0 : s.intervalCount();
			Double cv = s == null || s.intervalCount() < 2 ? null : s.intervalCv();
			return new Rule(rule.name(), samples, p.regularMinSamples(), null, points, p.regularPoints(), subject, cv,
					p.regularMaxCv());
		}
		Tier t = switch (rule) {
			case FAST_CLICK -> p.fastClick();
			case SAME_SEAT_RETRY -> p.sameSeatRetry();
			case CANCEL_AFTER_PAY -> p.cancelAfterPay();
			case MULTI_ACCOUNT_SYNC -> p.multiAccountSync();
			case LINEAR_MOUSE -> p.linearMouse();
			case HEADLESS_HOLD -> p.headlessHold();
			case INHUMAN_STEP -> p.inhumanStep();
			default -> throw new IllegalArgumentException(rule.name());
		};
		double observed = s == null ? 0 : switch (rule) {
			case FAST_CLICK -> s.fastIntervalCount();
			case SAME_SEAT_RETRY -> Math.max(s.maxSameSeatFailures(), s.seatRetryFailures());
			case CANCEL_AFTER_PAY -> s.fastCancelCount();
			case MULTI_ACCOUNT_SYNC -> s.maxSyncAccounts();
			case LINEAR_MOUSE -> s.mechanicalMouseMoves();
			case HEADLESS_HOLD -> s.headlessHoldSessions();
			case INHUMAN_STEP -> s.inhumanSteps();
			default -> 0;
		};
		Double high = t.highThreshold() > t.threshold() ? t.highThreshold() : null;
		return new Rule(rule.name(), observed, t.threshold(), high, points, Math.max(t.points(), t.highPoints()), subject,
				null, null);
	}
}
