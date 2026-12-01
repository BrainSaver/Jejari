package com.jejari.demo;

import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import io.swagger.v3.oas.annotations.tags.Tag;

/** 사용자 화면이 시연 버튼을 그릴지 묻는 공개 설정 (로그인 없이, 값 하나) */
@Tag(name = "시연", description = "발표 시연 스위치")
@RestController
public class DemoController {

	private final DemoSwitch demo;

	public DemoController(DemoSwitch demo) {
		this.demo = demo;
	}

	/** @param macroButton 모든 방문자에게 [매크로 바로 실행] 버튼을 보일지 (app_policy demo.macro_button) */
	public record Config(boolean macroButton) {
	}

	@GetMapping("/api/v1/demo/config")
	public ResponseEntity<Config> config() {
		return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Config(demo.macroButton()));
	}
}
