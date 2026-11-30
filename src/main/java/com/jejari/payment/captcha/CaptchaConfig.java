package com.jejari.payment.captcha;

import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** 결제 전 캡챠의 확인 서버 (기본 Cloudflare Turnstile). 시험은 {@link CaptchaVerifier} 빈을 직접 넣어 바꾼다 */
@Configuration
public class CaptchaConfig {

	@Bean
	@ConditionalOnMissingBean(CaptchaVerifier.class)
	CaptchaVerifier captchaVerifier(@Value("${jejari.captcha.verify-url:" + TurnstileVerifier.DEFAULT_URL + "}") String url,
			@Value("${jejari.captcha.secret-key:}") String secret,
			@Value("${jejari.captcha.connect-timeout-ms:1000}") long connectMs,
			@Value("${jejari.captcha.read-timeout-ms:2000}") long readMs) {
		return new TurnstileVerifier(url, secret, Duration.ofMillis(connectMs), Duration.ofMillis(readMs));
	}
}
