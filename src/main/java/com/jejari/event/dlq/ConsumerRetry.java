package com.jejari.event.dlq;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.kafka.support.ExponentialBackOffWithMaxRetries;
import org.springframework.util.backoff.BackOff;
import org.springframework.util.backoff.FixedBackOff;

/**
 * Kafka 소비자의 재시도 규칙 하나 (notification · risk-signal · behavior-sink가 같이 씀, seat-release는 분류만 씀).
 *
 * <ul>
 *   <li><b>잠깐의 연결 장애</b>({@link #isTransient}): Oracle·Redis·MongoDB가 잠깐 멈춘 것. 기다리면 풀리므로
 *       {@value #TRANSIENT_INTERVAL_MS}ms마다 그 메시지부터 <b>무제한</b> 다시 시도한다. 격리 보관하면 사람이 다시 넣을 때까지
 *       알림·좌석 정리가 멈춘다 (2026-11-27 장애 주입에서 seat-release가 이렇게 47건을 보관함으로 보냈다).</li>
 *   <li><b>그 밖의 실패</b>(코드 버그, 제약 위반, 값이 이상한 메시지): 다시 해도 같다. 1초 · 2초 · 4초 간격으로 {@value #MAX_RETRIES}번만
 *       다시 하고 그 메시지를 격리 보관함({@code *.DLT}, 이유 {@code retries_exhausted})에 옮긴 뒤 다음 메시지로 간다.
 *       무제한으로 다시 하면 그 한 건이 파티션 전체를 막는다.</li>
 * </ul>
 *
 * <p>묶음(batch) 리스너는 실패한 메시지의 위치를 {@code BatchListenerFailedException}으로 알려야 이 규칙이 그 메시지에 적용된다.
 * 위치 없이 던지면 Spring이 묶음 전체를 다시 하고, 포기할 때 묶음 전체를 보관함에 옮긴다.
 */
public final class ConsumerRetry {

	private static final Logger log = LoggerFactory.getLogger(ConsumerRetry.class);

	/** 연결 장애일 때 다시 시도하는 간격 */
	public static final long TRANSIENT_INTERVAL_MS = 5_000L;
	/** 연결 장애가 아닐 때 다시 시도하는 횟수 (처음 실패 뒤 1초 · 2초 · 4초) */
	public static final int MAX_RETRIES = 3;

	private ConsumerRetry() {
	}

	/** 실패 종류에 맞는 재시도 간격 */
	public static BackOff backOffFor(Throwable e) {
		if (isTransient(e)) {
			return new FixedBackOff(TRANSIENT_INTERVAL_MS, FixedBackOff.UNLIMITED_ATTEMPTS);
		}
		ExponentialBackOffWithMaxRetries b = new ExponentialBackOffWithMaxRetries(MAX_RETRIES);
		b.setInitialInterval(1_000L);
		b.setMultiplier(2.0);
		b.setMaxInterval(4_000L);
		return b;
	}

	/**
	 * 소비 그룹 {@code group}의 공용 오류 처리기. 포기한 메시지는 {@link DeadLetters#park}로 옮긴다
	 * (보관함 빈이 없는 단위 시험·개발 모드에서는 로그만).
	 */
	public static DefaultErrorHandler errorHandler(String group, ObjectProvider<DeadLetters> deadLetters) {
		DefaultErrorHandler h = new DefaultErrorHandler((rec, ex) -> giveUp(group, rec, ex, deadLetters.getIfAvailable()),
				backOffFor(new IllegalStateException("기본값")));   // 위치 없는 묶음 실패에만 쓰임 (위 설명)
		h.setBackOffFunction((rec, ex) -> backOffFor(ex));
		// 연결 장애로 무제한 기다리다가 다른 실패로 바뀌면 횟수를 처음부터 센다 (기본값도 true지만 규칙이라 적어 둔다)
		h.setResetStateOnExceptionChange(true);
		return h;
	}

	static void giveUp(String group, ConsumerRecord<?, ?> rec, Exception ex, DeadLetters d) {
		if (d != null) {
			d.park(group, rec, DeadLetters.RETRIES_EXHAUSTED, ex);
		} else {
			log.error("{}: {}번 다시 해도 실패해 건너뜀 (격리 보관함 없음) {}-{}@{}", group, MAX_RETRIES, rec.topic(),
					rec.partition(), rec.offset(), ex);
		}
	}

	/**
	 * 잠깐의 연결 장애인가 (기다리면 풀림). 원인 사슬을 따라가며 본다 (Spring·Kafka가 여러 겹 감싸므로).
	 * Redis 명령 자체의 오류(Lua 스크립트 오류 등 {@code RedisCommandExecutionException})는 다시 해도 같으므로 아니다.
	 */
	public static boolean isTransient(Throwable e) {
		int depth = 0;
		for (Throwable t = e; t != null && depth++ < 32; t = t.getCause() == t ? null : t.getCause()) {
			if (t instanceof io.lettuce.core.RedisCommandExecutionException) {
				return false;
			}
			if (t instanceof org.springframework.data.redis.RedisConnectionFailureException
					|| t instanceof io.lettuce.core.RedisConnectionException
					|| t instanceof io.lettuce.core.RedisCommandTimeoutException
					// Oracle: 풀에서 커넥션을 못 얻음·쿼리 시간 초과(Transient*), 연결이 끊김(Recoverable: ORA-17002·17008)
					|| t instanceof org.springframework.dao.TransientDataAccessException
					|| t instanceof org.springframework.dao.DataAccessResourceFailureException
					|| t instanceof org.springframework.dao.RecoverableDataAccessException
					|| t instanceof org.springframework.transaction.CannotCreateTransactionException
					|| t instanceof java.sql.SQLTransientException
					|| t instanceof java.sql.SQLRecoverableException
					|| t instanceof java.sql.SQLNonTransientConnectionException
					// MongoDB 드라이버를 직접 쓰는 곳(behavior-sink insertMany)은 Spring이 바꿔 주지 않는다
					|| t instanceof com.mongodb.MongoSocketException
					|| t instanceof com.mongodb.MongoTimeoutException
					|| t instanceof java.net.ConnectException
					|| t instanceof java.net.SocketTimeoutException) {
				return true;
			}
			// "Connection disconnected"·"Connection closed"처럼 연결이 끊겨 명령이 취소된 경우 (11-27 seat-release 실제 원인)
			if (t.getClass() == io.lettuce.core.RedisException.class) {
				return true;
			}
		}
		return false;
	}
}
