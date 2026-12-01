package com.jejari.payment.captcha;

import java.time.Clock;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.List;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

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
 * <h2>안 막는 경우</h2>
 * 꺼짐(기본) · 비밀 키 없음 · Cloudflare가 응답 없음 · 가입일을 못 읽음. 캡챠 때문에 예매가 멈추지 않게 한다.
 *
 * <h2>Redis</h2>
 * {@code captcha:fail:{memberId}:{reservationId}} 실패 횟수 (INCR, TTL 1시간). {@code max-fails}(기본 3)번째 실패면 좌석을 돌려준다.
 * 지표 {@code jejari_payment_captcha_total{result=off|not_needed|required|passed|failed|released|unavailable}}
 */
@Component
public class PaymentCaptcha {

	private static final Logger log = LoggerFactory.getLogger(PaymentCaptcha.class);
	static final Duration FAIL_TTL = Duration.ofHours(1);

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
	private final boolean enabled;
	private final String siteKey;
	private final int scoreThreshold;
	private final int newAccountDays;
	private final int maxFails;

	public PaymentCaptcha(CaptchaVerifier verifier, StringRedisTemplate redis, JdbcTemplate jdbc,
			ObjectProvider<RiskCheckStore> checks, MeterRegistry meters, Clock clock,
			@Value("${jejari.captcha.enabled:false}") boolean enabled,
			@Value("${jejari.captcha.site-key:}") String siteKey,
			@Value("${jejari.captcha.secret-key:}") String secretKey,
			@Value("${jejari.captcha.score-threshold:30}") int scoreThreshold,
			@Value("${jejari.captcha.new-account-days:7}") int newAccountDays,
			@Value("${jejari.captcha.max-fails:3}") int maxFails) {
		this.verifier = verifier;
		this.redis = redis;
		this.jdbc = jdbc;
		this.checks = checks;
		this.meters = meters;
		this.clock = clock;
		boolean keys = siteKey != null && !siteKey.isBlank() && secretKey != null && !secretKey.isBlank();
		if (enabled && !keys) {
			log.warn("결제 전 캡챠를 켰지만 사이트 키·비밀 키가 없어 끕니다 (JEJARI_TURNSTILE_SITE_KEY·_SECRET_KEY)");
		}
		this.enabled = enabled && keys;
		this.siteKey = this.enabled ? siteKey : "";
		this.scoreThreshold = scoreThreshold;
		this.newAccountDays = newAccountDays;
		this.maxFails = Math.max(1, maxFails);
	}

	public Config config() {
		return new Config(enabled, siteKey);
	}

	public static String failKey(long memberId, long reservationId) {
		return "captcha:fail:" + memberId + ":" + reservationId;
	}

	/**
	 * 결제 시작 때 (PaymentService 1-1 다음, PG 전). {@code risk}는 같은 요청에서 본 결제 단계 판정(막히지 않은 경우).
	 * 토큰이 있으면 Cloudflare에 확인한다.
	 */
	public Outcome check(long memberId, long reservationId, Verdict risk, String token) {
		if (!enabled) {
			count("off");
			return Outcome.PROCEED;
		}
		if (!required(memberId, risk)) {
			count("not_needed");
			return Outcome.PROCEED;
		}
		if (token == null || token.isBlank()) {
			count("required");
			return Outcome.REQUIRED;
		}
		CaptchaVerifier.Result r = verifier.verify(token);
		if (r == CaptchaVerifier.Result.PASSED) {
			count("passed");
			clearFails(memberId, reservationId);
			return Outcome.PROCEED;
		}
		if (r == CaptchaVerifier.Result.UNAVAILABLE) {
			count("unavailable");
			return Outcome.PROCEED;
		}
		long fails = fail(memberId, reservationId);
		if (fails >= maxFails) {
			count("released");
			log.info("결제 전 캡챠 {}번 실패 member={} reservation={} → 좌석 반환", fails, memberId, reservationId);
			clearFails(memberId, reservationId);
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

	private void clearFails(long memberId, long reservationId) {
		try {
			redis.delete(failKey(memberId, reservationId));
		} catch (RuntimeException e) {
			log.debug("캡챠 실패 횟수 정리 실패 (TTL로 사라짐): {}", e.toString());
		}
	}

	private void count(String result) {
		meters.counter("jejari.payment.captcha", "result", result).increment();
	}
}
