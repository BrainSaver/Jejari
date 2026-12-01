package com.jejari.demo;

import java.util.List;
import java.util.Map;
import java.util.Set;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.jejari.common.policy.PolicyBounds;

/**
 * 발표 시연 스위치 (팀장 요청 2026-12-02): 관리자 운영 설정(A-07)의 {@code app_policy demo.macro_button} = Y면
 * 사용자 화면 위쪽 도우미 줄의 [매크로 바로 실행] 버튼이 <b>모든 방문자</b>에게 보인다. N(기본)이면 {@code ?demo=1}로 연 브라우저만.
 *
 * <p>화면 매크로는 누른 사람의 브라우저 탭 안에서 그 사람의 화면을 대신 누를 뿐이라(손으로 할 수 있는 것과 같은 요청),
 * 켜도 서버에 새 권한이 생기지 않는다. 그래도 공용 사이트에 "매크로" 버튼이 늘 보이면 안 되니 발표·리허설 동안만 켜고 끈다.
 * 행이 없거나 읽지 못하면 끔. 앱을 다시 켜지 않아도 1초 안에 반영된다 (결제 캡챠 스위치와 같은 방식).
 */
@Component
public class DemoSwitch implements PolicyBounds {

	private static final Logger log = LoggerFactory.getLogger(DemoSwitch.class);
	public static final String MACRO_BUTTON = "demo.macro_button";
	private static final long CACHE_NANOS = 1_000_000_000L;

	private final JdbcTemplate jdbc;
	private volatile boolean cached;
	private volatile long cachedUntil = System.nanoTime();

	public DemoSwitch(JdbcTemplate jdbc) {
		this.jdbc = jdbc;
	}

	public boolean macroButton() {
		long now = System.nanoTime();
		if (now - cachedUntil < 0) {
			return cached;
		}
		boolean on;
		try {
			List<String> v = jdbc.queryForList("SELECT policy_value FROM app_policy WHERE policy_key = ?", String.class,
					MACRO_BUTTON);
			on = !v.isEmpty() && v.get(0) != null && "Y".equalsIgnoreCase(v.get(0).strip());
		} catch (RuntimeException e) {
			on = false; // 못 읽으면 끔 (공용 사이트에 공격 버튼이 잘못 보이는 쪽보다 안 보이는 쪽이 안전)
			log.warn("시연 매크로 버튼 설정({}) 읽기 실패 → 끔: {}", MACRO_BUTTON, e.toString());
		}
		cached = on;
		cachedUntil = now + CACHE_NANOS;
		return on;
	}

	@Override
	public Map<String, Range> bounds() {
		return Map.of();
	}

	@Override
	public Map<String, Set<String>> allowedValues() {
		return Map.of(MACRO_BUTTON, Set.of("Y", "N"));
	}
}
