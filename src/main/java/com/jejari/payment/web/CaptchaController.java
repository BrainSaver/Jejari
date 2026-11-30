package com.jejari.payment.web;

import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import com.jejari.payment.captcha.PaymentCaptcha;
import com.jejari.payment.captcha.PaymentCaptcha.Config;

import io.swagger.v3.oas.annotations.tags.Tag;

/** 결제 화면이 캡챠 위젯을 그릴 때 쓰는 공개 설정 (켜짐 여부, 사이트 키). 비밀 키는 내보내지 않는다 */
@Tag(name = "결제", description = "결제 전 캡챠 설정")
@RestController
public class CaptchaController {

	private final PaymentCaptcha captcha;

	public CaptchaController(PaymentCaptcha captcha) {
		this.captcha = captcha;
	}

	@GetMapping("/api/v1/captcha/config")
	public ResponseEntity<Config> config() {
		return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(captcha.config());
	}
}
