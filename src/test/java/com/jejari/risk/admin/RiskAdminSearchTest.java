package com.jejari.risk.admin;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;

import com.jejari.admin.member.AdminMemberSearch;

/**
 * A-05 위험 사용자 검색어 조건. 회원을 먼저 찾고(memberMatch) 그 회원의 대상 키로 risk_score를 PK로 찾는다(subjectFilter).
 * 값은 자리표시자로만, LIKE 특수문자는 이스케이프
 */
class RiskAdminSearchTest {

	@Test
	void 숫자는_회원_번호로_찾는다() {
		var m = AdminMemberSearch.memberMatch("123", null);
		assertThat(m.where()).isEqualTo("m.member_id = ?");
		assertThat(m.args()).containsExactly(123L);
	}

	@Test
	void 휴대폰_번호는_번호_해시로_찾는다() {
		assertThat(AdminMemberSearch.phoneLike("01012345678")).isEqualTo("01012345678");
		assertThat(AdminMemberSearch.phoneLike("010-1234-5678")).isEqualTo("01012345678");
		assertThat(AdminMemberSearch.phoneLike("1234")).isNull();
		assertThat(AdminMemberSearch.phoneLike("screen@x.com")).isNull();

		var plain = AdminMemberSearch.memberMatch("01012345678", "h");
		assertThat(plain.where()).contains("m.phone_hash = ?").contains("m.member_id = ?");
		assertThat(plain.args()).containsExactly("h", 1012345678L);

		var dashed = AdminMemberSearch.memberMatch("010-1234-5678", "h");
		assertThat(dashed.where()).isEqualTo("m.phone_hash = ?"); // 하이픈 번호를 이름·이메일로 훑지 않음
	}

	@Test
	void 이메일은_이메일로만_대소문자_무시() {
		var m = AdminMemberSearch.memberMatch("Screen1@LoadTest.example.com", null);
		assertThat(m.where()).contains("LOWER(m.email) LIKE ? ESCAPE").doesNotContain("m.name");
		assertThat(m.args()).containsExactly("%screen1@loadtest.example.com%");
	}

	@Test
	void 글자는_이름과_이메일로_찾고_LIKE_특수문자는_이스케이프() {
		var m = AdminMemberSearch.memberMatch("화면_매크로%", null);
		assertThat(m.where()).contains("LOWER(m.email) LIKE ?").contains("LOWER(m.name) LIKE ?");
		assertThat(m.args()).containsExactly("%화면\\_매크로\\%%", "%화면\\_매크로\\%%");
	}

	@Test
	void 값은_SQL에_넣지_않는다() {
		var m = AdminMemberSearch.memberMatch("'; DROP TABLE member --", null);
		assertThat(m.where()).doesNotContain("DROP");
	}

	@Test
	void 대상_키는_PK_목록으로_해시_앞부분은_LIKE로() {
		StringBuilder sql = new StringBuilder();
		List<Object> args = new ArrayList<>();
		RiskAdminService.subjectFilter(sql, args, List.of("CI|aa", "DEVICE|bb"), "a1b2");
		assertThat(sql.toString()).contains("(rsc.subject_type, rsc.subject_hash) IN ((?, ?), (?, ?))")
				.contains("rsc.subject_hash LIKE ?");
		assertThat(args).containsExactly("CI", "aa", "DEVICE", "bb", "a1b2%");
	}

	@Test
	void 찾은_것이_없으면_결과_없음() {
		StringBuilder sql = new StringBuilder();
		List<Object> args = new ArrayList<>();
		RiskAdminService.subjectFilter(sql, args, List.of(), null);
		assertThat(sql.toString()).isEqualTo(" AND 1 = 0");
		assertThat(args).isEmpty();
	}
}
