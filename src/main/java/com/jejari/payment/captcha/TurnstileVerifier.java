package com.jejari.payment.captcha;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Cloudflare Turnstile 토큰 확인. 브라우저가 받은 1회용 토큰을 비밀 키와 함께 siteverify에 보내 진짜인지 묻는다.
 *
 * <ul>
 *   <li>토큰은 한 번만 통과하고 몇 분 뒤 만료된다 (Cloudflare가 보장). 그래서 하나 받아 돌려쓸 수 없다</li>
 *   <li>연결 1초·응답 2초 안에 답이 없거나 5xx면 {@link Result#UNAVAILABLE} → 결제를 막지 않는다</li>
 *   <li>비밀 키는 로그에 남기지 않는다</li>
 * </ul>
 * 시험용 키 (Cloudflare 공식): 비밀 키 {@code 1x0000000000000000000000000000000AA}는 늘 통과,
 * {@code 2x0000000000000000000000000000000AA}는 늘 실패.
 */
public class TurnstileVerifier implements CaptchaVerifier {

	private static final Logger log = LoggerFactory.getLogger(TurnstileVerifier.class);
	public static final String DEFAULT_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

	private final HttpClient http;
	private final URI url;
	private final String secret;
	private final Duration readTimeout;
	private final JsonMapper json = JsonMapper.builder().build();

	public TurnstileVerifier(String url, String secret, Duration connectTimeout, Duration readTimeout) {
		this.http = HttpClient.newBuilder().connectTimeout(connectTimeout).build();
		this.url = URI.create(url);
		this.secret = secret;
		this.readTimeout = readTimeout;
	}

	@Override
	public Result verify(String token) {
		if (token == null || token.isBlank() || token.length() > 2048) {
			return Result.FAILED;
		}
		String form = "secret=" + URLEncoder.encode(secret, StandardCharsets.UTF_8)
				+ "&response=" + URLEncoder.encode(token, StandardCharsets.UTF_8);
		HttpRequest req = HttpRequest.newBuilder(url).timeout(readTimeout)
				.header("Content-Type", "application/x-www-form-urlencoded")
				.POST(HttpRequest.BodyPublishers.ofString(form)).build();
		try {
			HttpResponse<String> res = http.send(req, HttpResponse.BodyHandlers.ofString());
			if (res.statusCode() >= 500) {
				log.warn("Turnstile 확인 서버 오류 {} → 결제를 막지 않음", res.statusCode());
				return Result.UNAVAILABLE;
			}
			JsonNode body = json.readTree(res.body());
			if (body.path("success").asBoolean(false)) {
				return Result.PASSED;
			}
			JsonNode codes = body.path("error-codes");
			if (codes.toString().contains("internal-error")) {
				return Result.UNAVAILABLE;
			}
			if (codes.toString().contains("invalid-input-secret") || codes.toString().contains("missing-input-secret")) {
				// 우리 설정 실수다. 이용자 탓으로 막지 않는다
				log.error("Turnstile 비밀 키가 잘못됨 (JEJARI_TURNSTILE_SECRET_KEY 확인) → 결제를 막지 않음");
				return Result.UNAVAILABLE;
			}
			log.info("Turnstile 토큰 거절: {}", codes);
			return Result.FAILED;
		} catch (IOException | RuntimeException e) {
			log.warn("Turnstile 확인 실패 → 결제를 막지 않음: {}", e.toString());
			return Result.UNAVAILABLE;
		} catch (InterruptedException e) {
			Thread.currentThread().interrupt();
			return Result.UNAVAILABLE;
		}
	}
}
