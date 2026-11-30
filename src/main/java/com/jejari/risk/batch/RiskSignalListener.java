package com.jejari.risk.batch;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.kafka.config.ConcurrentKafkaListenerContainerFactory;
import org.springframework.kafka.core.DefaultKafkaConsumerFactory;
import org.springframework.kafka.listener.ContainerProperties.AckMode;
import org.springframework.stereotype.Component;

import com.jejari.event.EventEnvelope;
import com.jejari.event.EventTopics;
import com.jejari.event.EventType;
import com.jejari.risk.SubjectType;

import tools.jackson.databind.json.JsonMapper;

/**
 * 소비 그룹 {@code risk-signal} (기능설계서 8.4). 예약 확정·취소 이벤트가 오면 그 예약의 CI와 결제 수단을
 * 위험 점수 재계산 대상으로 표시한다. 결제 실패로 만료된 예약({@code RESERVATION_EXPIRED}, 사유 {@code PAY_FAILED})도
 * 표시한다 — 카드 대입(DECLINED_CARDS)은 거절이 쌓이는 순간 다시 세야 한다 (2026-11-27). 실제 계산은 1분 배치가 한다 ("취소 시 즉시 재계산" = 다음 배치, 최대 1분).
 *
 * <ul>
 *   <li>표시(SADD)는 몇 번 해도 같아서 processed_event(inbox)를 쓰지 않는다. 재전달돼도 결과가 같다.</li>
 *   <li>값은 이벤트에서 믿지 않고 Oracle에서 다시 읽는다 (토픽에 누가 넣었는지 모름. 이벤트의 해시를 그대로 쓰면
 *       남의 해시를 넣어 재계산을 폭주시킬 수 있다).</li>
 *   <li>형식이 깨진 메시지는 격리 보관, 없는 예약은 건너뛴다 (컨슈머가 멈추지 않게). Oracle·Redis 연결 장애는 5초마다 무제한,
 *       그 밖의 실패는 3번 다시 한 뒤 그 메시지만 격리 보관 ({@link com.jejari.event.dlq.ConsumerRetry}).</li>
 * </ul>
 */
@Component
@ConditionalOnExpression("${jejari.risk.signal-listener-enabled:true} and !${jejari.dev-mode:false}")
public class RiskSignalListener {
	private static final Logger log = LoggerFactory.getLogger(RiskSignalListener.class);
	public static final String CONTAINER_FACTORY = "riskSignalContainerFactory";

	private final JdbcTemplate jdbc;
	private final JsonMapper json;
	private final RiskDirtyQueue dirty;

	public RiskSignalListener(JdbcTemplate jdbc, JsonMapper json, RiskDirtyQueue dirty) {
		this.jdbc = jdbc;
		this.json = json;
		this.dirty = dirty;
	}

	@KafkaListener(id = EventTopics.GROUP_RISK_SIGNAL, topics = EventTopics.RESERVATION,
			containerFactory = CONTAINER_FACTORY)
	public void consume(List<ConsumerRecord<String, String>> records) {
		List<RiskSubject> subjects = new ArrayList<>();
		// 형식이 깨진 메시지는 묶음이 끝날 때(또는 실패 위치 앞까지만) 보관한다. 실패 위치부터 다시 받을 때 같은 메시지를 또 보관하지 않게
		List<Bad> malformed = new ArrayList<>();
		for (int i = 0; i < records.size(); i++) {
			ConsumerRecord<String, String> r = records.get(i);
			if (com.jejari.event.dlq.DeadLetters.notForMe(r, EventTopics.GROUP_RISK_SIGNAL)) {
				continue;   // 다른 그룹 몫으로 다시 넣은 메시지
			}
			Long id;
			try {
				id = reservationIdStrict(r.value());
			} catch (com.jejari.event.dlq.DeadLetters.Malformed m) {
				malformed.add(new Bad(i, r, m));
				continue;
			}
			if (id == null) {
				continue;
			}
			try {
				subjects.addAll(subjectsOf(id));
			} catch (RuntimeException ex) {
				// 이 메시지 앞까지는 표시하고 커밋, 이 메시지부터 다시 (ConsumerRetry: 연결 장애는 무제한, 그 밖은 3번 뒤 보관).
				// 예전에는 묶음 전체를 5초마다 무한 재시도해서, 계속 실패하는 메시지 하나가 파티션을 멈췄다
				int at = i;
				RuntimeException cause = ex;
				try {
					dirty.markAll(subjects);
				} catch (RuntimeException markFailed) {
					at = 0;   // 앞의 표시도 못 했으니 처음부터
					cause = markFailed;
				}
				parkMalformed(malformed, at);
				log.warn("risk-signal: 예약 {} 처리 실패 → 이 메시지부터 다시", id);
				throw new org.springframework.kafka.listener.BatchListenerFailedException("risk-signal 처리 실패", cause, at);
			}
		}
		try {
			dirty.markAll(subjects);
		} catch (RuntimeException ex) {
			throw new org.springframework.kafka.listener.BatchListenerFailedException("risk-signal 표시 실패", ex, 0);
		}
		parkMalformed(malformed, records.size());
	}

	/** 묶음 안 위치 {@code at}의 형식이 깨진 메시지 */
	private record Bad(int at, ConsumerRecord<String, String> record, com.jejari.event.dlq.DeadLetters.Malformed why) {
	}

	/** 위치가 {@code before}보다 앞인 것만 보관 (그 뒤는 다시 받으므로 그때 보관) */
	private void parkMalformed(List<Bad> malformed, int before) {
		if (deadLetters == null) {
			return;
		}
		for (Bad b : malformed) {
			if (b.at() < before) {
				deadLetters.park(EventTopics.GROUP_RISK_SIGNAL, b.record(), com.jejari.event.dlq.DeadLetters.MALFORMED, b.why());
			}
		}
	}

	private com.jejari.event.dlq.DeadLetters deadLetters;   // 없으면(단위 시험) 예전처럼 로그만

	@org.springframework.beans.factory.annotation.Autowired(required = false)
	void setDeadLetters(com.jejari.event.dlq.DeadLetters deadLetters) {
		this.deadLetters = deadLetters;
	}

	/** 확정·취소 이벤트면 예약 ID, 아니면(다른 이벤트·깨진 메시지) null */
	Long reservationId(String value) {
		try {
			return reservationIdStrict(value);
		} catch (com.jejari.event.dlq.DeadLetters.Malformed m) {
			return null;
		}
	}

	/** 확정·취소 이벤트면 예약 ID, 다른 이벤트면 null, 깨졌으면 Malformed (격리 보관 대상) */
	Long reservationIdStrict(String value) {
		if (value == null || value.length() > 65_536) {
			throw new com.jejari.event.dlq.DeadLetters.Malformed(value == null ? "값 없음" : "너무 큼");
		}
		try {
			EventEnvelope e = EventEnvelope.parse(json, value);
			boolean payFailed = EventType.RESERVATION_EXPIRED.name().equals(e.eventType())
					&& "PAY_FAILED".equals(e.payload() == null ? null : e.payload().path("reason").asString(null));
			if (!EventType.RESERVATION_CONFIRMED.name().equals(e.eventType())
					&& !EventType.RESERVATION_CANCELED.name().equals(e.eventType()) && !payFailed) {
				return null;
			}
			long id = Long.parseLong(e.aggregateId());
			return id > 0 ? id : null;
		} catch (RuntimeException ex) { // JSON 오류(JacksonException)·숫자 아님 등
			log.warn("risk-signal: 형식이 틀린 예약 이벤트 → 격리 보관");
			throw new com.jejari.event.dlq.DeadLetters.Malformed(ex.getClass().getSimpleName());
		}
	}

	/** 예약의 CI와, 결제됐으면 그 결제 수단 */
	List<RiskSubject> subjectsOf(long reservationId) {
		List<RiskSubject> out = new ArrayList<>(2);
		jdbc.query("""
				SELECT r.ci_hash, pm.method_hash
				  FROM reservation r
				  LEFT JOIN payment p ON p.reservation_id = r.reservation_id AND p.status IN ('APPROVED', 'REFUNDED')
				  LEFT JOIN payment_method pm ON pm.method_id = p.method_id
				 WHERE r.reservation_id = ?""",
				rs -> {
					RiskSubject ci = RiskSubject.ofNullable(SubjectType.CI, rs.getString(1));
					RiskSubject pay = RiskSubject.ofNullable(SubjectType.PAYMENT, rs.getString(2));
					if (ci != null && !out.contains(ci)) {
						out.add(ci);
					}
					if (pay != null && !out.contains(pay)) {
						out.add(pay);
					}
				}, reservationId);
		return out;
	}

	@Bean(CONTAINER_FACTORY)
	static ConcurrentKafkaListenerContainerFactory<String, String> riskSignalContainerFactory(
			@Value("${spring.kafka.bootstrap-servers}") String bootstrap,
			org.springframework.beans.factory.ObjectProvider<com.jejari.event.dlq.DeadLetters> deadLetters) {
		Map<String, Object> props = new HashMap<>();
		props.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrap);
		props.put(ConsumerConfig.GROUP_ID_CONFIG, EventTopics.GROUP_RISK_SIGNAL);
		props.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
		props.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
		props.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);
		props.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
		props.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, 500);

		ConcurrentKafkaListenerContainerFactory<String, String> f = new ConcurrentKafkaListenerContainerFactory<>();
		f.setConsumerFactory(new DefaultKafkaConsumerFactory<>(props));
		f.setBatchListener(true);
		f.getContainerProperties().setAckMode(AckMode.BATCH);
		// 연결 장애는 5초마다 무제한, 그 밖은 3번 뒤 그 메시지만 격리 보관 (ConsumerRetry). consume이 실패 위치를 알려 준다
		f.setCommonErrorHandler(com.jejari.event.dlq.ConsumerRetry.errorHandler(EventTopics.GROUP_RISK_SIGNAL, deadLetters));
		return f;
	}
}
