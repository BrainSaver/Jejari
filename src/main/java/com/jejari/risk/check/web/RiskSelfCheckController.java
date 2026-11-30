package com.jejari.risk.check.web;

import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.jejari.auth.AuthPrincipal;
import com.jejari.member.MemberAuthEnabled;
import com.jejari.risk.check.RiskSelfCheckService;
import com.jejari.risk.check.RiskSelfCheckService.Passed;
import com.jejari.risk.check.RiskSelfCheckService.Status;

/**
 * 결제 전 본인 재확인 (걸린 사람 처리 흐름, 11-30).
 *
 * <pre>
 * GET  /api/v1/me/risk-check                       {"required":true,"selfCheck":true}  지금 확인이 필요한지
 * POST /api/v1/me/risk-check {"name","phone"}      {"passed":true,"validSec":900}       통과하면 그 안에 결제
 * </pre>
 */
@RestController
@RequestMapping("/api/v1/me/risk-check")
@MemberAuthEnabled
public class RiskSelfCheckController {

	public record CheckRequest(String name, String phone) {
	}

	private final RiskSelfCheckService service;

	public RiskSelfCheckController(RiskSelfCheckService service) {
		this.service = service;
	}

	@GetMapping
	public ResponseEntity<Status> status(@AuthenticationPrincipal AuthPrincipal me) {
		return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.status(me.memberId()));
	}

	@PostMapping
	public ResponseEntity<Passed> check(@AuthenticationPrincipal AuthPrincipal me,
			@RequestBody(required = false) CheckRequest body) {
		return ResponseEntity.ok().cacheControl(CacheControl.noStore())
				.body(service.check(me.memberId(), body == null ? null : body.name(), body == null ? null : body.phone()));
	}
}
