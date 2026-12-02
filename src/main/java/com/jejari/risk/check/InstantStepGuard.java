package com.jejari.risk.check;

import java.time.Clock;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.List;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.jejari.common.config.AppPolicy;
import com.jejari.risk.RiskPolicy;
import com.jejari.risk.batch.RiskPolicySource;

import io.micrometer.core.instrument.MeterRegistry;

/**
 * 사람 손으로 불가능한 단계 속도를 <b>그 자리에서</b> 막는다 (concurrency.md §2.1-0b·§7.5-9, 12-01).
 *
 * <p>위험 점수의 INHUMAN_STEP 규칙과 같은 기준(app_policy {@code risk.rule.inhuman_step_ms} 1초, {@code risk.rule.inhuman_step.t1} 2번)을
 * 쓰지만, 점수는 1분 배치가 나중에 매기므로 새 계정·새 기기로 도는 매크로는 배치가 돌기 전에 다 사고 끝났다. 그래서 서버가 이미 아는
 * 시각만으로 요청을 받는 순간 판정한다.
 *
 * <pre>
 * 좌석표 → 선점: 좌석표를 보여 준 시각(risk:seatview:{memberId}:{runId})부터 선점 요청까지
 * 선점 → 결제:   예약의 held_at부터 결제 시작(처음 요청)까지
 * 둘 중 어느 것이든 1초 미만이면 명의(CI)별로 센다(risk:fast:{ciHash}, 1시간). 2번째부터 막는다.
 * </pre>
 *
 * <ul>
 * <li><b>한 번은 봐준다</b>: 더블클릭·이미 고른 좌석을 바로 누른 사람. 2차 대회 진짜 사람 62단계 중 가장 빠른 것이 2.74초였다</li>
 * <li><b>모르면 통과</b>: 좌석표 기록이 없거나(30분 지남·API만 부른 봇 — 그건 HEADLESS_HOLD가 잡음) Redis·DB를 못 읽으면 막지 않는다</li>
 * <li><b>명의로 센다</b>: 계정을 바꿔도 같은 사람이면 이어서 센다. 새 명의로 시작하는 매크로도 한 실행 안에서 두 번이면 막힌다</li>
 * <li><b>끄기</b>: {@code jejari.risk.instant-step=false}</li>
 * </ul>
 * 지표: {@code jejari_instant_step_total{stage=hold|pay, result=fast|blocked}}
 */
@Component
public class InstantStepGuard {

	private static final Logger log = LoggerFactory.getLogger(InstantStepGuard.class);
	static final Duration VIEW_TTL = Duration.ofMinutes(30);

	private final StringRedisTemplate redis;
	private final JdbcTemplate jdbc;
	private final RiskPolicySource rules;
	private final AppPolicy policy;
	private final MeterRegistry meters;
	private final Clock clock;
	private final boolean enabled;
	/** 규칙 기준값 30초 캐시. RiskPolicySource는 읽을 때마다 DB를 부르는데(1분 배치용), 이건 선점·결제마다 불린다 */
	private volatile RiskPolicy cached;
	private volatile long cachedAtNanos;
	static final long POLICY_CACHE_NANOS = 30_000_000_000L;

	public InstantStepGuard(StringRedisTemplate redis, JdbcTemplate jdbc, RiskPolicySource rules, AppPolicy policy,
			MeterRegistry meters, Clock clock, @Value("${jejari.risk.instant-step:true}") boolean enabled) {
		this.redis = redis;
		this.jdbc = jdbc;
		this.rules = rules;
		this.policy = policy;
		this.meters = meters;
		this.clock = clock;
		this.enabled = enabled;
	}

	static String viewKey(long memberId, long runId) {
		return "risk:seatview:" + memberId + ":" + runId;
	}

	static String fastKey(String ciHash) {
		return "risk:fast:" + ciHash;
	}

	/** 좌석표를 보여 줬다. 화면이 스스로 다시 부른 조회(X-Search-Auto)도 부른다 — 헤더는 누구나 붙일 수 있어서 (12-02) */
	public void seatMapShown(long memberId, long runId) {
		if (!enabled) {
			return;
		}
		try {
			redis.opsForValue().set(viewKey(memberId, runId), Long.toString(clock.millis()), VIEW_TTL);
		} catch (RuntimeException e) {
			log.debug("좌석표 시각 기록 실패 (판정만 건너뜀): {}", e.toString());
		}
	}

	/** 선점 직전 (Redis·DB에 쓰기 전). true면 막는다 */
	public boolean holdTooFast(long memberId, long runId, String ciHash) {
		if (!enabled || ciHash == null) {
			return false;
		}
		try {
			String shown = redis.opsForValue().get(viewKey(memberId, runId));
			if (shown == null) {
				return false;
			}
			return hit(ciHash, clock.millis() - Long.parseLong(shown), "hold", memberId);
		} catch (RuntimeException e) {
			return false;
		}
	}

	/** 결제 시작 처음 요청 (PG 전). true면 막는다 */
	public boolean payTooFast(long memberId, long reservationId) {
		if (!enabled) {
			return false;
		}
		try {
			record Row(LocalDateTime heldAt, String ciHash) {
			}
			List<Row> rows = jdbc.query("""
					SELECT r.held_at, m.ci_hash FROM reservation r JOIN member m ON m.member_id = r.member_id
					 WHERE r.reservation_id = ? AND r.member_id = ?""",
					(rs, i) -> new Row(rs.getObject(1, LocalDateTime.class), rs.getString(2)), reservationId, memberId);
			if (rows.isEmpty() || rows.get(0).heldAt() == null || rows.get(0).ciHash() == null) {
				return false;
			}
			long elapsed = Duration.between(rows.get(0).heldAt(), LocalDateTime.now(clock)).toMillis();
			return hit(rows.get(0).ciHash(), elapsed, "pay", memberId);
		} catch (RuntimeException e) {
			return false;
		}
	}

	private RiskPolicy rules() {
		RiskPolicy p = cached;
		if (p == null || System.nanoTime() - cachedAtNanos > POLICY_CACHE_NANOS) {
			p = rules.current();
			cached = p;
			cachedAtNanos = System.nanoTime();
		}
		return p;
	}

	private boolean hit(String ciHash, long elapsedMs, String stage, long memberId) {
		RiskPolicy p = rules();
		if (elapsedMs < 0 || elapsedMs >= p.inhumanStepMs()) {
			return false;
		}
		String key = fastKey(ciHash);
		Long n = redis.opsForValue().increment(key);
		if (n != null && n == 1) {
			redis.expire(key, Duration.ofSeconds(policy.getLong(AppPolicy.RISK_INSTANT_STEP_WINDOW_SEC)));
		}
		int need = (int) Math.ceil(p.inhumanStep().threshold());
		boolean block = n != null && n >= need;
		meters.counter("jejari.instant.step", "stage", stage, "result", block ? "blocked" : "fast").increment();
		log.info("사람 손으로 불가능한 단계 속도 stage={} member={} {}ms < {}ms, {}번째 → {}", stage, memberId, elapsedMs,
				p.inhumanStepMs(), n, block ? "막음" : "통과(한 번은 봐줌)");
		return block;
	}
}
