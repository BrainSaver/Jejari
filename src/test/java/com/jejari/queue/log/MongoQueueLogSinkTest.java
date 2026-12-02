package com.jejari.queue.log;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Instant;
import java.util.Date;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import org.bson.Document;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.mongodb.core.BulkOperations;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.redis.core.HashOperations;
import org.springframework.data.redis.core.StringRedisTemplate;

import com.jejari.queue.domain.PolicyProvider;
import com.jejari.queue.port.QueueLogSink.QueueLogEvent;
import com.jejari.queue.port.QueueLogSink.QueueLogEvent.Type;

/** queue_log 적재는 대기열 요청을 기다리게 하지 않고, 진입 한 번을 문서 한 개로 만든다. */
class MongoQueueLogSinkTest {

	static final Instant T = Instant.parse("2026-12-02T01:00:00Z");

	final MongoTemplate mongo = mock(MongoTemplate.class);
	final CountDownLatch release = new CountDownLatch(1);
	MongoQueueLogSink sink;

	@SuppressWarnings("unchecked")
	static PolicyProvider defaults() {
		StringRedisTemplate redis = mock(StringRedisTemplate.class);
		HashOperations<String, Object, Object> hash = mock(HashOperations.class);
		when(redis.opsForHash()).thenReturn(hash); // 값이 없으면 기본값(ERD 예시값)
		return new PolicyProvider(redis, 0);
	}

	@AfterEach
	void tearDown() throws Exception {
		release.countDown();
		if (sink != null) {
			sink.destroy();
		}
	}

	static QueueLogEvent entered(long member, long ticket) {
		return new QueueLogEvent(Type.ENTERED, member, 9001, ticket, T, 40.0, 4000L, 10L, 25L, null);
	}

	@Test
	void Mongo가_멈춰_있어도_기록_요청은_바로_돌아온다() {
		BulkOperations ops = mock(BulkOperations.class);
		when(mongo.bulkOps(any(BulkOperations.BulkMode.class), anyString())).thenReturn(ops);
		doAnswer(inv -> {
			release.await(30, TimeUnit.SECONDS); // 응답이 없는 MongoDB
			return null;
		}).when(ops).execute();
		sink = new MongoQueueLogSink(mongo, defaults(), Clock.systemUTC());

		long t = System.nanoTime();
		for (int i = 0; i < 1000; i++) {
			sink.record(entered(i, i));
		}
		assertThat((System.nanoTime() - t) / 1_000_000).as("1000건 기록 요청 ms").isLessThan(500);
	}

	@Test
	void 큐가_차면_버리고_센다() {
		BulkOperations ops = mock(BulkOperations.class);
		when(mongo.bulkOps(any(BulkOperations.BulkMode.class), anyString())).thenReturn(ops);
		doAnswer(inv -> {
			release.await(30, TimeUnit.SECONDS);
			return null;
		}).when(ops).execute();
		sink = new MongoQueueLogSink(mongo, defaults(), Clock.systemUTC());

		int extra = 100;
		for (int i = 0; i < MongoQueueLogSink.CAPACITY + MongoQueueLogSink.BATCH + extra; i++) {
			sink.record(entered(i, i));
		}
		// 저장 스레드가 첫 묶음(최대 BATCH건)을 꺼내 멈춰 있는 동안 큐는 CAPACITY까지만 받는다
		assertThat(sink.droppedCount()).isGreaterThanOrEqualTo(extra);
		assertThat(sink.pending()).isLessThanOrEqualTo(MongoQueueLogSink.CAPACITY);
	}

	@Test
	void 진입_문서는_순번_조정과_보관_기한을_담는다() {
		Document d = MongoQueueLogSink.toDocument(entered(7, 3), 30);

		assertThat(d.get("member_id")).isEqualTo(7L);
		assertThat(d.get("run_id")).isEqualTo(9001L);
		assertThat(d.get("ticket_no")).isEqualTo(3L);
		assertThat(d.get("initial_rank")).isEqualTo(10L);
		assertThat(d.get("adjusted_rank")).isEqualTo(25L);
		assertThat(d.get("penalty_ms")).isEqualTo(4000L);
		assertThat(d.get("entered_at")).isEqualTo(Date.from(T));
		assertThat(d.get("expire_at")).isEqualTo(Date.from(T.plusSeconds(30L * 86400)));
		assertThat(d.containsKey("left_reason")).isTrue();
		assertThat(d.get("left_reason")).isNull();
	}

	@Test
	void 중복_대기_거절은_처음부터_결과가_있다() {
		Document d = MongoQueueLogSink.toDocument(new QueueLogEvent(Type.REJECTED_DUPLICATE, 7, 9001, null, T, 40.0,
				null, null, null, "REJECTED_DUPLICATE"), 30);

		assertThat(d.get("left_reason")).isEqualTo("REJECTED_DUPLICATE");
		assertThat(d.get("ticket_no")).isNull();
	}

	@Test
	void 입장과_이탈은_결과가_없는_그_회원의_진입만_찾는다() {
		Document admitted = MongoQueueLogSink.openEntry(new QueueLogEvent(Type.ADMITTED, 7, 9001, 3L, T,
				null, null, null, null, "ADMITTED")).getQueryObject();
		assertThat(admitted).containsEntry("run_id", 9001L).containsEntry("member_id", 7L)
				.containsEntry("ticket_no", 3L).containsEntry("left_reason", null);

		Document left = MongoQueueLogSink.openEntry(new QueueLogEvent(Type.LEFT, 7, 9001, null, T,
				null, null, null, null, "LEFT")).getQueryObject();
		assertThat(left).containsEntry("member_id", 7L).containsEntry("left_reason", null).doesNotContainKey("ticket_no");
	}
}
