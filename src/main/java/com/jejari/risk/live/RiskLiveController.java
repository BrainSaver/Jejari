package com.jejari.risk.live;

import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import com.jejari.auth.AuthPrincipal;
import com.jejari.member.MemberAuthEnabled;
import com.jejari.risk.live.RiskLiveService.Live;

import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * 화면 매크로 옆 실시간 규칙 점수 (시연용, 시험 계정만).
 *
 * <pre>
 * GET /api/v1/me/risk-live
 *   {"score":30.00,"caseThreshold":80,"caseLikely":true,"at":"…",
 *    "rules":[{"rule":"FAST_CLICK","observed":23,"threshold":20,"high":60,"points":25,"maxPoints":35,"subject":"CI"}, …8개]}
 * </pre>
 */
@Tag(name = "시연", description = "발표 시연 스위치")
@RestController
@MemberAuthEnabled
public class RiskLiveController {

	private final RiskLiveService service;

	public RiskLiveController(RiskLiveService service) {
		this.service = service;
	}

	@GetMapping("/api/v1/me/risk-live")
	public ResponseEntity<Live> live(@AuthenticationPrincipal AuthPrincipal me) {
		return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.live(me.memberId()));
	}
}
