package com.jejari.queue.log;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.List;

import org.bson.Document;
import org.springframework.data.domain.Sort;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.stereotype.Component;

import com.jejari.queue.domain.PolicyProvider;

/**
 * 관리자 "대기열 다시 보기"가 읽는 queue_log. 운행 하나의 최근 진입을 시간순으로 돌려준다.
 *
 * <p>수만 건이 오갈 수 있어 객체 대신 배열 한 줄로 보낸다 ({@link Timeline#COLUMNS}). 시각은 {@code t0}(첫 진입) 기준 ms.
 * 화면이 이 배열만으로 "시각 t에 줄에 누가 몇 번째로 서 있었나"를 다시 계산한다 (Redis 정렬 점수 = 진입 시각 + penalty_ms).
 */
@Component
public class QueueLogReader {

	static final int DEFAULT_LIMIT = 20_000;
	static final int MAX_LIMIT = 50_000;

	private final MongoTemplate mongo;
	private final PolicyProvider policy;

	public QueueLogReader(MongoTemplate mongo, PolicyProvider queuePolicyProvider) {
		this.mongo = mongo;
		this.policy = queuePolicyProvider;
	}

	/**
	 * @param t0       첫 진입 시각(epoch ms). 진입이 없으면 0
	 * @param asOf     서버가 읽은 시각(epoch ms). 결과가 없는 진입은 이 시각까지 줄에 있는 것으로 그린다
	 * @param rows     [entered, penaltyMs, riskScore, initialRank, adjustedRank, admitted, left, reason, memberId, ticketNo]
	 *                 entered·admitted·left는 t0 기준 ms(없으면 null). reason: W 대기 중 / A 입장 / L 이탈 / T 시간 초과 / R 중복 거절
	 */
	public record Timeline(long runId, long t0, long asOf, long entryTtlSec, int limit, boolean truncated, List<Object[]> rows) {
		public static final List<String> COLUMNS = List.of("entered", "penaltyMs", "riskScore", "initialRank", "adjustedRank",
				"admitted", "left", "reason", "memberId", "ticketNo");

		public List<String> columns() {
			return COLUMNS;
		}
	}

	public Timeline timeline(long runId, Integer limit, long asOfMs) {
		int n = limit == null ? DEFAULT_LIMIT : Math.max(1, Math.min(MAX_LIMIT, limit));
		Query q = new Query(Criteria.where("run_id").is(runId))
				.with(Sort.by(Sort.Direction.DESC, "entered_at"))
				.limit(n + 1);
		q.fields().include("member_id", "ticket_no", "entered_at", "risk_score", "penalty_ms", "initial_rank", "adjusted_rank",
				"admitted_at", "left_at", "left_reason").exclude("_id");
		List<Document> docs = mongo.find(q, Document.class, MongoQueueLogSink.COLLECTION);
		boolean truncated = docs.size() > n;
		if (truncated) {
			docs = docs.subList(0, n);
		}
		docs = new ArrayList<>(docs);
		Collections.reverse(docs); // 오래된 것부터 (최근 n건 안에서)

		long t0 = docs.isEmpty() ? 0 : ms(docs.get(0).getDate("entered_at"));
		List<Object[]> rows = new ArrayList<>(docs.size());
		for (Document d : docs) {
			Long entered = ms(d.getDate("entered_at"));
			if (entered == null) {
				continue;
			}
			rows.add(new Object[] {
					entered - t0,
					num(d.get("penalty_ms")),
					d.get("risk_score") instanceof Number r ? r.doubleValue() : null,
					num(d.get("initial_rank")),
					num(d.get("adjusted_rank")),
					off(d.getDate("admitted_at"), t0),
					off(d.getDate("left_at"), t0),
					reason(d.getString("left_reason")),
					num(d.get("member_id")),
					num(d.get("ticket_no")) });
		}
		long ttl;
		try {
			ttl = policy.getLong(PolicyProvider.ENTRY_TTL_SEC);
		} catch (RuntimeException e) {
			ttl = 3600;
		}
		return new Timeline(runId, t0, asOfMs, ttl, n, truncated, rows);
	}

	static String reason(String leftReason) {
		if (leftReason == null) {
			return "W";
		}
		return switch (leftReason) {
			case "ADMITTED" -> "A";
			case "LEFT" -> "L";
			case "TIMEOUT" -> "T";
			case "REJECTED_DUPLICATE" -> "R";
			default -> "W";
		};
	}

	private static Long ms(Date d) {
		return d == null ? null : d.getTime();
	}

	private static Long off(Date d, long t0) {
		return d == null ? null : d.getTime() - t0;
	}

	private static Long num(Object o) {
		return o instanceof Number n ? n.longValue() : null;
	}
}
