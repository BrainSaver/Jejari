package com.jejari.behavior.sink;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.kafka.listener.BatchListenerFailedException;

import com.jejari.behavior.BehaviorEvent;
import com.jejari.behavior.sink.BehaviorDocuments.Parsed;
import com.jejari.event.dlq.DeadLetters;
import com.mongodb.MongoSocketReadException;
import com.mongodb.ServerAddress;

import tools.jackson.databind.json.JsonMapper;

/**
 * behavior-sink가 계속 실패하는 메시지 하나만 골라내 그 위치를 알리는지 (예전: 묶음 전체 무한 재시도 → 파티션 정지).
 * 저장(store)만 바꿔 끼워 MongoDB 없이 본다.
 */
class BehaviorSinkRetryTest {

	static final JsonMapper JSON = JsonMapper.builder().build();
	static final String H = "a".repeat(64);

	final DeadLetters dl = mock(DeadLetters.class);
	final Set<String> poison = new java.util.HashSet<>();
	RuntimeException batchFailure = new DataIntegrityViolationException("ORA-12899");
	final List<List<String>> stored = new ArrayList<>();

	final BehaviorSink sink = new BehaviorSink(null, null, JSON, null, null) {
		@Override
		void store(List<Parsed> parsed) {
			List<String> ids = parsed.stream().map(p -> p.event().eventId()).toList();
			if (ids.stream().anyMatch(poison::contains)) {
				throw batchFailure;
			}
			stored.add(ids);
		}
	};

	{
		sink.setDeadLetters(dl);
	}

	static ConsumerRecord<String, String> ok(long offset) {
		String id = String.format("6f1c2d3e-4b5a-4c6d-8e7f-%012d", offset);
		BehaviorEvent e = new BehaviorEvent(id, "SEAT_HOLD", "2026-11-20T10:00:00.123+09:00", 1001L, id, H, H, 9001L, "WEB",
				"Mozilla/5.0", 200, Map.of());
		return new ConsumerRecord<>(BehaviorEvent.TOPIC, 0, offset, null, JSON.writeValueAsString(e));
	}

	static ConsumerRecord<String, String> broken(long offset) {
		return new ConsumerRecord<>(BehaviorEvent.TOPIC, 0, offset, null, "{broken");
	}

	static String id(ConsumerRecord<String, String> r) {
		return String.format("6f1c2d3e-4b5a-4c6d-8e7f-%012d", r.offset());
	}

	@Test
	void 계속_실패하는_한_건을_골라내_그_앞은_저장하고_그_위치를_알린다() {
		var records = List.of(ok(1), broken(2), ok(3), ok(4), broken(5));
		poison.add(id(records.get(2)));

		assertThatThrownBy(() -> sink.consume(records))
				.isInstanceOfSatisfying(BatchListenerFailedException.class, e -> assertThat(e.getIndex()).isEqualTo(2));
		assertThat(stored).containsExactly(List.of(id(records.get(0))));   // 한 건씩 저장하다 3번째(묶음 위치 2)에서 멈춤
		verify(dl).park(eq("behavior-sink"), eq(records.get(1)), eq(DeadLetters.MALFORMED), any());
		verify(dl, never()).park(any(), eq(records.get(4)), any(), any());   // 다시 받을 때 보관
		assertThat(sink.skippedCount()).isEqualTo(1);
	}

	@Test
	void MongoDB_연결_장애면_한_건씩_나누지_않고_묶음_처음부터_다시() {
		batchFailure = new MongoSocketReadException("reset", new ServerAddress());
		var records = List.of(broken(1), ok(2), ok(3));
		poison.add(id(records.get(1)));

		assertThatThrownBy(() -> sink.consume(records))
				.isInstanceOfSatisfying(BatchListenerFailedException.class, e -> assertThat(e.getIndex()).isEqualTo(1));
		assertThat(stored).isEmpty();
		verify(dl).park(eq("behavior-sink"), eq(records.get(0)), eq(DeadLetters.MALFORMED), any());
	}

	@Test
	void 다_되면_한_번에_저장하고_깨진_메시지를_보관한다() {
		var records = List.of(ok(1), broken(2), ok(3));
		sink.consume(records);
		assertThat(stored).containsExactly(List.of(id(records.get(0)), id(records.get(2))));
		verify(dl).park(eq("behavior-sink"), eq(records.get(1)), eq(DeadLetters.MALFORMED), any());
	}
}
