package com.jejari.risk.check;

import org.springframework.http.HttpStatus;

import com.jejari.common.error.ErrorCode;

/** 결제 전 본인 재확인 실패 코드 (걸린 사람 처리 흐름, 11-30) */
public enum RiskCheckErrorCode implements ErrorCode {
	/** 입력한 이름·휴대폰으로 만든 본인인증 값이 가입 때와 다름 (다른 사람 명의) */
	RISK_CHECK_MISMATCH(HttpStatus.FORBIDDEN, "가입할 때 인증한 본인 정보와 달라요. 가입한 분의 이름과 휴대폰 번호로 확인해 주세요."),
	/** 오늘 본인 재확인을 이미 씀 → 관리자 판단만 */
	RISK_CHECK_LIMIT(HttpStatus.FORBIDDEN, "오늘은 이미 본인 확인을 하셨어요. 관리자가 확인한 뒤 다시 결제할 수 있어요."),
	/** 이용 제한(RESTRICTED) 회원은 관리자 판정이라 본인 확인으로 풀 수 없음 */
	RISK_CHECK_UNAVAILABLE(HttpStatus.FORBIDDEN, "이용 제한 중이라 본인 확인으로 풀 수 없어요. 고객센터로 문의해 주세요.");

	private final HttpStatus status;
	private final String message;

	RiskCheckErrorCode(HttpStatus status, String message) {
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
