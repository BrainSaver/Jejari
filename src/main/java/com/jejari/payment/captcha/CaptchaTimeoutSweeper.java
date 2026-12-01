package com.jejari.payment.captcha;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import com.jejari.seat.SeatReleaseService;

/**
 * 결제 전 캡챠를 시간 안에 풀지 않은 예약의 좌석을 돌려준다 (concurrency.md §7.5-8, 12-01).
 *
 * <p>왜: 12-01 로컬 시험에서 botc(자동 브라우저)는 캡챠 상자를 못 풀고 그대로 멈췄다. 결제는 못 했지만
 * 틀린 토큰을 보내지도 않아 "3번 틀리면 반환"이 돌지 않았고, 좌석 4석씩을 결제 기한 10분 내내 쥐고 있었다.
 * 사람은 대부분 몇 초 안에 통과하므로 {@code jejari.captcha.solve-timeout-sec}(기본 120초)이 지나면 푼다.
 *
 * <p>좌석 해제는 결제 단계 차단과 같은 {@link SeatReleaseService#releaseForRiskBlock}: 본인 예약이 아직 HOLD일 때만 풀고,
 * 그 사이 통과해 결제 중·확정이면 아무것도 하지 않는다. 앱이 여러 대여도 ZREM을 먼저 한 한 대만 처리한다.
 */
@Component
public class CaptchaTimeoutSweeper {

	private static final Logger log = LoggerFactory.getLogger(CaptchaTimeoutSweeper.class);
	private static final int BATCH = 100;

	private final PaymentCaptcha captcha;
	private final SeatReleaseService seatRelease;

	public CaptchaTimeoutSweeper(PaymentCaptcha captcha, SeatReleaseService seatRelease) {
		this.captcha = captcha;
		this.seatRelease = seatRelease;
	}

	@Scheduled(fixedDelayString = "${jejari.captcha.sweep-interval-ms:10000}", initialDelay = 10_000)
	public void sweep() {
		if (!captcha.enabled()) {
			captcha.dropPending(); // 관리자가 껐으면 기다리던 사람의 좌석을 풀지 않는다 (이제 캡챠 없이 결제 가능)
			return;
		}
		try {
			for (long[] due : captcha.claimExpired(BATCH)) {
				release(due[0], due[1]);
			}
		} catch (RuntimeException e) {
			log.warn("캡챠 마감 확인 실패 (다음 주기에 다시): {}", e.toString());
		}
	}

	void release(long memberId, long reservationId) {
		try {
			boolean released = seatRelease.releaseForRiskBlock(memberId, reservationId);
			if (released) {
				captcha.count("timeout");
				log.info("결제 전 캡챠를 시간 안에 풀지 않음 member={} reservation={} → 좌석 반환", memberId, reservationId);
			}
		} catch (RuntimeException e) {
			log.warn("캡챠 마감 좌석 반환 실패 member={} reservation={} (결제 기한 만료로 풀림): {}", memberId,
					reservationId, e.toString());
		}
	}
}
