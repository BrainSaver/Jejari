package com.jejari.risk.batch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

import java.util.ArrayList;
import java.util.List;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.kafka.listener.BatchListenerFailedException;

import com.jejari.event.dlq.DeadLetters;
import com.jejari.risk.SubjectType;

import tools.jackson.databind.json.JsonMapper;

/**
 * risk-signal이 실패한 메시지의 위치를 알려 그 메시지만 재시도·보관되게 하는지 (예전: 묶음 전체 무한 재시도 → 파티션 정지).
 */
class RiskSignalRetryTest {

	final RiskDirtyQueue dirty = mock(RiskDirtyQueue.class);
	final DeadLetters dl = mock(DeadLetters.class);
	final List<Long> failing = new ArrayList<>();

	final RiskSignalListener listener = new RiskSignalListener(null, JsonMapper.builder().build(), dirty) {
		@Override
		List<RiskSubject> subjectsOf(long reservationId) {
			if (failing.contains(reservationId)) {
				throw new DataIntegrityViolationException("예약 " + reservationId);
			}
			return List.of(ci(reservationId));
		}
	};

	{
		listener.setDeadLetters(dl);
	}

	static RiskSubject ci(long reservationId) {
		return new RiskSubject(SubjectType.CI, String.format("%064x", reservationId));
	}

	static ConsumerRecord<String, String> confirmed(long offset, long reservationId) {
		return new ConsumerRecord<>("jejari.reservation", 0, offset, String.valueOf(reservationId),
				"{\"eventId\":\"e" + offset + "\",\"eventType\":\"RESERVATION_CONFIRMED\",\"aggregateType\":\"RESERVATION\","
						+ "\"aggregateId\":\"" + reservationId + "\",\"seq\":1,\"payload\":{}}");
	}

	static ConsumerRecord<String, String> broken(long offset) {
		return new ConsumerRecord<>("jejari.reservation", 0, offset, "x", "{broken");
	}

	@Test
	@SuppressWarnings("unchecked")
	void 실패한_메시지_앞까지는_표시하고_그_위치를_알린다() {
		failing.add(3L);
		var records = List.of(confirmed(10, 1), broken(11), confirmed(12, 3), broken(13));

		assertThatThrownBy(() -> listener.consume(records))
				.isInstanceOfSatisfying(BatchListenerFailedException.class, e -> assertThat(e.getIndex()).isEqualTo(2));

		ArgumentCaptor<java.util.Collection<RiskSubject>> marked = ArgumentCaptor.forClass(java.util.Collection.class);
		verify(dirty).markAll(marked.capture());
		assertThat(marked.getValue()).containsExactly(ci(1));
		// 실패 위치 앞의 깨진 메시지만 보관 (뒤의 것은 다시 받을 때 보관 → 두 번 보관하지 않음)
		verify(dl).park(eq("risk-signal"), eq(records.get(1)), eq(DeadLetters.MALFORMED), any());
		verify(dl, never()).park(any(), eq(records.get(3)), any(), any());
	}

	@Test
	void Redis_표시가_실패하면_처음부터_다시() {
		doThrow(new IllegalStateException("redis")).when(dirty).markAll(anyCollection());
		var records = List.of(broken(20), confirmed(21, 5));

		assertThatThrownBy(() -> listener.consume(records))
				.isInstanceOfSatisfying(BatchListenerFailedException.class, e -> assertThat(e.getIndex()).isZero());
		verify(dl, never()).park(any(), any(), any(), any());
	}

	@Test
	void 다_되면_깨진_메시지를_보관하고_끝난다() {
		var records = List.of(confirmed(30, 7), broken(31));
		listener.consume(records);
		verify(dirty).markAll(List.of(ci(7)));
		verify(dl).park(eq("risk-signal"), eq(records.get(1)), eq(DeadLetters.MALFORMED), any());
	}
}
