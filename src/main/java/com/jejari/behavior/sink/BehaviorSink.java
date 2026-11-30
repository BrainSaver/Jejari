package com.jejari.behavior.sink;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.bson.BsonType;
import org.bson.Document;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.annotation.KafkaListener;

import com.jejari.behavior.BehaviorEvent;
import com.jejari.behavior.sink.BehaviorDocuments.Parsed;
import com.jejari.risk.SubjectType;
import com.jejari.risk.batch.RiskDirtyQueue;
import com.jejari.risk.batch.RiskSubject;
import com.mongodb.MongoBulkWriteException;
import com.mongodb.MongoCommandException;
import com.mongodb.MongoWriteException;
import com.mongodb.bulk.BulkWriteError;
import com.mongodb.client.MongoCollection;
import com.mongodb.client.model.Filters;
import com.mongodb.client.model.IndexOptions;
import com.mongodb.client.model.Indexes;
import com.mongodb.client.model.InsertManyOptions;

import tools.jackson.databind.json.JsonMapper;

/**
 * 행동 로그 적재 컨슈머 (RISK-01). Kafka {@code jejari.behavior} → MongoDB {@code behavior_log}.
 *
 * <pre>
 * poll(최대 behavior.batch_size건) → 형식 검사(깨진 메시지는 건너뜀) → 속도 상한(SinkPacer) → ci_hash 붙이기 → interval_ms 계산
 *   → 회원↔기기 연결(member_device) → insertMany(ordered:false) → CI·기기를 위험 점수 재계산 대상(risk:dirty)으로 표시
 *   → 성공하면 오프셋 커밋
 * </pre>
 * <ul>
 *   <li><b>중복</b>: 재전달된 이벤트는 event_id 유니크 인덱스에 걸린다. 중복 키 오류(11000)만 있으면 성공으로 본다.</li>
 *   <li><b>MongoDB·Oracle·Redis 연결 장애</b>: 커밋하지 않고 5초마다 같은 묶음을 다시 시도 (무제한,
 *       {@link com.jejari.event.dlq.ConsumerRetry}). Kafka가 7일 보관하므로 그동안 잃지 않는다.</li>
 *   <li><b>그 밖의 실패</b>: 한 건씩 저장해 실패하는 메시지를 찾고, 그 메시지만 3번 다시 한 뒤 격리 보관한다
 *       (한 건이 파티션 전체를 막지 않게). 깨진 메시지는 검사에서 걸러 바로 보관한다.</li>
 *   <li><b>ci_hash</b>: 요청 경로에서 DB를 읽지 않으려고 여기서 member_id로 찾는다. 회원의 CI는 바뀌지 않으므로 캐시한다.</li>
 * </ul>
 */
public class BehaviorSink {
	private static final Logger log = LoggerFactory.getLogger(BehaviorSink.class);
	private static final int CI_CACHE_MAX = 200_000;

	private final MongoTemplate mongo;
	private final JdbcTemplate jdbc;
	private final JsonMapper json;
	private final BehaviorPolicy policy;
	private final RiskDirtyQueue riskDirty;
	private final IntervalTracker intervals = new IntervalTracker(200_000);
	private final Map<Long, String> ciCache = new ConcurrentHashMap<>();
	private volatile boolean indexesReady;
	// A-10 트래픽 관제 지표 (admin/traffic/PipelineMetrics). 형식 오류로 건너뛴 것은 커밋되어 다시 오지 않는 유실이라 따로 센다
	private final java.util.concurrent.atomic.AtomicLong skippedTotal = new java.util.concurrent.atomic.AtomicLong();
	private final java.util.concurrent.atomic.AtomicLong storedTotal = new java.util.concurrent.atomic.AtomicLong();

	private final SinkPacer pacer;

	public BehaviorSink(MongoTemplate mongo, JdbcTemplate jdbc, JsonMapper json, BehaviorPolicy policy,
			RiskDirtyQueue riskDirty) {
		this(mongo, jdbc, json, policy, riskDirty, new SinkPacer(0));
	}

	public BehaviorSink(MongoTemplate mongo, JdbcTemplate jdbc, JsonMapper json, BehaviorPolicy policy,
			RiskDirtyQueue riskDirty, SinkPacer pacer) {
		this.pacer = pacer;
		this.mongo = mongo;
		this.jdbc = jdbc;
		this.json = json;
		this.policy = policy;
		this.riskDirty = riskDirty;
	}

	@KafkaListener(id = "behavior-sink", topics = BehaviorEvent.TOPIC,
			containerFactory = BehaviorSinkConfig.CONTAINER_FACTORY,
			autoStartup = "${jejari.behavior.sink-enabled:true}")
	public void consume(List<ConsumerRecord<String, String>> records) {
		List<Parsed> parsed = new ArrayList<>(records.size());
		List<Integer> parsedAt = new ArrayList<>(records.size());   // parsed[k]가 묶음의 몇 번째인지
		List<Integer> malformedAt = new ArrayList<>();
		for (int i = 0; i < records.size(); i++) {
			Parsed p = BehaviorDocuments.parse(records.get(i).value(), json);
			if (p == null) {
				malformedAt.add(i);
				continue;
			}
			parsed.add(p);
			parsedAt.add(i);
		}
		if (!parsed.isEmpty()) {
			try {
				store(parsed);
			} catch (RuntimeException e) {
				isolateFailure(records, parsed, parsedAt, malformedAt, e);
			}
		}
		parkMalformed(records, malformedAt, records.size());
	}

	/**
	 * 묶음 저장이 실패했을 때 어디서부터 다시 할지 정해 {@code BatchListenerFailedException}으로 알린다. 그 앞까지 커밋되고 그 메시지부터
	 * 다시 받는다 ({@link com.jejari.event.dlq.ConsumerRetry}: 연결 장애는 5초마다 무제한, 그 밖은 3번 뒤 그 한 건만 보관).
	 * 예전에는 묶음 전체를 5초마다 무한 재시도해서, 계속 실패하는 메시지 하나가 파티션을 멈췄다.
	 *
	 * <ul>
	 *   <li>연결 장애: 첫 메시지부터 (전부 다시)</li>
	 *   <li>그 밖: 한 건씩 저장해 실패하는 메시지를 찾는다. 그 앞은 저장된다. 한 건씩은 다 되면 그냥 돌아간다 (이미 다 저장됨)</li>
	 * </ul>
	 */
	private void isolateFailure(List<ConsumerRecord<String, String>> records, List<Parsed> parsed, List<Integer> parsedAt,
			List<Integer> malformedAt, RuntimeException batchFailure) {
		if (parsed.size() == 1 || com.jejari.event.dlq.ConsumerRetry.isTransient(batchFailure)) {
			log.warn("행동 로그 {}건 적재 실패 → 이 묶음을 다시", parsed.size());
			retryFrom(records, malformedAt, parsedAt.get(0), batchFailure);
		}
		for (int k = 0; k < parsed.size(); k++) {
			try {
				store(List.of(parsed.get(k)));
			} catch (RuntimeException one) {
				log.warn("행동 로그 적재 실패: 묶음의 {}번째 메시지 → 이 메시지부터 다시", parsedAt.get(k));
				retryFrom(records, malformedAt, parsedAt.get(k), one);
			}
		}
		log.warn("행동 로그 묶음 적재는 실패했지만 한 건씩은 모두 저장됨", batchFailure);
	}

	private void retryFrom(List<ConsumerRecord<String, String>> records, List<Integer> malformedAt, int at,
			RuntimeException cause) {
		parkMalformed(records, malformedAt, at);
		throw new org.springframework.kafka.listener.BatchListenerFailedException("행동 로그 적재 실패", cause, at);
	}

	/**
	 * 형식이 깨진 메시지 중 위치가 {@code before}보다 앞인 것을 격리 보관함(jejari.behavior.DLT)에 옮긴다 — 형식을 고친 뒤 다시 넣을 수 있게.
	 * 실패 위치 뒤의 것은 다시 받으므로 그때 옮긴다 (같은 메시지를 두 번 보관하지 않게).
	 */
	private void parkMalformed(List<ConsumerRecord<String, String>> records, List<Integer> malformedAt, int before) {
		int skipped = 0;
		for (int i : malformedAt) {
			if (i >= before) {
				break;
			}
			skipped++;
			if (deadLetters != null) {
				deadLetters.park(BehaviorSinkConfig.GROUP_ID, records.get(i), com.jejari.event.dlq.DeadLetters.MALFORMED, null);
			}
		}
		if (skipped > 0) {
			skippedTotal.addAndGet(skipped);
			// 값은 남기지 않는다 (누가 넣었는지 모르는 데이터)
			log.warn("행동 로그 형식 오류 {}건을 건너뜀 (토픽 {})", skipped, BehaviorEvent.TOPIC);
		}
	}

	/** 형식 검사를 통과한 이벤트를 저장한다. 실패하면 예외 (두 번 해도 같다: event_id 중복 무시·MERGE·SADD) */
	void store(List<Parsed> parsed) {
		try {
			pacer.acquire(parsed.size()); // 밀린 것을 따라잡을 때 CPU를 다 쓰지 않게 (SinkPacer)
		} catch (InterruptedException e) {
			Thread.currentThread().interrupt();
			throw new IllegalStateException("행동 로그 적재 대기 중 중단 (이 묶음은 다시 처리)", e);
		}
		ensureIndexes();
		Map<Long, String> ci = ciHashes(parsed);
		long retention = policy.retentionDays();
		IntervalTracker.Batch batch = intervals.batch();
		List<Document> docs = new ArrayList<>(parsed.size());
		for (Parsed p : parsed) {
			BehaviorEvent e = p.event();
			String sessionKey = e.sessionId() != null ? e.sessionId() : e.deviceHash();
			docs.add(BehaviorDocuments.toDocument(p, e.memberId() == null ? null : ci.get(e.memberId()),
					batch.next(sessionKey, p.ts()), retention));
		}
		recordDevices(docs); // Mongo 저장보다 먼저: 이벤트가 보일 때는 연결도 이미 있게 (MERGE라 재시도해도 같음)
		insert(docs);
		storedTotal.addAndGet(docs.size());
		markRiskSubjects(docs);
		batch.commit(); // 저장에 성공한 뒤에만 (재시도 때 간격이 0으로 바뀌지 않게)
	}

	/**
	 * 중복 방지 유니크 인덱스와 보관 기간 TTL 인덱스를 보장한다. mongo-init.js는 볼륨을 처음 만들 때만 돌아서,
	 * 그 뒤에 추가된 인덱스는 기존 볼륨에 없다 (실제로 event_id 인덱스가 빠져 중복이 저장됐음).
	 * createIndex는 이미 있으면 아무 일도 안 한다. 실패하면(Mongo 장애) 다음 묶음에서 다시 시도한다.
	 */
	private void ensureIndexes() {
		if (indexesReady) {
			return;
		}
		MongoCollection<Document> c = mongo.getCollection("behavior_log");
		boolean ok = createIndex(c, "ux_event_id", () -> c.createIndex(Indexes.ascending("event_id"),
				new IndexOptions().name("ux_event_id").unique(true)
						.partialFilterExpression(Filters.type("event_id", BsonType.STRING))));
		ok &= createIndex(c, "ttl_expire_at", () -> c.createIndex(Indexes.ascending("expire_at"),
				new IndexOptions().name("ttl_expire_at").expireAfter(0L, TimeUnit.SECONDS)));
		indexesReady = true;
		if (ok) {
			log.info("behavior_log 인덱스 확인 완료 (ux_event_id, ttl_expire_at)");
		}
	}

	/**
	 * 인덱스를 만들 수 없는 상태(이미 중복 문서가 있음, 같은 이름·다른 옵션)는 적재를 멈추지 않고 오류만 남긴다.
	 * 그 외(연결 실패 등)는 예외 → 이 묶음을 다시 시도.
	 */
	private static boolean createIndex(MongoCollection<Document> c, String name, Runnable create) {
		try {
			create.run();
			return true;
		} catch (MongoCommandException | MongoWriteException e) {
			log.error("behavior_log 인덱스 {}를 만들지 못함 (code {}). 중복 문서나 같은 이름의 다른 인덱스를 정리해야 합니다. "
					+ "적재는 계속하지만 그동안 중복 방지·보관 기간 삭제가 안 될 수 있습니다", name,
					e instanceof MongoCommandException ce ? ce.getErrorCode() : ((MongoWriteException) e).getCode());
			return false;
		}
	}

	/**
	 * 저장한 이벤트의 CI·기기를 위험 점수 재계산 대상으로 표시한다 (RISK-02 1분 배치가 읽음).
	 * 실패하면 예외 → 이 묶음을 다시 처리한다 (저장은 event_id 중복으로 무시됨). 표시를 잃으면 그 대상의 점수가
	 * 다음 활동 전까지 안 바뀌므로, 로그를 남기고 넘어가지 않는다.
	 */
	private void markRiskSubjects(List<Document> docs) {
		Set<RiskSubject> subjects = new LinkedHashSet<>();
		for (Document d : docs) {
			RiskSubject ci = RiskSubject.ofNullable(SubjectType.CI, d.getString("ci_hash"));
			RiskSubject device = RiskSubject.ofNullable(SubjectType.DEVICE, d.getString("device_hash"));
			if (ci != null) {
				subjects.add(ci);
			}
			if (device != null) {
				subjects.add(device);
			}
		}
		riskDirty.markAll(subjects);
	}

	/** 회원당 기록하는 기기 수 상한 (대기열 회원 조회 상한 100보다 훨씬 아래) */
	static final int MAX_DEVICES_PER_MEMBER = 20;

	/**
	 * 회원 ↔ 기기 연결(member_device)을 기록한다. 기기 단위 위험 점수의 "연결 계정 수"와, 대기열이 회원의 기기 점수를
	 * 읽는 경로(OracleMemberIdentityPort)가 이 표를 본다. 비어 있으면 기기 점수가 대기열 패널티에 반영되지 않는다.
	 *
	 * <ul>
	 *   <li>없는 회원 ID(토픽에 누가 넣은 값)는 원천 쿼리가 비어 아무 일도 하지 않는다 (FK 오류로 적재가 멈추지 않게).</li>
	 *   <li>회원당 {@value #MAX_DEVICES_PER_MEMBER}개까지만 새로 넣는다 (기기 ID를 바꿔 가며 표를 부풀리는 것 방지).
	 *       이미 있는 쌍은 last_seen_at만 늘린다.</li>
	 *   <li>실패하면 예외 → 이 묶음을 다시 처리 (MERGE라 두 번 해도 같다).</li>
	 * </ul>
	 */
	private void recordDevices(List<Document> docs) {
		Map<String, Object[]> pairs = new HashMap<>(); // "member|device" → {device, member, firstTs, lastTs}
		for (Document d : docs) {
			Object m = d.get("member_id");
			String device = d.getString("device_hash");
			java.util.Date ts = d.getDate("ts");
			if (!(m instanceof Number) || device == null || ts == null) {
				continue;
			}
			long memberId = ((Number) m).longValue();
			Object[] cur = pairs.computeIfAbsent(memberId + "|" + device, k -> new Object[] {device, memberId, ts, ts});
			if (ts.before((java.util.Date) cur[2])) cur[2] = ts;
			if (ts.after((java.util.Date) cur[3])) cur[3] = ts;
		}
		if (pairs.isEmpty()) {
			return;
		}
		List<Object[]> args = new ArrayList<>();
		for (Object[] p : pairs.values()) {
			java.sql.Timestamp first = new java.sql.Timestamp(((java.util.Date) p[2]).getTime());
			java.sql.Timestamp last = new java.sql.Timestamp(((java.util.Date) p[3]).getTime());
			args.add(new Object[] {p[0], first, last, p[1], p[1], MAX_DEVICES_PER_MEMBER, p[0]}); // SQL 자리표시자 순서
		}
		jdbc.batchUpdate("""
				MERGE INTO member_device t
				USING (SELECT ? device_hash, m.member_id, ? first_ts, ? last_ts FROM member m
				        WHERE m.member_id = ?
				          AND ((SELECT COUNT(*) FROM member_device x WHERE x.member_id = ?) < ?
				               OR EXISTS (SELECT 1 FROM member_device y WHERE y.member_id = m.member_id AND y.device_hash = ?))) s
				   ON (t.device_hash = s.device_hash AND t.member_id = s.member_id)
				 WHEN MATCHED THEN UPDATE SET t.last_seen_at = GREATEST(NVL(t.last_seen_at, s.last_ts), s.last_ts),
				                              t.updated_at = SYSTIMESTAMP
				 WHEN NOT MATCHED THEN INSERT (device_hash, member_id, first_seen_at, last_seen_at)
				      VALUES (s.device_hash, s.member_id, s.first_ts, s.last_ts)""",
				args);
	}


	private com.jejari.event.dlq.DeadLetters deadLetters;   // 없으면(단위 시험) 예전처럼 건너뛰기만

	@org.springframework.beans.factory.annotation.Autowired(required = false)
	void setDeadLetters(com.jejari.event.dlq.DeadLetters deadLetters) {
		this.deadLetters = deadLetters;
	}

	/** 형식 검사에서 건너뛴 누적 건수 */
	public long skippedCount() {
		return skippedTotal.get();
	}

	/** MongoDB 저장에 성공한 누적 건수 (재전달 중복 포함) */
	public long storedCount() {
		return storedTotal.get();
	}

	void insert(List<Document> docs) {
		try {
			mongo.getCollection("behavior_log").insertMany(docs, new InsertManyOptions().ordered(false));
		} catch (MongoBulkWriteException e) {
			List<BulkWriteError> errors = e.getWriteErrors();
			boolean onlyDuplicates = e.getWriteConcernError() == null && !errors.isEmpty()
					&& errors.stream().allMatch(w -> w.getCode() == 11000);
			if (!onlyDuplicates) {
				throw e; // 다시 시도
			}
			log.debug("행동 로그 중복 {}건 무시 (재전달)", errors.size());
		}
	}

	/** member_id → ci_hash. 캐시에 없는 것만 한 번에 조회 */
	private Map<Long, String> ciHashes(List<Parsed> parsed) {
		Set<Long> missing = new LinkedHashSet<>();
		for (Parsed p : parsed) {
			Long id = p.event().memberId();
			if (id != null && !ciCache.containsKey(id)) {
				missing.add(id);
			}
		}
		if (!missing.isEmpty()) {
			if (ciCache.size() > CI_CACHE_MAX) {
				ciCache.clear(); // 단순하게 비운다 (다시 채우는 비용은 묶음당 쿼리 1번)
			}
			String in = String.join(",", Collections.nCopies(missing.size(), "?"));
			jdbc.query("SELECT member_id, ci_hash FROM member WHERE member_id IN (" + in + ")",
					rs -> {
						ciCache.put(rs.getLong(1), rs.getString(2));
					}, missing.toArray());
		}
		Map<Long, String> out = new HashMap<>();
		for (Parsed p : parsed) {
			Long id = p.event().memberId();
			if (id != null && ciCache.containsKey(id)) {
				out.put(id, ciCache.get(id));
			}
		}
		return out;
	}
}
