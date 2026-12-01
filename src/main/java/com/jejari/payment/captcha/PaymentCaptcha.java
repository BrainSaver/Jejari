package com.jejari.payment.captcha;

import java.time.Clock;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.jejari.common.policy.PolicyBounds;
import com.jejari.payment.PaymentRiskGuard.Verdict;
import com.jejari.risk.check.RiskCheckStore;

import io.micrometer.core.instrument.MeterRegistry;

/**
 * 결제 전 캡챠 (11-30, concurrency.md §7.5-8). 본인 재확인(케이스·점수 ≥ 80)까지는 아니지만 조금 수상한 회원에게
 * 결제 직전 Cloudflare Turnstile을 한 번 받는다. 좌석은 먼저 잡게 두고(사람이 확인하는 사이 좌석을 놓치지 않게),
 * 연속으로 실패하면 좌석을 바로 돌려준다(봇이 결제 기한 내내 좌석을 쥐지 않게).
 *
 * <h2>누구에게</h2>
 * 아래 중 하나면 캡챠. 2026-11-30 봇 대결(c11301)에서 botc 35점·botrotate 새 계정이 여기에 걸린다.
 * <ul>
 *   <li>위험 점수 ≥ {@code jejari.captcha.score-threshold} (기본 30). 점수를 모르면 이 조건은 안 봄</li>
 *   <li>가입한 지 {@code jejari.captcha.new-account-days}일 이내 (기본 7). 명의를 돌려쓰는 조직은 늘 새 계정이고,
 *       가입일은 바로 알 수 있어 1분 위험 점수 배치를 기다리지 않는다</li>
 * </ul>
 * 빼는 사람: 본인 재확인을 통과한 지 15분 안({@code risk:pass}) — 이미 더 강한 확인을 했다.
 *
 * <h2>켜고 끄기</h2>
 * 관리자 운영 설정(A-07)의 {@code app_policy} {@code payment.captcha_enabled} = Y/N (12-01). 앱을 다시 켜지 않아도 1초 안에 반영된다.
 * 그 행이 없으면 {@code jejari.captcha.enabled}(.env {@code JEJARI_CAPTCHA_ENABLED}). 어느 쪽이든 사이트 키·비밀 키가 .env에 있어야 실제로 켜진다.
 *
 * <h2>안 막는 경우</h2>
 * 꺼짐(기본) · 비밀 키 없음 · Cloudflare가 응답 없음 · 가입일을 못 읽음. 캡챠 때문에 예매가 멈추지 않게 한다.
 *
 * <h2>Redis</h2>
 * <ul>
 *   <li>{@code captcha:fail:{memberId}:{reservationId}} 실패 횟수 (INCR, TTL 1시간). {@code max-fails}(기본 3)번째 실패면 좌석을 돌려준다.</li>
 *   <li>{@code captcha:pending} (ZSET, 멤버 {@code memberId:reservationId}, 점수 = 풀어야 하는 시각 epoch ms).
 *       처음 캡챠를 요구할 때 {@code ZADD NX}로 넣고, 통과·좌석 반환 때 뺀다. {@code solve-timeout-sec}(기본 120초) 안에 못 풀면
 *       {@link CaptchaTimeoutSweeper}가 좌석을 돌려준다. 12-01 로컬 시험에서 botc가 캡챠 상자를 그냥 둔 채 좌석 4석씩을
 *       결제 기한 10분 내내 쥐고 있어서 넣었다 (틀린 토큰을 보내지 않으니 실패 횟수로는 못 잡음).</li>
 * </ul>
 * 지표 {@code jejari_payment_captcha_total{result=off|not_needed|required|passed|failed|released|unavailable|timeout}}
 */
@Component
public class PaymentCaptcha implements PolicyBounds {

	private static final Logger log = LoggerFactory.getLogger(PaymentCaptcha.class);
	static final Duration FAIL_TTL = Duration.ofHours(1);
	static final String PENDING_KEY = "captcha:pending";
	/** 관리자 화면에서 켜고 끄는 값 Y/N. 행이 없으면 jejari.captcha.enabled */
	public static final String POLICY_KEY = "payment.captcha_enabled";
	private static final long POLICY_CACHE_NANOS = 1_000_000_000L;

	public enum Outcome {
		/** 캡챠가 필요 없거나 통과 → 결제를 이어 간다 */
		PROCEED,
		/** 캡챠가 필요한데 토큰이 없음 → 403 PAYMENT_CAPTCHA_REQUIRED (좌석 그대로) */
		REQUIRED,
		/** 토큰이 틀림, 아직 기회 남음 → 403 PAYMENT_CAPTCHA_FAILED (좌석 그대로) */
		FAILED,
		/** max-fails번째 실패 → 좌석을 돌려주고 403 PAYMENT_CAPTCHA_RELEASED */
		RELEASE
	}

	/** 화면이 위젯을 그릴 때 쓰는 공개 설정 (사이트 키는 공개값) */
	public record Config(boolean enabled, String siteKey) {
	}

	private final CaptchaVerifier verifier;
	private final StringRedisTemplate redis;
	private final JdbcTemplate jdbc;
	private final ObjectProvider<RiskCheckStore> checks;
	private final MeterRegistry meters;
	private final Clock clock;
	private final boolean keys;
	private final boolean enabledByConfig;
	private final String siteKey;
	private volatile boolean cachedOn;
	private volatile long cachedUntil = System.nanoTime();
	private volatile boolean loaded;
	private final int scoreThreshold;
	private final int newAccountDays;
	private final int maxFails;
	private final Duration solveTimeout;

	public PaymentCaptcha(CaptchaVerifier verifier, StringRedisTemplate redis, JdbcTemplate jdbc,
			ObjectProvider<RiskCheckStore> checks, MeterRegistry meters, Clock clock,
			@Value("${jejari.captcha.enabled:false}") boolean enabled,
			@Value("${jejari.captcha.site-key:}") String siteKey,
			@Value("${jejari.captcha.secret-key:}") String secretKey,
			@Value("${jejari.captcha.score-threshold:30}") int scoreThreshold,
			@Value("${jejari.captcha.new-account-days:7}") int newAccountDays,
			@Value("${jejari.captcha.max-fails:3}") int maxFails,
			@Value("${jejari.captcha.solve-timeout-sec:120}") int solveTimeoutSec) {
		this.verifier = verifier;
		this.redis = redis;
		this.jdbc = jdbc;
		this.checks = checks;
		this.meters = meters;
		this.clock = clock;
		this.keys = siteKey != null && !siteKey.isBlank() && secretKey != null && !secretKey.isBlank();
		if (enabled && !keys) {
			log.warn("결제 전 캡챠를 켰지만 사이트 키·비밀 키가 없어 끕니다 (JEJARI_TURNSTILE_SITE_KEY·_SECRET_KEY)");
		}
		this.enabledByConfig = enabled;
		this.siteKey = keys ? siteKey : "";
		this.scoreThreshold = scoreThreshold;
		this.newAccountDays = newAccountDays;
		this.maxFails = Math.max(1, maxFails);
		this.solveTimeout = Duration.ofSeconds(Math.max(10, solveTimeoutSec));
	}

	/** 지금 켜져 있나: 키가 있고, 관리자 설정(없으면 .env)이 Y */
	public boolean enabled() {
		return keys && switchedOn();
	}

	/** 키가 있어 관리자 화면에서 켤 수 있는가 */
	public boolean configured() {
		return keys;
	}

	private boolean switchedOn() {
		long now = System.nanoTime();
		if (now - cachedUntil < 0) {
			return cachedOn;
		}
		boolean on = enabledByConfig;
		try {
			List<String> v = jdbc.queryForList("SELECT policy_value FROM app_policy WHERE policy_key = ?", String.class,
					POLICY_KEY);
			if (!v.isEmpty() && v.get(0) != null) {
				on = "Y".equalsIgnoreCase(v.get(0).strip());
			}
		} catch (RuntimeException e) {
			on = loaded ? cachedOn : enabledByConfig; // DB를 못 읽으면 마지막 값 (처음이면 .env)
			log.warn("캡챠 켜짐 설정({}) 읽기 실패 → {}: {}", POLICY_KEY, on ? "켬" : "끔", e.toString());
		}
		cachedOn = on;
		loaded = true;
		cachedUntil = now + POLICY_CACHE_NANOS;
		return on;
	}

	@Override
	public Map<String, Range> bounds() {
		return Map.of();
	}

	@Override
	public Map<String, Set<String>> allowedValues() {
		return Map.of(POLICY_KEY, Set.of("Y", "N"));
	}

	public Config config() {
		boolean on = enabled();
		return new Config(on, on ? siteKey : "");
	}

	public static String failKey(long memberId, long reservationId) {
		return "captcha:fail:" + memberId + ":" + reservationId;
	}

	/**
	 * 결제 시작 때 (PaymentService 1-1 다음, PG 전). {@code risk}는 같은 요청에서 본 결제 단계 판정(막히지 않은 경우).
	 * 토큰이 있으면 Cloudflare에 확인한다.
	 */
	public Outcome check(long memberId, long reservationId, Verdict risk, String token) {
		if (!enabled()) {
			count("off");
			return Outcome.PROCEED;
		}
		if (!required(memberId, risk)) {
			count("not_needed");
			return Outcome.PROCEED;
		}
		if (token == null || token.isBlank()) {
			count("required");
			startClock(memberId, reservationId);
			return Outcome.REQUIRED;
		}
		CaptchaVerifier.Result r = verifier.verify(token);
		if (r == CaptchaVerifier.Result.PASSED) {
			count("passed");
			clear(memberId, reservationId);
			return Outcome.PROCEED;
		}
		if (r == CaptchaVerifier.Result.UNAVAILABLE) {
			count("unavailable");
			clear(memberId, reservationId);
			return Outcome.PROCEED;
		}
		startClock(memberId, reservationId); // 토큰부터 보낸 경우에도 시간을 잰다 (이미 있으면 그대로)
		long fails = fail(memberId, reservationId);
		if (fails >= maxFails) {
			count("released");
			log.info("결제 전 캡챠 {}번 실패 member={} reservation={} → 좌석 반환", fails, memberId, reservationId);
			clear(memberId, reservationId);
			return Outcome.RELEASE;
		}
		count("failed");
		return Outcome.FAILED;
	}

	/** 캡챠가 필요한가: 점수 ≥ 기준 또는 새 계정. 본인 재확인 통과 중이면 아님 */
	boolean required(long memberId, Verdict risk) {
		RiskCheckStore store = checks.getIfAvailable();
		if (store != null) {
			try {
				if (store.passed(memberId)) {
					return false;
				}
			} catch (RuntimeException e) {
				log.warn("본인 재확인 통과 여부 확인 실패 member={} → 캡챠 판단 계속: {}", memberId, e.toString());
			}
		}
		if (risk != null && !Double.isNaN(risk.score()) && risk.score() >= scoreThreshold) {
			return true;
		}
		return newAccount(memberId);
	}

	boolean newAccount(long memberId) {
		if (newAccountDays <= 0) {
			return false;
		}
		try {
			List<LocalDateTime> rows = jdbc.query("SELECT created_at FROM member WHERE member_id = ?",
					(rs, i) -> rs.getObject(1, LocalDateTime.class), memberId);
			if (rows.isEmpty() || rows.get(0) == null) {
				return false;
			}
			return rows.get(0).isAfter(LocalDateTime.now(clock).minusDays(newAccountDays));
		} catch (RuntimeException e) {
			log.warn("가입일 확인 실패 member={} → 새 계정 조건은 안 봄: {}", memberId, e.toString());
			return false;
		}
	}

	private long fail(long memberId, long reservationId) {
		String key = failKey(memberId, reservationId);
		try {
			Long n = redis.opsForValue().increment(key);
			redis.expire(key, FAIL_TTL);
			return n == null ? 1 : n;
		} catch (RuntimeException e) {
			log.warn("캡챠 실패 횟수 기록 실패 member={}: {}", memberId, e.toString());
			return 1;
		}
	}

	/** 처음 요구한 시각부터 잰다. NX라 다시 요구해도 마감이 뒤로 밀리지 않는다 (토큰 없이 계속 보내 버티기 방지) */
	private void startClock(long memberId, long reservationId) {
		try {
			double due = clock.millis() + solveTimeout.toMillis();
			redis.opsForZSet().addIfAbsent(PENDING_KEY, memberId + ":" + reservationId, due);
		} catch (RuntimeException e) {
			log.warn("캡챠 마감 기록 실패 member={} reservation={} → 결제 기한까지 둠: {}", memberId, reservationId, e.toString());
		}
	}

	private void clear(long memberId, long reservationId) {
		try {
			redis.delete(failKey(memberId, reservationId));
			redis.opsForZSet().remove(PENDING_KEY, memberId + ":" + reservationId);
		} catch (RuntimeException e) {
			log.debug("캡챠 기록 정리 실패 (실패 횟수는 TTL로 사라짐, 마감은 스위퍼가 HOLD가 아니면 그냥 지움): {}", e.toString());
		}
	}

	/**
	 * 마감이 지난 캡챠를 최대 {@code limit}건 가져간다. ZREM이 1인 것만 돌려주므로 앱이 여러 대여도 한 대만 처리한다.
	 *
	 * @return {memberId, reservationId}
	 */
	public List<long[]> claimExpired(int limit) {
		List<long[]> out = new ArrayList<>();
		Set<String> due = redis.opsForZSet().rangeByScore(PENDING_KEY, 0, clock.millis(), 0, limit);
		if (due == null) {
			return out;
		}
		for (String m : due) {
			Long removed = redis.opsForZSet().remove(PENDING_KEY, m);
			if (removed == null || removed == 0) {
				continue; // 다른 앱이 가져감, 또는 그 사이 통과
			}
			int i = m.indexOf(':');
			try {
				long memberId = Long.parseLong(m.substring(0, i));
				long reservationId = Long.parseLong(m.substring(i + 1));
				redis.delete(failKey(memberId, reservationId));
				out.add(new long[] {memberId, reservationId});
			} catch (RuntimeException e) {
				log.warn("캡챠 마감 항목을 읽지 못해 버림: {}", m);
			}
		}
		return out;
	}

	/** 꺼졌을 때: 마감 목록을 통째로 지운다 (키가 없으면 아무것도 안 함) */
	public void dropPending() {
		try {
			redis.delete(PENDING_KEY);
		} catch (RuntimeException e) {
			log.debug("캡챠 마감 목록 정리 실패: {}", e.toString());
		}
	}

	void count(String result) {
		meters.counter("jejari.payment.captcha", "result", result).increment();
	}
}
