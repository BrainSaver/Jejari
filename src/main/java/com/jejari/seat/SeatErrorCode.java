package com.jejari.seat;

import org.springframework.http.HttpStatus;

import com.jejari.common.error.ErrorCode;

/** 좌석 선점 실패 코드 (기능설계서 9장). 판매 전 운행은 QueueErrorCode.RUN_NOT_ON_SALE을 함께 씁니다. */
public enum SeatErrorCode implements ErrorCode {
	SEAT_ALREADY_TAKEN(HttpStatus.CONFLICT, "다른 사람이 먼저 선택한 좌석입니다."),
	LIMIT_PER_RESERVATION(HttpStatus.valueOf(422), "한 번에 예매할 수 있는 매수를 넘었습니다."),
	LIMIT_PER_RUN(HttpStatus.valueOf(422), "이 열차에서 예매할 수 있는 매수를 넘었습니다."),
	LIMIT_PER_DAY(HttpStatus.valueOf(422), "오늘 예매할 수 있는 매수를 넘었습니다."),
	LIMIT_PER_HOLIDAY(HttpStatus.valueOf(422), "이번 명절에 예매할 수 있는 매수를 넘었습니다."),
	SEAT_RISK_BLOCKED(HttpStatus.FORBIDDEN, "이상 이용이 감지되어 좌석 예매가 제한되었습니다. 문의는 고객센터로 해 주세요."),
	REQUEST_IN_PROGRESS(HttpStatus.ACCEPTED, "같은 요청을 처리하고 있습니다. 잠시 후 예매 내역을 확인해 주세요."),
	RESERVATION_NOT_FOUND(HttpStatus.NOT_FOUND, "예약을 찾을 수 없습니다."),
	RESERVATION_NOT_HOLD(HttpStatus.CONFLICT, "결제 전 예약이 아닙니다."),
	RESERVATION_EXPIRED(HttpStatus.GONE, "결제 기한이 지난 예약입니다."),
	PAYMENT_IN_PROGRESS(HttpStatus.CONFLICT, "결제가 진행 중이라 취소할 수 없습니다. 결제 결과가 나온 뒤 취소해 주세요.");

	private final HttpStatus status;
	private final String message;

	SeatErrorCode(HttpStatus status, String message) {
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
