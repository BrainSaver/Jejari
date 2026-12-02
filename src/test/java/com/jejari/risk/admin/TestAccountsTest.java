package com.jejari.risk.admin;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/** 시험 계정 로그인 정보: 화면 매크로(ScreenMacro.jsx)·k6(loadtest/lib/auth.js)와 같은 규칙이어야 로그인된다 */
class TestAccountsTest {

	@Test
	void 화면_매크로_계정은_모두_같은_비밀번호() {
		assertThat(TestAccounts.password("macrok3m9xq@loadtest.example.com")).isEqualTo("macro1234!");
		assertThat(TestAccounts.password("macro1@loadtest.example.com")).isEqualTo("macro1234!");
	}

	@Test
	void 가입_규칙을_통과한다() {
		com.jejari.member.password.PasswordPolicy.validate("macro1234!", "macrok3m9xq@loadtest.example.com");
	}

	@Test
	void 화면_매크로_옛_계정() {
		String email = "screenk3m9xq@loadtest.example.com";
		assertThat(TestAccounts.email(email)).isEqualTo(email);
		assertThat(TestAccounts.password(email)).isEqualTo("Zq9!k3m9xqMc#7vL2");
	}

	@Test
	void k6_계정() {
		assertThat(TestAccounts.password("ltab12x37@loadtest.example.com")).isEqualTo("Zq9!ab12Rt#37vL2m");
	}

	@Test
	void 규칙을_모르는_시험_계정은_이메일만() {
		assertThat(TestAccounts.email("someone@loadtest.example.com")).isEqualTo("someone@loadtest.example.com");
		assertThat(TestAccounts.password("someone@loadtest.example.com")).isNull();
	}

	@Test
	void 진짜_회원은_아무것도_보이지_않는다() {
		assertThat(TestAccounts.email("hong@gmail.com")).isNull();
		assertThat(TestAccounts.password("screenk3m9xq@gmail.com")).isNull();
		assertThat(TestAccounts.email("x@loadtest.example.com.evil.kr")).isNull();
		assertThat(TestAccounts.email(null)).isNull();
	}
}
