package com.jejari.risk.check;

import java.time.Clock;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.Collection;
import java.util.Set;
import java.util.TreeSet;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

/**
 * 걸린 사람 처리 흐름(2단계 봇 탐지, docs/길동현/features/2단계-봇-탐지-설계.md)의 Redis 상태.
 *
 * <pre>
 * risk:pause:{memberId}                 SET  이 회원을 멈춘 케이스 ID들. TTL 없음 — 관리자가 판정하면 그 케이스 ID를 뺀다
 * risk:pass:{memberId}                  STR  본인 재확인 통과. TTL = pass-sec (지금 잡은 좌석 결제만 이어 가게)
 * risk:selfcheck:{memberId}:{yyyyMMdd}  STR  오늘 본인 재확인을 쓴 횟수 (Asia/Seoul 날짜). TTL 2일
 * </pre>
 *
 * <ul>
 *   <li><b>케이스 ID를 모으는 이유</b>: 한 회원이 CI·카드·기기 케이스 여러 개에 같이 묶일 수 있다. 하나를 관리자가 닫아도
 *       다른 케이스가 열려 있으면 계속 멈춰 있어야 한다.</li>
 *   <li><b>Oracle에 두지 않는 이유</b>: 관리자 판정 전까지의 임시 상태이고, 확정 조치(RESTRICTED·BANNED)는 원래대로
 *       {@code member.status}에 남는다. 그래서 ERD 변경이 없다 (키 패턴은 redis_keys에 추가 요청).</li>
 * </ul>
 */
@Component
public class RiskCheckStore {

	static final ZoneId ZONE = ZoneId.of("Asia/Seoul");
	static final Duration COUNT_TTL = Duration.ofDays(2);
	private static final DateTimeFormatter DAY = DateTimeFormatter.BASIC_ISO_DATE;

	private final StringRedisTemplate redis;
	private final Clock clock;
	private final int perDay;
	private final Duration passTtl;

	public RiskCheckStore(StringRedisTemplate redis, Clock clock,
			@Value("${jejari.risk.self-check.per-day:1}") int perDay,
			@Value("${jejari.risk.self-check.pass-sec:900}") long passSec) {
		this.redis = redis;
		this.clock = clock;
		this.perDay = Math.max(0, perDay);
		this.passTtl = Duration.ofSeconds(Math.max(60, passSec));
	}

	public static String pauseKey(long memberId) {
		return "risk:pause:" + memberId;
	}

	public static String passKey(long memberId) {
		return "risk:pass:" + memberId;
	}

	public static String countKey(long memberId, LocalDate day) {
		return "risk:selfcheck:" + memberId + ":" + DAY.format(day);
	}

	public int perDay() {
		return perDay;
	}

	public Duration passTtl() {
		return passTtl;
	}

	LocalDate today() {
		return LocalDate.ofInstant(clock.instant(), ZONE);
	}

	/** 케이스가 열린 뒤 연결 계정을 멈춘다 */
	public void pause(Collection<Long> memberIds, long caseId) {
		for (long m : memberIds) {
			redis.opsForSet().add(pauseKey(m), String.valueOf(caseId));
		}
	}

	public boolean paused(long memberId) {
		Long n = redis.opsForSet().size(pauseKey(memberId));
		return n != null && n > 0;
	}

	/** 관리자가 그 케이스를 판정함 → 그 케이스 때문에 멈춘 것만 푼다 */
	public void unpause(Collection<Long> memberIds, long caseId) {
		for (long m : memberIds) {
			redis.opsForSet().remove(pauseKey(m), String.valueOf(caseId));
		}
	}

	/** 이 회원을 멈춘 케이스 ID들 (A-06 결제 상태 표시용, 강다인) */
	public Set<Long> pausedCases(long memberId) {
		Set<String> ids = redis.opsForSet().members(pauseKey(memberId));
		Set<Long> out = new TreeSet<>();
		if (ids != null) {
			for (String id : ids) {
				try {
					out.add(Long.parseLong(id));
				} catch (NumberFormatException e) {
					// 오염된 값은 건너뜀 (멈춤 여부는 paused()가 SET 크기로 따로 본다)
				}
			}
		}
		return out;
	}

	public boolean passed(long memberId) {
		return Boolean.TRUE.equals(redis.hasKey(passKey(memberId)));
	}

	/** 본인 재확인 통과가 몇 초 남았나. 없으면 0 (A-06 결제 상태 표시용) */
	public long passLeftSec(long memberId) {
		Long s = redis.getExpire(passKey(memberId));
		return s == null || s < 0 ? 0 : s;
	}

	public int usedToday(long memberId) {
		String v = redis.opsForValue().get(countKey(memberId, today()));
		try {
			return v == null ? 0 : Integer.parseInt(v);
		} catch (NumberFormatException e) {
			return perDay; // 오염된 값은 "다 썼음"으로 (풀어 주는 쪽으로 틀리지 않게)
		}
	}

	public boolean canSelfCheck(long memberId) {
		return usedToday(memberId) < perDay;
	}

	/**
	 * 오늘 횟수를 하나 쓴다. 동시에 두 번 눌러도 INCR이라 한 번만 통과한다.
	 *
	 * @return 한도 안이면 true (통과 표시까지 함), 넘었으면 false
	 */
	public boolean consumeAndPass(long memberId) {
		String key = countKey(memberId, today());
		Long n = redis.opsForValue().increment(key);
		redis.expire(key, COUNT_TTL);
		if (n == null || n > perDay) {
			return false;
		}
		redis.opsForValue().set(passKey(memberId), "1", passTtl);
		return true;
	}

	/** 오탐 해제: 통과 표시와 오늘 횟수를 지워 다시 걸려도 본인 재확인 기회를 준다 */
	public void resetSelfCheck(Collection<Long> memberIds) {
		LocalDate d = today();
		for (long m : memberIds) {
			redis.delete(passKey(m));
			redis.delete(countKey(m, d));
		}
	}
}
