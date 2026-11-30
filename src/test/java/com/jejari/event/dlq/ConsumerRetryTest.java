package com.jejari.event.dlq;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.sql.SQLRecoverableException;
import java.util.List;

import org.apache.kafka.clients.consumer.Consumer;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.dao.RecoverableDataAccessException;
import org.springframework.data.redis.RedisSystemException;
import org.springframework.jdbc.CannotGetJdbcConnectionException;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.kafka.listener.ListenerExecutionFailedException;
import org.springframework.kafka.listener.MessageListenerContainer;
import org.springframework.transaction.CannotCreateTransactionException;
import org.springframework.util.backoff.BackOffExecution;

import com.mongodb.MongoSocketReadException;
import com.mongodb.ServerAddress;

import io.lettuce.core.RedisCommandExecutionException;

/**
 * 소비자 재시도 규칙 (2026-11-30 검토 2번).
 * notification은 1초 간격 3번이라 Oracle이 3초만 멈춰도 취소표 제안 알림이 보관함으로 갔고,
 * risk-signal·behavior-sink는 무한 재시도라 계속 실패하는 메시지 하나가 파티션을 멈췄다.
 */
class ConsumerRetryTest {

	@Test
	void Oracle이_멈추거나_끊긴_것은_연결_장애() {
		assertThat(ConsumerRetry.isTransient(new CannotGetJdbcConnectionException("pool"))).isTrue();
		// @Transactional 시작에서 커넥션을 못 얻음 (inbox.process)
		assertThat(ConsumerRetry.isTransient(new CannotCreateTransactionException("begin",
				new CannotGetJdbcConnectionException("pool")))).isTrue();
		// ORA-17008 Closed Connection: Spring은 NonTransient 쪽인 RecoverableDataAccessException으로 바꾼다
		assertThat(ConsumerRetry.isTransient(new RecoverableDataAccessException("closed",
				new SQLRecoverableException("ORA-17008")))).isTrue();
	}

	@Test
	void Redis_MongoDB_연결이_끊긴_것도_연결_장애() {
		assertThat(ConsumerRetry.isTransient(new RedisSystemException("Redis exception",
				new io.lettuce.core.RedisException("Connection disconnected")))).isTrue();
		assertThat(ConsumerRetry.isTransient(new MongoSocketReadException("reset", new ServerAddress()))).isTrue();
	}

	@Test
	void 다시_해도_같은_실패는_연결_장애가_아니다() {
		assertThat(ConsumerRetry.isTransient(new RedisSystemException("script",
				new RedisCommandExecutionException("ERR Error running script")))).isFalse();
		assertThat(ConsumerRetry.isTransient(new DataIntegrityViolationException("ORA-00001"))).isFalse();
		assertThat(ConsumerRetry.isTransient(new IllegalStateException("bug"))).isFalse();
		assertThat(ConsumerRetry.isTransient(null)).isFalse();
	}

	@Test
	void 연결_장애는_5초마다_끝없이_그_밖은_1_2_4초_뒤_멈춘다() {
		BackOffExecution t = ConsumerRetry.backOffFor(new CannotGetJdbcConnectionException("pool")).start();
		for (int i = 0; i < 1000; i++) {
			assertThat(t.nextBackOff()).isEqualTo(5_000L);
		}
		BackOffExecution n = ConsumerRetry.backOffFor(new IllegalStateException("bug")).start();
		assertThat(n.nextBackOff()).isEqualTo(1_000L);
		assertThat(n.nextBackOff()).isEqualTo(2_000L);
		assertThat(n.nextBackOff()).isEqualTo(4_000L);
		assertThat(n.nextBackOff()).isEqualTo(BackOffExecution.STOP);
	}

	// ── 오류 처리기 전체: Spring Kafka가 실제로 이 규칙대로 보관함에 옮기는지 ──

	final DeadLetters dl = mock(DeadLetters.class);
	final ConsumerRecord<String, String> rec = new ConsumerRecord<>("jejari.reservation", 3, 100L, "r1", "{}");
	@SuppressWarnings("unchecked")
	final Consumer<String, String> consumer = mock(Consumer.class);
	final MessageListenerContainer container = mock(MessageListenerContainer.class); // isRunning=false → 기다리지 않음

	DefaultErrorHandler handler() {
		@SuppressWarnings("unchecked")
		ObjectProvider<DeadLetters> p = mock(ObjectProvider.class);
		when(p.getIfAvailable()).thenReturn(dl);
		return ConsumerRetry.errorHandler("notification", p);
	}

	/** 한 번 실패를 오류 처리기에 넘긴다. 아직 재시도 중이면 Spring이 RecordInRetryException으로 알린다 */
	void fail(DefaultErrorHandler h, RuntimeException cause) {
		try {
			h.handleRemaining(new ListenerExecutionFailedException("listener", cause), List.of(rec), consumer, container);
		} catch (RuntimeException e) {
			// RecordInRetryException(패키지 전용): 그 메시지부터 다시 (seek 함)
			assertThat(e.getClass().getSimpleName()).isEqualTo("RecordInRetryException");
		}
	}

	@Test
	void Oracle이_멈춘_동안은_몇_번이든_보관함에_보내지_않는다() {
		DefaultErrorHandler h = handler();
		for (int i = 0; i < 20; i++) {   // 5초 × 20 = 100초 정지
			fail(h, new CannotGetJdbcConnectionException("pool"));
		}
		verify(dl, never()).park(any(), any(), any(), any());
		verify(consumer, times(20)).seek(any(), eq(100L));   // 매번 그 메시지부터 다시
	}

	@Test
	void 계속_실패하는_메시지는_3번_다시_한_뒤_그것만_보관하고_넘어간다() {
		DefaultErrorHandler h = handler();
		for (int i = 0; i < 3; i++) {
			fail(h, new IllegalStateException("bug"));
		}
		verify(dl, never()).park(any(), any(), any(), any());
		fail(h, new IllegalStateException("bug"));   // 4번째 실패 = 다시 3번 다 씀
		verify(dl).park(eq("notification"), eq(rec), eq(DeadLetters.RETRIES_EXHAUSTED), any());
	}
}
