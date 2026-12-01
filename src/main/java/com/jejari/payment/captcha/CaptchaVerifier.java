package com.jejari.payment.captcha;

/**
 * 캡챠 토큰 확인 (결제 전 캡챠, concurrency.md §7.5-8). 실제 구현은 Cloudflare Turnstile({@link TurnstileVerifier}).
 * 시험에서는 가짜로 바꿔 끼운다.
 */
public interface CaptchaVerifier {

	enum Result {
		/** 진짜 토큰 (한 번만 통과) */
		PASSED,
		/** 가짜·만료·이미 쓴 토큰 */
		FAILED,
		/** 확인 서버가 응답하지 않음 → 결제를 막지 않는다 (예매가 캡챠 서버 장애로 멈추지 않게) */
		UNAVAILABLE
	}

	Result verify(String token);
}
