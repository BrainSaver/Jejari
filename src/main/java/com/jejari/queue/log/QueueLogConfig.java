package com.jejari.queue.log;

import java.time.Clock;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.scheduling.annotation.Scheduled;

import com.jejari.queue.domain.PolicyProvider;

/**
 * queue_log를 MongoDB에 남기는 구현을 켠다. 끄면({@code jejari.queue.log.mongo-enabled=false}) 예전처럼 로그 출력만 한다
 * ({@code LoggingQueueLogSink}, QueueConfig의 기본값).
 */
@Configuration
@ConditionalOnProperty(name = "jejari.queue.log.mongo-enabled", havingValue = "true", matchIfMissing = true)
public class QueueLogConfig {
	private static final Logger log = LoggerFactory.getLogger(QueueLogConfig.class);

	@Bean
	MongoQueueLogSink mongoQueueLogSink(MongoTemplate mongo, PolicyProvider queuePolicyProvider, Clock clock) {
		MongoQueueLogSink sink = new MongoQueueLogSink(mongo, queuePolicyProvider, clock);
		sink.ensureIndexes();
		return sink;
	}

	@Bean
	TimeoutMarker queueLogTimeoutMarker(MongoQueueLogSink sink) {
		return new TimeoutMarker(sink);
	}

	/** 결과 없이 대기 기록이 만료된 진입에 TIMEOUT을 적는다 (5분마다, 판매 흐름과 무관해 실패해도 다음 회차에 다시). */
	static class TimeoutMarker {
		private final MongoQueueLogSink sink;

		TimeoutMarker(MongoQueueLogSink sink) {
			this.sink = sink;
		}

		@Scheduled(fixedDelayString = "${jejari.queue.log.timeout-interval:5m}", initialDelayString = "1m")
		void run() {
			try {
				long n = sink.markTimeouts();
				if (n > 0) {
					log.info("queue_log TIMEOUT 표시 {}건", n);
				}
			} catch (RuntimeException e) {
				log.warn("queue_log TIMEOUT 표시 실패: {}", e.toString());
			}
		}
	}
}
