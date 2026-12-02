package com.jejari.risk.admin;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 시험 계정 알아보기 (관리자 화면에서 가리지 않고 로그인 정보를 보여 주려고, 12-02).
 *
 * <p>{@code @loadtest.example.com}은 우리 시험 도구만 쓰는 가짜 도메인이다 (example.com은 실제 사람이 쓸 수 없는 예약 도메인).
 * 그래서 이 도메인 계정은 개인정보가 아니라 이메일을 그대로 보여 주고, 비밀번호를 만드는 규칙이 공개 코드에 있는 두 도구의 계정은
 * 비밀번호도 보여 준다. 관리자가 매크로 계정으로 로그인해 예매 내역·결제 막힘을 직접 확인할 수 있게.
 *
 * <ul>
 * <li>화면 매크로 ({@code frontend/src/user/ScreenMacro.jsx MACRO_PASSWORD}): {@code macro{태그}@…} / {@code macro1234!} (12-02부터, 모두 같음)</li>
 * <li>화면 매크로 12-02 이전 계정: {@code screen{태그}@…} / {@code Zq9!{태그}Mc#7vL2}</li>
 * <li>k6 시험 계정 ({@code loadtest/lib/auth.js identity}): {@code lt{태그}x{번호}@…} / {@code Zq9!{태그}Rt#{번호}vL2m}</li>
 * </ul>
 * 두 파일의 규칙을 바꾸면 여기도 같이. 누가 이 도메인으로 직접 가입했다면 비밀번호가 틀릴 뿐 다른 계정에 영향은 없다.
 */
final class TestAccounts {

	static final String DOMAIN = "@loadtest.example.com";
	static final String MACRO_PASSWORD = "macro1234!";
	private static final Pattern MACRO = Pattern.compile("^macro[a-z0-9]{1,16}@loadtest\\.example\\.com$");
	private static final Pattern SCREEN = Pattern.compile("^screen([a-z0-9]{1,16})@loadtest\\.example\\.com$");
	private static final Pattern K6 = Pattern.compile("^lt([a-z0-9]{1,16})x(\\d{1,6})@loadtest\\.example\\.com$");

	private TestAccounts() {
	}

	/** 시험 계정이면 그대로 보여 줄 이메일, 아니면 null */
	static String email(String email) {
		return email != null && email.endsWith(DOMAIN) ? email : null;
	}

	/** 규칙을 아는 시험 계정이면 비밀번호, 모르면 null */
	static String password(String email) {
		if (email == null) {
			return null;
		}
		if (MACRO.matcher(email).matches()) {
			return MACRO_PASSWORD;
		}
		Matcher m = SCREEN.matcher(email);
		if (m.matches()) {
			return "Zq9!" + m.group(1) + "Mc#7vL2";
		}
		m = K6.matcher(email);
		if (m.matches()) {
			return "Zq9!" + m.group(1) + "Rt#" + m.group(2) + "vL2m";
		}
		return null;
	}
}
