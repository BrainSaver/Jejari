package com.jejari.queue.log;

import java.time.Clock;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import org.bson.Document;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.data.domain.Sort;
import org.springframework.data.mongodb.core.BulkOperations;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.index.Index;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;

import com.jejari.queue.domain.PolicyProvider;
import com.jejari.queue.port.QueueLogSink;

/**
 * 대기열 기록을 MongoDB {@code queue_log}에 남긴다. 진입 한 번이 문서 한 개다 (ENTERED가 만들고 ADMITTED·LEFT가 채운다).
 * 순번 조정이 의도대로 됐는지(initial_rank → adjusted_rank, penalty_ms)와 실제 대기 시간(admitted_at − entered_at)을
 * 나중에 확인하는 근거다.
 *
 * <p><b>대기열 요청은 기록을 기다리지 않는다.</b> 줄 서기(enter)와 입장 처리(admit)는 큐에 넣고 바로 돌아온다.
 * 전용 스레드 1개가 큐에서 최대 {@value #BATCH}건씩 꺼내 순서를 지키는 bulk 한 번으로 저장한다.
 * <ul>
 *   <li>같은 스레드가 순서대로 쓰므로 ENTERED(insert)가 늘 그 진입의 ADMITTED·LEFT(update)보다 먼저 들어간다.</li>
 *   <li>큐는 {@value #CAPACITY}건까지. MongoDB 장애 중 진입이 몰려도 메모리가 끝없이 늘지 않게, 넘치면 버리고
 *       버린 수를 경고로 남긴다 (10초에 한 번). 저장 실패한 묶음도 오류 로그만 남기고 버린다 (분석용 기록이라 대기열을 멈추지 않는다).</li>
 *   <li>앱이 내려갈 때 남은 기록을 최대 5초 기다려 저장한다. 앱이 갑자기 죽으면 큐에 있던 기록은 잃는다.</li>
 * </ul>
 *
 * <p>Kafka를 거치지 않는 이유: 행동 로그와 달리 이 기록은 위험 점수 계산에 쓰지 않고, 잃어도 판매에 영향이 없다.
 * 로그인 기록({@code LoginAttemptLog})과 같은 방식으로 단순하게 두었다.
 *
 * <p>TIMEOUT: 이탈·입장 없이 대기 기록({@code queue:member}, {@code queue.entry_ttl_sec})이 만료된 진입은 사건이 없다.
 * {@link #markTimeouts()}가 주기적으로 "그 시간이 지났는데 결과가 없는 문서"에 TIMEOUT을 적는다.
 */
public class MongoQueueLogSink implements QueueLogSink, DisposableBean {
	private static final Logger log = LoggerFactory.getLogger(MongoQueueLogSink.class);

	static final String COLLECTION = "queue_log";
	static final int CAPACITY = 50_000;
	static final int BATCH = 500;
	private static final long WARN_INTERVAL_MS = 10_000;
	private static final long DEFAULT_RETENTION_DAYS = 30;

	private final MongoTemplate mongo;
	private final PolicyProvider policy;
	private final Clock clock;
	private final BlockingQueue<QueueLogEvent> queue = new ArrayBlockingQueue<>(CAPACITY);
	private final AtomicLong dropped = new AtomicLong();
	private final AtomicLong written = new AtomicLong();
	private final AtomicLong lastWarnAt = new AtomicLong();
	private final Thread worker;
	private volatile boolean running = true;

	public MongoQueueLogSink(MongoTemplate mongo, PolicyProvider policy, Clock clock) {
		this.mongo = mongo;
		this.policy = policy;
		this.clock = clock;
		this.worker = new Thread(this::loop, "queue-log");
		this.worker.setDaemon(true);
		this.worker.start();
	}

	/**
	 * 갱신(ADMITTED·LEFT)이 찾는 {@code ix_run_member}와 TIMEOUT 표시가 찾는 {@code ix_open_entered}. 운영 DB는 mongo-init.js가 처음 한 번만 돌아 새 인덱스가 붙지 않으므로 기동 때도 만든다
	 * (이미 있으면 아무 일도 없음). 실패해도 기동은 막지 않는다.
	 */
	public void ensureIndexes() {
		try {
			var ops = mongo.indexOps(COLLECTION);
			ops.createIndex(new Index().on("run_id", Sort.Direction.ASC).on("member_id", Sort.Direction.ASC)
					.named("ix_run_member"));
			ops.createIndex(new Index().on("left_reason", Sort.Direction.ASC).on("entered_at", Sort.Direction.ASC)
					.named("ix_open_entered"));
		} catch (RuntimeException e) {
			log.warn("queue_log 인덱스를 만들지 못함: {}", e.toString());
		}
	}

	@Override
	public void record(QueueLogEvent e) {
		if (!running || !queue.offer(e)) {
			onDropped();
		}
	}

	private void loop() {
		List<QueueLogEvent> batch = new ArrayList<>(BATCH);
		while (running || !queue.isEmpty()) {
			try {
				QueueLogEvent first = queue.poll(200, TimeUnit.MILLISECONDS);
				if (first == null) {
					continue;
				}
				batch.add(first);
				queue.drainTo(batch, BATCH - 1);
				flush(batch);
			} catch (InterruptedException ie) {
				Thread.currentThread().interrupt();
				return;
			} catch (RuntimeException ex) {
				log.error("queue_log 기록 {}건 저장 실패: {}", batch.size(), ex.toString());
			} finally {
				batch.clear();
			}
		}
	}

	/** 순서대로(ORDERED) 한 번에 보낸다. 패키지 공개는 테스트용. */
	void flush(List<QueueLogEvent> events) {
		if (events.isEmpty()) {
			return;
		}
		long retentionDays = retentionDays();
		BulkOperations ops = mongo.bulkOps(BulkOperations.BulkMode.ORDERED, COLLECTION);
		for (QueueLogEvent e : events) {
			switch (e.type()) {
				case ENTERED, REJECTED_DUPLICATE -> ops.insert(toDocument(e, retentionDays));
				case ADMITTED -> ops.updateOne(openEntry(e), new Update()
						.set("admitted_at", Date.from(e.at())).set("left_reason", "ADMITTED"));
				case LEFT -> ops.updateOne(openEntry(e), new Update()
						.set("left_at", Date.from(e.at())).set("left_reason", "LEFT"));
			}
		}
		ops.execute();
		written.addAndGet(events.size());
	}

	/** 진입 문서 (ENTERED는 결과가 비어 있고, REJECTED_DUPLICATE는 줄에 서지 못한 시도라 처음부터 결과가 있다) */
	static Document toDocument(QueueLogEvent e, long retentionDays) {
		return new Document()
				.append("member_id", e.memberId())
				.append("run_id", e.runId())
				.append("session_id", null) // 로그인 세션 연결은 아직 없음 (DB설계서 queue_log.session_id)
				.append("ticket_no", e.ticketNo())
				.append("entered_at", Date.from(e.at()))
				.append("expire_at", Date.from(e.at().plus(retentionDays, ChronoUnit.DAYS)))
				.append("risk_score", e.riskScore())
				.append("penalty_ms", e.penaltyMs())
				.append("initial_rank", e.initialRank())
				.append("adjusted_rank", e.adjustedRank())
				.append("admitted_at", null)
				.append("left_reason", e.type() == QueueLogEvent.Type.REJECTED_DUPLICATE ? "REJECTED_DUPLICATE" : null);
	}

	/**
	 * 아직 결과가 없는 그 회원의 진입. 회원당 동시에 서 있는 줄은 하나라(queue:member) 대상이 하나다.
	 * 입장한 뒤 좌석 화면에서 나가는 LEFT는 이미 ADMITTED라 걸리지 않는다 (입장 기록을 지우지 않음).
	 */
	static Query openEntry(QueueLogEvent e) {
		Criteria c = Criteria.where("run_id").is(e.runId()).and("member_id").is(e.memberId()).and("left_reason").is(null);
		if (e.ticketNo() != null) {
			c = c.and("ticket_no").is(e.ticketNo());
		}
		return new Query(c);
	}

	/**
	 * 결과 없이 대기 기록 만료 시간이 지난 진입을 TIMEOUT으로 표시한다. 같은 조건의 updateMany라 여러 서버가 동시에 돌려도 결과가 같다.
	 *
	 * @return 표시한 문서 수
	 */
	public long markTimeouts() {
		long ttlSec;
		try {
			ttlSec = policy.getLong(PolicyProvider.ENTRY_TTL_SEC);
		} catch (RuntimeException e) {
			ttlSec = 3600;
		}
		Instant cutoff = clock.instant().minusSeconds(ttlSec);
		Query q = new Query(Criteria.where("left_reason").is(null).and("entered_at").lt(Date.from(cutoff)));
		return mongo.updateMulti(q, new Update().set("left_reason", "TIMEOUT"), COLLECTION).getModifiedCount();
	}

	private long retentionDays() {
		try {
			return policy.getLong(PolicyProvider.LOG_RETENTION_DAYS);
		} catch (RuntimeException e) {
			return DEFAULT_RETENTION_DAYS; // 정책을 못 읽어도(Redis 장애) 기록은 남긴다. 값은 ERD 기본값
		}
	}

	private void onDropped() {
		long n = dropped.incrementAndGet();
		long now = System.currentTimeMillis();
		long last = lastWarnAt.get();
		if (now - last >= WARN_INTERVAL_MS && lastWarnAt.compareAndSet(last, now)) {
			log.warn("queue_log 기록 큐가 가득 차 버림 (누적 {}건). MongoDB 연결을 확인하세요", n);
		}
	}

	/** 지금까지 버린 기록 수 (모니터링·테스트용) */
	public long droppedCount() {
		return dropped.get();
	}

	/** 지금까지 저장한 기록 수 (모니터링·테스트용) */
	public long writtenCount() {
		return written.get();
	}

	/** 큐에 남은 기록 수 (테스트용) */
	public int pending() {
		return queue.size();
	}

	@Override
	public void destroy() throws InterruptedException {
		running = false;
		worker.join(5_000);
		if (!queue.isEmpty()) {
			log.warn("앱 종료: 저장하지 못한 queue_log {}건을 버림", queue.size());
		}
	}
}
