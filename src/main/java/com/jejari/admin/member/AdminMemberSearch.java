package com.jejari.admin.member;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.jejari.common.hmac.Pseudonymizer;

/**
 * 관리자 화면 공통 이용자 검색 (위험 사용자·케이스·단체 신청). 검색어 하나로 회원 번호 · 휴대폰 번호 · 이메일 · 이름을 찾는다.
 *
 * <p>빠르게 하려고 회원 표는 <b>한 번만</b> 훑는다 (최대 {@value #MAX_MEMBERS}명). 화면 쪽 쿼리는 찾은 회원 번호나
 * 대상 키(명의·기기·결제 수단 해시)로 인덱스를 타게 붙인다. 예전 위험 사용자 검색은 행마다 회원 표를 LIKE로 다시 훑어(상관
 * 하위 쿼리) 회원 5만 명에서 몇 분씩 걸렸다 (2026-12-01).
 *
 * <ul>
 *   <li>휴대폰 번호(01012345678, 010-1234-5678): 원문은 암호문이라 비교할 수 없어 phone_hash(HMAC)로 찾는다</li>
 *   <li>숫자: 회원 번호. 이메일(@ 포함): 이메일만. 그 밖의 글자: 이메일·이름 (대소문자 무시, LIKE 특수문자 이스케이프)</li>
 *   <li>값은 모두 자리표시자로만 붙인다</li>
 * </ul>
 */
@Component
public class AdminMemberSearch {

	/** 검색으로 찾을 회원 수 상한. 이름처럼 흔한 검색어가 회원 수만큼 끌어오지 않게 (Oracle IN 목록 1000개 아래) */
	public static final int MAX_MEMBERS = 200;
	/** 대상 키 상한 (Oracle IN 목록 1000개 아래) */
	public static final int MAX_KEYS = 900;
	public static final int MAX_QUERY = 100;
	private static final Pattern DIGITS = Pattern.compile("^\\d{1,18}$");
	/** 휴대폰 번호처럼 보이는 검색어: 01로 시작하는 10~11자리 (하이픈·공백 허용) */
	private static final Pattern PHONE = Pattern.compile("^01[0-9][- ]?\\d{3,4}[- ]?\\d{4}$");

	private final JdbcTemplate jdbc;
	private final ObjectProvider<Pseudonymizer> hmac;

	public AdminMemberSearch(JdbcTemplate jdbc, ObjectProvider<Pseudonymizer> hmac) {
		this.jdbc = jdbc;
		this.hmac = hmac;
	}

	/** 회원 검색 조건 (member m). 값은 자리표시자로만 */
	public record MemberMatch(String where, List<Object> args) {
	}

	/**
	 * @param memberIds 찾은 회원 (최대 {@value #MAX_MEMBERS}명)
	 * @param ciHashes  그 회원들의 명의 해시 (같은 순서가 아님)
	 */
	public record Found(List<Long> memberIds, Set<String> ciHashes) {
		public boolean isEmpty() {
			return memberIds.isEmpty();
		}
	}

	/** 검색어 앞뒤 공백을 지운 값. 없으면 null */
	public static String clean(String raw) {
		String q = raw == null ? "" : raw.strip();
		return q.isEmpty() ? null : q;
	}

	/** 검색어가 휴대폰 번호 모양이면 숫자만 (아니면 null) */
	public static String phoneLike(String q) {
		return PHONE.matcher(q).matches() ? q.replaceAll("[- ]", "") : null;
	}

	/** 검색어가 숫자 4자리 (카드 끝자리로도 찾을 때) */
	public static boolean last4(String q) {
		return q.length() == 4 && DIGITS.matcher(q).matches();
	}

	/** 검색어가 휴대폰 번호면 그 HMAC (HMAC 키가 없으면 null) */
	public String phoneHash(String q) {
		String phone = phoneLike(q);
		if (phone == null) {
			return null;
		}
		Pseudonymizer p = hmac.getIfAvailable();
		return p == null ? null : p.phone(phone);
	}

	/**
	 * 검색어 → 회원 조건.
	 *
	 * @param phoneHash 검색어가 휴대폰 번호일 때 그 HMAC (없으면 null → 번호 검색 없음)
	 */
	public static MemberMatch memberMatch(String q, String phoneHash) {
		List<String> or = new ArrayList<>();
		List<Object> args = new ArrayList<>();
		if (phoneHash != null) {
			or.add("m.phone_hash = ?");
			args.add(phoneHash);
		}
		String digits = q.replaceAll("[- ]", "");
		if (DIGITS.matcher(q).matches()) {
			or.add("m.member_id = ?");
			args.add(Long.parseLong(q));
		} else if (phoneHash == null || !DIGITS.matcher(digits).matches()) {
			String like = "%" + q.toLowerCase(Locale.ROOT).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%";
			or.add("LOWER(m.email) LIKE ? ESCAPE '\\'");
			args.add(like);
			if (!q.contains("@")) {
				or.add("LOWER(m.name) LIKE ? ESCAPE '\\'");
				args.add(like);
			}
		}
		return new MemberMatch(String.join(" OR ", or), args);
	}

	/** 검색어로 회원을 한 번만 찾는다 (최대 {@value #MAX_MEMBERS}명) */
	public Found members(String q) {
		MemberMatch mm = memberMatch(q, phoneHash(q));
		List<Long> ids = new ArrayList<>();
		Set<String> cis = new LinkedHashSet<>();
		if (!mm.where().isEmpty()) {
			jdbc.query("SELECT m.member_id, m.ci_hash FROM member m WHERE " + mm.where() + " FETCH FIRST " + MAX_MEMBERS
					+ " ROWS ONLY", rs -> {
						ids.add(rs.getLong(1));
						cis.add(rs.getString(2));
					}, mm.args().toArray());
		}
		return new Found(List.copyOf(ids), cis);
	}

	/**
	 * 찾은 회원의 대상 키 "TYPE|hash" (명의 = ci_hash, 기기 = member_device, 결제 수단 = payment_method, 모두 회원 번호
	 * 인덱스). 숫자 4자리 검색어면 그 끝자리 카드도 더한다. 최대 {@value #MAX_KEYS}개
	 */
	public List<String> subjectKeys(Found f, String q) {
		Set<String> keys = new LinkedHashSet<>();
		f.ciHashes().forEach(h -> keys.add("CI|" + h));
		if (!f.isEmpty()) {
			String in = in(f.memberIds().size());
			jdbc.query("SELECT device_hash FROM member_device WHERE member_id IN (" + in + ")",
					rs -> { keys.add("DEVICE|" + rs.getString(1)); }, f.memberIds().toArray());
			jdbc.query("SELECT method_hash FROM payment_method WHERE member_id IN (" + in + ") AND method_hash IS NOT NULL",
					rs -> { keys.add("PAYMENT|" + rs.getString(1)); }, f.memberIds().toArray());
		}
		if (last4(q)) {
			jdbc.query("SELECT method_hash FROM payment_method WHERE card_last4 = ? AND method_hash IS NOT NULL FETCH FIRST "
					+ MAX_MEMBERS + " ROWS ONLY", rs -> { keys.add("PAYMENT|" + rs.getString(1)); }, q);
		}
		return keys.stream().limit(MAX_KEYS).toList();
	}

	/** "?, ?, …" n개 */
	public static String in(int n) {
		return String.join(", ", Collections.nCopies(n, "?"));
	}
}
