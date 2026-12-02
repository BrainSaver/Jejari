package com.jejari.queue.log;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.ThreadLocalRandom;

import org.bson.Document;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.mongodb.test.autoconfigure.DataMongoTest;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;

import com.jejari.queue.port.QueueLogSink.QueueLogEvent;
import com.jejari.queue.port.QueueLogSink.QueueLogEvent.Type;

/**
 * 실제 MongoDB에 queue_log가 진입 한 번 = 문서 한 개로 쌓이는지 확인한다 ({@code ./gradlew infraTest}, MongoDB만 필요).
 * 운행 ID를 무작위로 잡고 끝나면 그 운행의 문서만 지운다.
 */
@Tag("infra")
@Tag("no-oracle")
@DataMongoTest
class MongoQueueLogSinkInfraTest {

	static final Instant T = Instant.parse("2026-12-02T01:00:00Z");

	@Autowired
	MongoTemplate mongo;

	long run;
	MongoQueueLogSink sink;

	@BeforeEach
	void setUp() {
		run = 900_000_000L + ThreadLocalRandom.current().nextLong(1_000_000);
		sink = new MongoQueueLogSink(mongo, MongoQueueLogSinkTest.defaults(), Clock.fixed(T.plusSeconds(7200), ZoneOffset.UTC));
		sink.ensureIndexes();
	}

	@AfterEach
	void tearDown() throws Exception {
		sink.destroy();
		mongo.remove(Query.query(Criteria.where("run_id").is(run)), MongoQueueLogSink.COLLECTION);
	}

	QueueLogEvent ev(Type type, long member, Long ticket, Instant at) {
		return switch (type) {
			case ENTERED -> new QueueLogEvent(type, member, run, ticket, at, 40.0, 4000L, 10L, 25L, null);
			case REJECTED_DUPLICATE -> new QueueLogEvent(type, member, run, null, at, 40.0, null, null, null, "REJECTED_DUPLICATE");
			default -> new QueueLogEvent(type, member, run, ticket, at, null, null, null, null, type.name());
		};
	}

	/** 큐에 넣지 않고 저장 경로(flush)를 바로 부른다: 비동기 대기 없이 결과를 본다 */
	void write(QueueLogEvent... events) {
		sink.flush(List.of(events));
	}

	Document doc(long member) {
		List<Document> docs = mongo.find(Query.query(Criteria.where("run_id").is(run).and("member_id").is(member)),
				Document.class, MongoQueueLogSink.COLLECTION);
		assertThat(docs).as("회원 %d의 문서 수", member).hasSize(1);
		return docs.get(0);
	}

	@Test
	void 진입_뒤_입장하면_한_문서에_입장_시각과_결과가_붙는다() {
		write(ev(Type.ENTERED, 1, 5L, T), ev(Type.ADMITTED, 1, 5L, T.plusSeconds(42)));

		Document d = doc(1);
		assertThat(d.getLong("initial_rank")).isEqualTo(10L);
		assertThat(d.getLong("adjusted_rank")).isEqualTo(25L);
		assertThat(d.getLong("penalty_ms")).isEqualTo(4000L);
		assertThat(d.getString("left_reason")).isEqualTo("ADMITTED");
		assertThat(d.getDate("admitted_at").toInstant()).isEqualTo(T.plusSeconds(42));
		assertThat(d.getDate("expire_at").toInstant()).isEqualTo(T.plusSeconds(30L * 86400));
	}

	@Test
	void 줄에서_빠지면_LEFT_입장_뒤_좌석_화면을_나가도_ADMITTED는_그대로() {
		write(ev(Type.ENTERED, 1, 5L, T), ev(Type.LEFT, 1, null, T.plusSeconds(3)),
				ev(Type.ENTERED, 2, 6L, T), ev(Type.ADMITTED, 2, 6L, T.plusSeconds(9)), ev(Type.LEFT, 2, null, T.plusSeconds(60)));

		assertThat(doc(1).getString("left_reason")).isEqualTo("LEFT");
		assertThat(doc(2).getString("left_reason")).isEqualTo("ADMITTED");
	}

	@Test
	void 다시_줄_서면_새_문서가_생기고_이전_진입은_건드리지_않는다() {
		write(ev(Type.ENTERED, 1, 5L, T), ev(Type.LEFT, 1, null, T.plusSeconds(3)),
				ev(Type.ENTERED, 1, 9L, T.plusSeconds(10)), ev(Type.ADMITTED, 1, 9L, T.plusSeconds(20)));

		List<Document> docs = mongo.find(Query.query(Criteria.where("run_id").is(run)), Document.class, MongoQueueLogSink.COLLECTION);
		assertThat(docs).extracting(x -> x.getLong("ticket_no") + ":" + x.getString("left_reason"))
				.containsExactlyInAnyOrder("5:LEFT", "9:ADMITTED");
	}

	@Test
	void 중복_대기_거절도_남는다() {
		write(ev(Type.REJECTED_DUPLICATE, 3, null, T));

		assertThat(doc(3).getString("left_reason")).isEqualTo("REJECTED_DUPLICATE");
	}

	@Test
	void 결과_없이_대기_기록_시간이_지난_진입만_TIMEOUT() {
		// 시계는 T+2시간, queue.entry_ttl_sec 기본 3600초 → T+1시간 이전 진입이 대상
		write(ev(Type.ENTERED, 1, 5L, T), ev(Type.ENTERED, 2, 6L, T.plusSeconds(5400)),
				ev(Type.ENTERED, 3, 7L, T), ev(Type.ADMITTED, 3, 7L, T.plusSeconds(30)));

		sink.markTimeouts();

		assertThat(doc(1).getString("left_reason")).isEqualTo("TIMEOUT");
		assertThat(doc(2).getString("left_reason")).isNull();
		assertThat(doc(3).getString("left_reason")).isEqualTo("ADMITTED");
	}

	@Test
	void 큐로_넣은_기록도_저장_스레드가_순서대로_쌓는다() throws Exception {
		for (long m = 1; m <= 200; m++) {
			sink.record(ev(Type.ENTERED, m, m, T));
			sink.record(ev(Type.ADMITTED, m, m, T.plusSeconds(1)));
		}
		for (int i = 0; i < 100 && sink.writtenCount() < 400; i++) {
			Thread.sleep(50);
		}
		long admitted = mongo.count(Query.query(Criteria.where("run_id").is(run).and("left_reason").is("ADMITTED")),
				MongoQueueLogSink.COLLECTION);
		assertThat(admitted).isEqualTo(200);
		assertThat(sink.droppedCount()).isZero();
	}

	@Test
	void 다시_보기_조회는_첫_진입_기준_ms_배열로_오래된_것부터() {
		write(ev(Type.ENTERED, 1, 5L, T), ev(Type.ENTERED, 2, 6L, T.plusSeconds(2)), ev(Type.ADMITTED, 1, 5L, T.plusSeconds(10)),
				ev(Type.LEFT, 2, null, T.plusSeconds(4)), ev(Type.REJECTED_DUPLICATE, 3, null, T.plusSeconds(3)),
				ev(Type.ENTERED, 4, 7L, T.plusSeconds(5)));
		QueueLogReader reader = new QueueLogReader(mongo, MongoQueueLogSinkTest.defaults());

		QueueLogReader.Timeline tl = reader.timeline(run, null, T.plusSeconds(60).toEpochMilli());

		assertThat(tl.t0()).isEqualTo(T.toEpochMilli());
		assertThat(tl.truncated()).isFalse();
		assertThat(tl.rows()).extracting(r -> r[0] + ":" + r[7]).containsExactly("0:A", "2000:L", "3000:R", "5000:W");
		Object[] first = tl.rows().get(0);
		assertThat(first[5]).isEqualTo(10_000L); // 입장 시각
		assertThat(first[3]).isEqualTo(10L);
		assertThat(first[4]).isEqualTo(25L);
		assertThat(tl.rows().get(1)[6]).as("이탈 시각(left_at)").isEqualTo(4_000L);

		QueueLogReader.Timeline cut = reader.timeline(run, 2, T.toEpochMilli());
		assertThat(cut.truncated()).isTrue();
		assertThat(cut.rows()).extracting(r -> r[7]).as("최근 2건만").containsExactly("R", "W");
	}

	@Test
	void 갱신용_인덱스가_있다() {
		assertThat(mongo.indexOps(MongoQueueLogSink.COLLECTION).getIndexInfo())
				.extracting(i -> i.getName()).contains("ix_run_member", "ix_open_entered");
	}
}
