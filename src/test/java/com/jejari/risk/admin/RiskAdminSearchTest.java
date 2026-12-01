package com.jejari.risk.admin;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;

/** A-05 위험 사용자 검색어 조건 (RiskAdminService.search). 값은 자리표시자로만, LIKE 특수문자는 이스케이프 */
class RiskAdminSearchTest {

	record Built(String sql, List<Object> args) {
	}

	static Built build(String q) {
		StringBuilder sql = new StringBuilder();
		List<Object> args = new ArrayList<>();
		RiskAdminService.search(sql, args, q);
		return new Built(sql.toString(), args);
	}

	@Test
	void 검색어가_없으면_조건을_붙이지_않는다() {
		assertThat(build(null).sql()).isEmpty();
		assertThat(build("   ").sql()).isEmpty();
	}

	@Test
	void 숫자는_회원_번호로_찾는다() {
		Built b = build("123");
		assertThat(b.sql()).contains("m.member_id = ?").doesNotContain("card_last4").doesNotContain("LIKE ? ESCAPE");
		assertThat(b.args()).containsExactly(123L);
	}

	@Test
	void 숫자_4자리는_회원_번호와_카드_끝자리_둘_다로_찾는다() {
		Built b = build("4242");
		assertThat(b.sql()).contains("m.member_id = ?").contains("p.card_last4 = ?").contains("rsc.subject_hash LIKE ?");
		assertThat(b.args()).containsExactly(4242L, "4242", "4242%"); // 숫자 4자리는 16진수라 해시 앞부분으로도
	}

	@Test
	void 이메일은_이메일로만_대소문자_무시() {
		Built b = build("Screen1@LoadTest.example.com");
		assertThat(b.sql()).contains("LOWER(m.email) LIKE ? ESCAPE").doesNotContain("m.name");
		assertThat(b.args()).containsExactly("%screen1@loadtest.example.com%");
	}

	@Test
	void 글자는_이름과_이메일로_찾고_LIKE_특수문자는_이스케이프() {
		Built b = build("화면_매크로%");
		assertThat(b.sql()).contains("LOWER(m.email) LIKE ?").contains("LOWER(m.name) LIKE ?");
		assertThat(b.args()).containsExactly("%화면\\_매크로\\%%", "%화면\\_매크로\\%%");
	}

	@Test
	void 회원과_대상을_명의_기기_결제수단으로_잇고_값은_SQL에_넣지_않는다() {
		Built b = build("'; DROP TABLE member --");
		assertThat(b.sql()).contains("m.ci_hash = rsc.subject_hash").contains("member_device d")
				.contains("payment_method p").doesNotContain("DROP");
	}

	@Test
	void 대상_해시_앞부분으로도_찾는다() {
		Built b = build("A1B2C3");
		assertThat(b.sql()).contains("rsc.subject_hash LIKE ?");
		assertThat(b.args()).endsWith("a1b2c3%");
	}
}
