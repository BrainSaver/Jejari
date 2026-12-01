package com.jejari.payment;

import org.springframework.http.HttpStatus;

import com.jejari.common.error.ErrorCode;

/**
 * 결제 실패 코드 (기능설계서 9장). 예약 상태 관련 코드(RESERVATION_NOT_FOUND·NOT_HOLD·EXPIRED, REQUEST_IN_PROGRESS)는
 * 좌석 쪽 {@code SeatErrorCode}를 같이 씁니다. 같은 이름의 코드를 두 enum에 두지 않기 위해서입니다.
 */
public enum PaymentErrorCode implements ErrorCode {
	SEAT_LOST(HttpStatus.CONFLICT, "좌석 선점이 이미 풀려 결제를 시작할 수 없습니다. 다시 예매해 주세요."),
	PAYMENT_DUPLICATED(HttpStatus.CONFLICT, "이미 결제를 시작했거나 결제가 끝난 예약입니다."),
	/** 결제 단계 차단 (PaymentRiskGuard): 위험 점수가 케이스 기준 이상. 선점한 좌석은 바로 풀린다 */
	PAYMENT_RISK_BLOCKED(HttpStatus.FORBIDDEN, "이상 이용이 감지되어 결제가 제한되었습니다. 선점한 좌석은 풀렸습니다. 문의는 고객센터로 해 주세요."),
	/**
	 * 결제 전 본인 재확인 필요 (11-30, 걸린 사람 처리 흐름): 케이스가 열렸거나 점수가 기준 이상이지만 오늘 첫 번째라 좌석은 그대로다.
	 * {@code POST /api/v1/me/risk-check}로 본인 재확인을 통과하면 같은 예약을 다시 결제할 수 있다. 하루 한 번
	 */
	PAYMENT_CHECK_REQUIRED(HttpStatus.FORBIDDEN, "이용 확인이 필요해요. 본인 확인을 하시면 잡아 둔 좌석을 그대로 결제할 수 있어요."),
	/**
	 * 결제 전 캡챠 필요 (11-30, concurrency.md §7.5-8): 점수 ≥ jejari.captcha.score-threshold 또는 새 계정. 좌석은 HOLD 그대로.
	 * 화면이 Turnstile 토큰을 받아 본문 captchaToken에 붙여 다시 결제하면 된다
	 */
	PAYMENT_CAPTCHA_REQUIRED(HttpStatus.FORBIDDEN, "사람인지 한 번 확인할게요. 확인이 끝나면 잡아 둔 좌석을 그대로 결제해요."),
	/** 캡챠 토큰이 틀림·만료·재사용. 좌석은 그대로, 같은 예약에서 jejari.captcha.max-fails번째면 PAYMENT_CAPTCHA_RELEASED */
	PAYMENT_CAPTCHA_FAILED(HttpStatus.FORBIDDEN, "확인이 끝나지 않았어요. 잡아 둔 좌석은 그대로니 한 번 더 확인해 주세요."),
	/** 캡챠를 연속으로 실패해 선점한 좌석을 돌려줌 (봇이 결제 기한 내내 좌석을 쥐지 않게) */
	PAYMENT_CAPTCHA_RELEASED(HttpStatus.FORBIDDEN, "확인을 여러 번 통과하지 못해 잡아 둔 좌석을 풀었어요. 결제는 되지 않았어요. 다시 예매해 주세요."),
	/**
	 * 카드 한 장에 붙는 서로 다른 명의 수 상한(도용 카드, concurrency.md §4.3). 매수 제한과 같은 422.
	 * 예약은 HOLD 그대로라 다른 카드로 다시 결제할 수 있다. 몇 명이 쓰는지는 알려 주지 않는다
	 */
	PAYMENT_CARD_LINK_LIMIT(HttpStatus.valueOf(422), "이 카드는 여러 명의에서 이미 쓰고 있어 더 등록할 수 없습니다. 다른 카드로 결제해 주세요."),
	/**
	 * PG 동시 승인 상한(PgBulkhead)에 걸림. 결제 행을 만들기 전이라 아무것도 남지 않고 예약은 HOLD 그대로다.
	 * 결제 기한 안에 같은 멱등 키로 다시 보내면 된다
	 */
	PAYMENT_BUSY(HttpStatus.SERVICE_UNAVAILABLE, "결제 요청이 몰려 잠시 처리하지 못했습니다. 좌석은 그대로 잡혀 있으니 잠시 후 다시 결제해 주세요.");

	private final HttpStatus status;
	private final String message;

	PaymentErrorCode(HttpStatus status, String message) {
		this.status = status;
		this.message = message;
	}

	@Override
	public String code() {
		return name();
	}

	@Override
	public HttpStatus status() {
		return status;
	}

	@Override
	public String message() {
		return message;
	}
}
