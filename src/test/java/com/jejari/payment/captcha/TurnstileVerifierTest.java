package com.jejari.payment.captcha;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicReference;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.jejari.payment.captcha.CaptchaVerifier.Result;
import com.sun.net.httpserver.HttpServer;

/** Turnstile siteverify 응답별 판정. 진짜 Cloudflare 대신 이 기기의 가짜 서버로 */
class TurnstileVerifierTest {

	HttpServer server;
	AtomicReference<String> body = new AtomicReference<>("{\"success\":true}");
	AtomicReference<Integer> status = new AtomicReference<>(200);
	AtomicReference<Long> delayMs = new AtomicReference<>(0L);
	AtomicReference<String> received = new AtomicReference<>();

	@BeforeEach
	void start() throws IOException {
		server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
		server.createContext("/", ex -> {
			received.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
			try {
				Thread.sleep(delayMs.get());
			} catch (InterruptedException e) {
				Thread.currentThread().interrupt();
			}
			byte[] b = body.get().getBytes(StandardCharsets.UTF_8);
			ex.sendResponseHeaders(status.get(), b.length);
			ex.getResponseBody().write(b);
			ex.close();
		});
		server.start();
	}

	@AfterEach
	void stop() {
		server.stop(0);
	}

	TurnstileVerifier verifier() {
		return new TurnstileVerifier("http://127.0.0.1:" + server.getAddress().getPort() + "/", "s3cret",
				Duration.ofMillis(500), Duration.ofMillis(300));
	}

	@Test
	void 성공이면_통과하고_비밀_키와_토큰을_폼으로_보낸다() {
		assertThat(verifier().verify("tok en")).isEqualTo(Result.PASSED);
		assertThat(received.get()).isEqualTo("secret=s3cret&response=tok+en");
	}

	@Test
	void 틀린_토큰이면_실패() {
		body.set("{\"success\":false,\"error-codes\":[\"invalid-input-response\"]}");
		assertThat(verifier().verify("x")).isEqualTo(Result.FAILED);
	}

	@Test
	void 이미_쓴_토큰이면_실패() {
		body.set("{\"success\":false,\"error-codes\":[\"timeout-or-duplicate\"]}");
		assertThat(verifier().verify("x")).isEqualTo(Result.FAILED);
	}

	@Test
	void 빈_토큰은_보내지도_않고_실패() {
		assertThat(verifier().verify(" ")).isEqualTo(Result.FAILED);
		assertThat(received.get()).isNull();
	}

	@Test
	void 우리_비밀_키가_틀렸으면_이용자를_막지_않는다() {
		body.set("{\"success\":false,\"error-codes\":[\"invalid-input-secret\"]}");
		assertThat(verifier().verify("x")).isEqualTo(Result.UNAVAILABLE);
	}

	@Test
	void 서버_오류_5xx면_막지_않는다() {
		status.set(503);
		assertThat(verifier().verify("x")).isEqualTo(Result.UNAVAILABLE);
	}

	@Test
	void 응답이_늦으면_막지_않는다() {
		delayMs.set(1500L);
		assertThat(verifier().verify("x")).isEqualTo(Result.UNAVAILABLE);
	}

	@Test
	void 연결이_안_되면_막지_않는다() {
		server.stop(0);
		assertThat(verifier().verify("x")).isEqualTo(Result.UNAVAILABLE);
	}
}
