package com.jejari.seat.web;

import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import io.swagger.v3.oas.annotations.tags.Tag;

import com.jejari.auth.AuthPrincipal;
import com.jejari.seat.PurchaseLimitPreview;
import com.jejari.seat.PurchaseLimitPreview.LimitView;

/**
 * 구매 한도 미리 보기. GET /api/v1/runs/{runId}/purchase-limits (로그인 필요, 입장 토큰은 필요 없음).
 *
 * <p>좌석 화면이 인원 수 상한을 정하고 "이 열차에서 N장 더 살 수 있어요"를 보여 주는 데 씁니다.
 * 본인인증(CI) 기준 카운터라 회원 본인 것만 돌려줍니다. 최종 판정은 선점(POST /reservations)이 합니다.
 */
@Tag(name = "좌석", description = "RSV-01 좌석 배치도 (로그인 + 입장 토큰 X-Queue-Token), 구매 한도 미리 보기")
@RestController
public class PurchaseLimitController {

	private final PurchaseLimitPreview preview;

	public PurchaseLimitController(PurchaseLimitPreview preview) {
		this.preview = preview;
	}

	@GetMapping("/api/v1/runs/{runId}/purchase-limits")
	public LimitView limits(@AuthenticationPrincipal AuthPrincipal me, @PathVariable long runId) {
		return preview.preview(me.memberId(), runId);
	}
}
