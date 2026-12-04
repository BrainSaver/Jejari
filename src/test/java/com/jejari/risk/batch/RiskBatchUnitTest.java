package com.jejari.risk.batch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.util.Date;
import java.util.List;

import org.bson.Document;
import org.junit.jupiter.api.Test;

import com.jejari.risk.PreviousScore;
import com.jejari.risk.RiskEngine;
import com.jejari.risk.RiskPolicy;
import com.jejari.risk.RiskResult;
import com.jejari.risk.RiskRule;
import com.jejari.risk.RiskSignals;
import com.jejari.risk.SignalCollector;
import com.jejari.risk.SubjectType;
import com.jejari.risk.batch.RiskInputReader.StoredScore;

/** 배치의 순수 로직: 대상 형식, 저장 판단(감쇠 멈춤 방지), 행동 로그 문서 → 신호 */
class RiskBatchUnitTest {

	static final String H = "a".repeat(64);
	static final Instant NOW = Instant.parse("2026-11-17T03:00:00Z");
	static final Duration DAY = Duration.ofDays(1);
	final RiskEngine engine = new RiskEngine(RiskPolicy.defaults());

	// ---- 대상 형식

	@Test
	void 대상은_유형과_64자_해시로만_만든다() {
		RiskSubject s = new RiskSubject(SubjectType.CI, H);
		assertThat(RiskSubject.parse(s.member())).isEqualTo(s);
		assertThat(RiskSubject.parse("CI:01012345678")).isNull(); // 원문 전화번호
		assertThat(RiskSubject.parse("ADMIN:" + H)).isNull();
		assertThat(RiskSubject.parse("CI:" + H.toUpperCase())).isNull();
		assertThat(RiskSubject.parse("CI:" + H + "*")).isNull();
		assertThat(RiskSubject.parse(null)).isNull();
		assertThat(RiskSubject.ofNullable(SubjectType.DEVICE, null)).isNull();
		assertThatThrownBy(() -> new RiskSubject(SubjectType.CI, "x")).isInstanceOf(IllegalArgumentException.class);
	}

	// ---- 저장 판단

	RiskResult score(long fastClicks, PreviousScore prev, Instant at) {
		SignalCollector c = new SignalCollector(engine.policy(), SubjectType.CI, H, at.minus(DAY));
		for (int i = 0; i < fastClicks; i++) {
			c.interval(50);
		}
		return engine.score(c.build(), prev, at);
	}

	StoredScore stored(RiskResult r) {
		return new StoredScore(new PreviousScore(r.finalScore(), r.calculatedAt(), PreviousScore.ReviewStatus.NONE, null),
				r.ruleScore(), r.reasonsJson());
	}

	@Test
	void 처음_보는_대상이_0점이면_저장하지_않는다() {
		assertThat(RiskScoreBatch.shouldWrite(null, score(0, null, NOW), DAY)).isFalse();
		assertThat(RiskScoreBatch.shouldWrite(null, score(25, null, NOW), DAY)).isTrue();
	}

	@Test
	void 값과_근거가_그대로면_저장하지_않는다() {
		RiskResult first = score(25, null, NOW);
		RiskResult again = score(25, stored(first).previous(), NOW.plusSeconds(60));
		assertThat(RiskScoreBatch.shouldWrite(stored(first), again, DAY)).isFalse();
	}

	@Test
	void 새_증거로_점수가_오르면_바로_저장한다() {
		RiskResult first = score(25, null, NOW);
		RiskResult more = score(70, stored(first).previous(), NOW.plusSeconds(60));
		assertThat(more.finalScore()).isGreaterThan(first.finalScore());
		assertThat(RiskScoreBatch.shouldWrite(stored(first), more, DAY)).isTrue();
	}

	@Test
	void 매분_저장했다면_감쇠가_멈춘다_그래서_1점_내려갈_때까지_기다린다() {
		// 80점이 기록된 뒤 신호가 없어진 대상을 1분마다 다시 계산
		PreviousScore p80 = new PreviousScore(new BigDecimal("80.00"), NOW, PreviousScore.ReviewStatus.NONE, null);
		StoredScore s80 = new StoredScore(p80, new BigDecimal("80.00"), "[]");

		// 반례: 매분 "저장"(기준 시각을 옮김)하면 반올림 때문에 하루가 지나도 80.00 그대로
		PreviousScore naive = p80;
		for (int m = 1; m <= 24 * 60; m++) {
			RiskResult r = score(0, naive, NOW.plusSeconds(60L * m));
			naive = new PreviousScore(r.finalScore(), r.calculatedAt(), PreviousScore.ReviewStatus.NONE, null);
		}
		assertThat(naive.finalScore()).isEqualByComparingTo("80.00");

		// shouldWrite를 따르면: 1분 뒤에는 저장 안 함, 기준 시각이 남아 하루 뒤엔 실제로 내려감
		RiskResult oneMin = score(0, p80, NOW.plusSeconds(60));
		assertThat(RiskScoreBatch.shouldWrite(s80, oneMin, DAY)).isFalse();
		RiskResult oneDay = score(0, p80, NOW.plus(DAY));
		assertThat(oneDay.finalScore()).isLessThan(new BigDecimal("79"));
		assertThat(RiskScoreBatch.shouldWrite(s80, oneDay, DAY)).isTrue();
	}

	@Test
	void 감쇠가_1점_미만이어도_하루가_지나면_저장한다() {
		PreviousScore p = new PreviousScore(new BigDecimal("10.00"), NOW, PreviousScore.ReviewStatus.NONE, null);
		StoredScore s = new StoredScore(p, BigDecimal.ZERO, "[]");
		RiskResult halfDay = score(0, p, NOW.plus(Duration.ofHours(12)));
		RiskResult day = score(0, p, NOW.plus(DAY));
		assertThat(p.finalScore().subtract(day.finalScore())).isLessThan(BigDecimal.ONE);
		assertThat(RiskScoreBatch.shouldWrite(s, halfDay, DAY)).isFalse();
		assertThat(RiskScoreBatch.shouldWrite(s, day, DAY)).isTrue();
	}

	@Test
	void 감쇠_중에도_더_높은_새_증거가_오면_저장한다() {
		PreviousScore p = new PreviousScore(new BigDecimal("30.00"), NOW, PreviousScore.ReviewStatus.NONE, null);
		StoredScore s = new StoredScore(p, new BigDecimal("30.00"), "[]");
		RiskResult r = score(70, p, NOW.plusSeconds(60)); // FAST_CLICK HIGH 35점
		assertThat(RiskScoreBatch.shouldWrite(s, r, DAY)).isTrue();
	}

	@Test
	void 감쇠가_점수를_지배하면_예전_근거를_그대로_둔다() {
		String old = "[{\"rule\":\"FAST_CLICK\",\"observed\":23,\"threshold\":20,\"points\":35,\"severity\":\"HIGH\"}]";
		PreviousScore p = new PreviousScore(new BigDecimal("91.00"), NOW, PreviousScore.ReviewStatus.PENDING, null);
		StoredScore s = new StoredScore(p, new BigDecimal("91.00"), old);
		RiskResult dayLater = score(0, p, NOW.plus(DAY)); // 행동 로그가 집계 기간 밖 → 새 근거 없음, 점수는 감쇠로 남음
		assertThat(dayLater.reasons()).isEmpty();
		assertThat(RiskScoreBatch.keptReasons(s, dayLater)).isEqualTo(old);
	}

	@Test
	void 새_증거가_점수를_지배하면_새_근거를_쓴다() {
		PreviousScore p = new PreviousScore(new BigDecimal("30.00"), NOW, PreviousScore.ReviewStatus.NONE, null);
		StoredScore s = new StoredScore(p, new BigDecimal("30.00"), "[{\"rule\":\"NEW_ACCOUNT\"}]");
		RiskResult r = score(70, p, NOW.plusSeconds(60));
		assertThat(RiskScoreBatch.keptReasons(s, r)).isEqualTo(r.reasonsJson());
		assertThat(RiskScoreBatch.keptReasons(null, r)).isEqualTo(r.reasonsJson());
	}

	@Test
	void 예전_근거도_비어_있으면_새_근거를_쓴다() {
		PreviousScore p = new PreviousScore(new BigDecimal("80.00"), NOW, PreviousScore.ReviewStatus.NONE, null);
		RiskResult r = score(0, p, NOW.plus(DAY));
		assertThat(RiskScoreBatch.keptReasons(new StoredScore(p, BigDecimal.ZERO, "[]"), r)).isEqualTo("[]");
		assertThat(RiskScoreBatch.keptReasons(new StoredScore(p, BigDecimal.ZERO, null), r)).isEqualTo("[]");
	}

	// ---- 행동 로그 문서 → 신호

	Document doc(String type, long memberId, Instant ts, Integer interval, int status, List<Long> seats) {
		Document d = new Document("event_type", type).append("member_id", memberId).append("ts", Date.from(ts))
				.append("interval_ms", interval).append("response_status", status);
		if (seats != null) {
			d.append("meta", new Document("seatIds", seats));
		}
		return d;
	}

	RiskSignals collect(List<Document> docs) {
		SignalCollector c = new SignalCollector(engine.policy(), SubjectType.CI, H, NOW.minus(DAY));
		docs.forEach(d -> RiskInputReader.apply(c, d));
		return c.build();
	}

	@Test
	void 같은_좌석_409는_좌석별로_세고_성공은_세지_않는다() {
		RiskSignals s = collect(List.of(
				doc("SEAT_HOLD", 1, NOW, 50, 409, List.of(7L, 8L)),
				doc("SEAT_HOLD", 1, NOW.plusMillis(100), 50, 409, List.of(7L)),
				doc("SEAT_HOLD", 1, NOW.plusMillis(200), 50, 201, List.of(7L))));
		assertThat(s.maxSameSeatFailures()).isEqualTo(2);
		assertThat(s.fastIntervalCount()).isEqualTo(3);
	}

	@Test
	void 여러_계정이_짧은_시간에_선점하면_동시_계정으로_센다() {
		RiskSignals s = collect(List.of(
				doc("SEAT_HOLD", 1, NOW, null, 201, null),
				doc("SEAT_HOLD", 2, NOW.plusSeconds(10), null, 201, null),
				doc("SEAT_HOLD", 3, NOW.plusSeconds(20), null, 201, null),
				doc("VIEW_SEAT", 4, NOW.plusSeconds(21), null, 200, null))); // 조회는 선점이 아님
		assertThat(s.maxSyncAccounts()).isEqualTo(3);
		RiskResult r = engine.score(s, null, NOW);
		assertThat(r.reasons()).anyMatch(x -> x.rule() == RiskRule.MULTI_ACCOUNT_SYNC);
	}

	@Test
	void 필드가_비거나_이상해도_멈추지_않는다() {
		Document weird = new Document("event_type", "SEAT_HOLD").append("response_status", 409)
				.append("meta", new Document("seatIds", List.of("x", 3L)));
		RiskSignals s = collect(List.of(weird, new Document()));
		assertThat(s.maxSameSeatFailures()).isEqualTo(1);
		assertThat(s.intervalCount()).isZero();
	}

	// ---- RISK-04 케이스 조건

	@Test
	void 케이스는_새_증거일_때만_연다() {
		RiskPolicy p = engine.policy();
		assertThat(SuspiciousCaseOpener.triggerOf(score(25, null, NOW), p)).isEqualTo("RULE"); // FAST_CLICK = 마커
		assertThat(SuspiciousCaseOpener.triggerOf(score(0, null, NOW), p)).isNull();

		// 이전 90점이 감쇠 중이고 이번 증거는 25점: 감쇠가 지배 → 열지 않음 (닫힌 케이스가 매번 다시 열리는 것 방지)
		PreviousScore p90 = new PreviousScore(new BigDecimal("90.00"), NOW, PreviousScore.ReviewStatus.NONE, null);
		RiskResult decaying = score(25, p90, NOW.plus(DAY));
		assertThat(decaying.openCase()).isTrue(); // 엔진은 80 이상이라 열라고 하지만
		assertThat(SuspiciousCaseOpener.triggerOf(decaying, p)).isNull();
	}

	@Test
	void 보조_신호만으로_80점을_넘으면_점수_기준으로_연다() {
		SignalCollector c = new SignalCollector(engine.policy(), SubjectType.CI, H, NOW.minus(DAY));
		for (int i = 0; i < 6; i++) {
			c.purchase(10); // 누적 60매 → BULK HIGH 20
			c.userCancel(120, 60); // 출발 직전 6건 → LAST_MINUTE HIGH 15, 취소 비율 100% → 20
		}
		c.linkedAccounts(5).oldestAccountCreatedAt(NOW.minus(Duration.ofDays(1)), NOW); // 20 + 신규 5 → 합 80
		// REGULAR_INTERVAL은 v24부터 마커 규칙이라 여기 넣지 않는다 (보조 신호만으로 80점)
		RiskResult r = engine.score(c.build(), null, NOW);
		assertThat(r.markerReasons()).isEmpty();
		assertThat(r.ruleScore()).isGreaterThanOrEqualTo(new BigDecimal("80"));
		assertThat(SuspiciousCaseOpener.triggerOf(r, engine.policy())).isEqualTo("RISK_THRESHOLD");
	}

	@Test
	void 설명은_200바이트를_넘지_않게_글자_단위로_자른다() {
		String longKo = "가".repeat(100); // 300바이트
		String cut = SuspiciousCaseOpener.cut(longKo);
		assertThat(cut.getBytes(java.nio.charset.StandardCharsets.UTF_8).length).isLessThanOrEqualTo(200);
		assertThat(cut).endsWith("…").startsWith("가가");
		assertThat(SuspiciousCaseOpener.cut("짧은 설명")).isEqualTo("짧은 설명");
		String emoji = "😀".repeat(60); // 4바이트 문자: 반쪽(서로게이트)만 남지 않게
		assertThat(SuspiciousCaseOpener.cut(emoji).codePoints().filter(cp -> cp == 0xFFFD).count()).isZero();
		assertThat(SuspiciousCaseOpener.cut(emoji).getBytes(java.nio.charset.StandardCharsets.UTF_8).length)
				.isLessThanOrEqualTo(200);
	}

	@Test
	void 녹화의_마우스_클릭만_궤적_규칙에_쓴다() {
		List<List<int[]>> paths = new java.util.ArrayList<>();
		List<com.jejari.risk.MouseMotion.Click> clicks = new java.util.ArrayList<>();
		RiskInputReader.readMouse(new Document("type", "CLICK").append("x", 10).append("y", 20).append("pointer", "m"),
				paths, clicks);
		RiskInputReader.readMouse(new Document("type", "CLICK").append("x", 30).append("y", 40).append("pointer", "t"),
				paths, clicks); // 휴대폰 탭
		RiskInputReader.readMouse(new Document("type", "CLICK").append("x", 50).append("y", 60), paths, clicks); // 장치 모름
		RiskInputReader.readMouse(new Document("type", "CLICK").append("pointer", "m"), paths, clicks); // 좌표 없음
		RiskInputReader.readMouse(new Document("type", "MOUSE_PATH").append("path",
				List.of(List.of(0, 10, 20), List.of(150, 300, 400), List.of(1), "x")), paths, clicks);
		assertThat(clicks).containsExactly(new com.jejari.risk.MouseMotion.Click(10, 20));
		assertThat(paths).hasSize(1);
		assertThat(paths.get(0)).hasSize(2); // 이상한 점 둘은 버림
	}

	@Test
	void 행동_로그에서_사람_조회와_대기열_진입과_선점_세션을_모은다() {
		RiskPolicy policy = RiskPolicy.defaults();
		String h = "cd".repeat(32);
		SignalCollector c = new SignalCollector(policy, SubjectType.CI, h, Instant.EPOCH);
		Date t = new Date();
		RiskInputReader.apply(c, new Document("event_type", "VIEW_TRAIN").append("meta", new Document("auto", true)));
		RiskInputReader.apply(c, new Document("event_type", "QUEUE_ENTER"));
		RiskInputReader.apply(c, new Document("event_type", "SEAT_HOLD").append("ts", t).append("member_id", 1L)
				.append("session_id", "s-1"));
		RiskInputReader.apply(c, new Document("event_type", "SEAT_HOLD").append("ts", t).append("member_id", 1L)); // 세션 없음
		assertThat(c.build().queueWithoutSearch()).isTrue(); // 자동 조회만 있으면 사람이 찾은 게 아니다
		assertThat(c.holdSessions()).containsOnlyKeys("s-1");

		RiskInputReader.apply(c, new Document("event_type", "VIEW_TRAIN"));
		assertThat(c.build().queueWithoutSearch()).isFalse();
	}

	@Test
	void 좌석표에서_선점_선점에서_결제가_사람보다_빠르면_센다_세션마다_자동_새로고침_제외() {
		SignalCollector c = new SignalCollector(RiskPolicy.defaults(), SubjectType.CI, "cd".repeat(32), Instant.EPOCH);
		long t = 1_800_000_000_000L;
		java.util.function.BiFunction<String, Long, Document> ev = (type, ms) -> new Document("event_type", type)
				.append("ts", new Date(ms)).append("member_id", 1L).append("session_id", "s-1");
		// 봇: 좌석표 → 0.05초 뒤 선점 → 0.09초 뒤 결제 = 2번
		RiskInputReader.apply(c, ev.apply("VIEW_SEAT", t));
		RiskInputReader.apply(c, ev.apply("SEAT_HOLD", t + 50));
		RiskInputReader.apply(c, ev.apply("PAY", t + 140));
		assertThat(c.build().inhumanSteps()).isEqualTo(2);

		SignalCollector human = new SignalCollector(RiskPolicy.defaults(), SubjectType.CI, "cd".repeat(32), Instant.EPOCH);
		// 사람: 좌석표 → 3초 뒤 선점 → 3초 뒤 결제. 그 사이 좌석을 놓쳐 자동 새로고침(auto)이 선점 0.1초 전에 붙어도 세지 않음
		RiskInputReader.apply(human, ev.apply("VIEW_SEAT", t));
		RiskInputReader.apply(human, ev.apply("VIEW_SEAT", t + 2_900).append("meta", new Document("auto", true)));
		RiskInputReader.apply(human, ev.apply("SEAT_HOLD", t + 3_000));
		RiskInputReader.apply(human, ev.apply("PAY", t + 6_000));
		// 다른 세션의 좌석표와는 잇지 않는다 (같은 명의 두 계정이 따로 움직임)
		RiskInputReader.apply(human, new Document("event_type", "VIEW_SEAT").append("ts", new Date(t + 6_000))
				.append("session_id", "s-2"));
		RiskInputReader.apply(human, ev.apply("SEAT_HOLD", t + 6_100));
		assertThat(human.build().inhumanSteps()).isZero();
	}

	@Test
	void 케이스_마커_코드는_DB_CHECK가_받아_주는_것만() {
		assertThat(MarkerCodes.parse("rule_code IN ('FAST_CLICK', 'SAME_SEAT_RETRY', 'LINEAR_MOUSE')"))
				.containsExactly("FAST_CLICK", "SAME_SEAT_RETRY", "LINEAR_MOUSE");
		RiskEngine engine = new RiskEngine(RiskPolicy.defaults());
		RiskSignals s = new RiskSignals(SubjectType.CI, "cd".repeat(32), Instant.EPOCH, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
				null, 0, 0, null, 0, 0, 0, false, 3);
		RiskResult r = engine.score(s, null, Instant.now());
		assertThat(SuspiciousCaseOpener.triggerOf(r, engine.policy())).isEqualTo("RULE");
		// ERD 패치 전: INHUMAN_STEP이 CHECK에 없으면 마커가 빠지고, 다른 마커도 80점도 없으니 케이스 없음 (점수는 저장)
		assertThat(SuspiciousCaseOpener.triggerOf(r, engine.policy(), List.of())).isNull();
	}

	@Test
	void 단계_속도는_응답을_받은_뒤부터_잰다_서버가_느려도_봇은_봇() {
		long t = 1_800_000_000_000L;
		java.util.function.BiFunction<String, Long, Document> ev = (type, ms) -> new Document("event_type", type)
				.append("ts", new Date(ms)).append("member_id", 1L).append("session_id", "s-1");
		// 서버가 바빠 좌석표 0.9초·선점 1.5초 걸림. 봇은 응답 0.1초 뒤 바로 다음 요청 → 받은 시각 간격은 1.0초·1.6초지만 봇
		SignalCollector slowServer = new SignalCollector(RiskPolicy.defaults(), SubjectType.CI, "cd".repeat(32), Instant.EPOCH);
		RiskInputReader.apply(slowServer, ev.apply("VIEW_SEAT", t).append("elapsed_ms", 900));
		RiskInputReader.apply(slowServer, ev.apply("SEAT_HOLD", t + 1_000).append("elapsed_ms", 1_500));
		RiskInputReader.apply(slowServer, ev.apply("PAY", t + 2_600));
		assertThat(slowServer.build().inhumanSteps()).isEqualTo(2);

		// 사람: 좌석표 응답(0.9초) 뒤 2초 보고 누름 → 안 셈
		SignalCollector human = new SignalCollector(RiskPolicy.defaults(), SubjectType.CI, "cd".repeat(32), Instant.EPOCH);
		RiskInputReader.apply(human, ev.apply("VIEW_SEAT", t).append("elapsed_ms", 900));
		RiskInputReader.apply(human, ev.apply("SEAT_HOLD", t + 2_900).append("elapsed_ms", 300));
		RiskInputReader.apply(human, ev.apply("PAY", t + 6_000));
		assertThat(human.build().inhumanSteps()).isZero();
	}
}
