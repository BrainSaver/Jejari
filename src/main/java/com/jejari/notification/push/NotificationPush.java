package com.jejari.notification.push;

import java.util.List;

/**
 * 발송한 알림을 화면에 바로 밀어 주는 통로. {@link com.jejari.notification.NotificationDispatcher}가 {@code sent_at}을
 * 찍은 행만 넘깁니다. 밀어 주기는 덤이라 실패해도 알림 자체(알림함)는 그대로입니다.
 */
public interface NotificationPush {

	/** 방금 보낸 알림 하나. 화면은 이것만 보고 배지를 올리고, 취소표 제안이면 결제 화면으로 안내합니다 */
	record Sent(long notificationId, long memberId, String type, String refType, Long refId) {
	}

	void sent(List<Sent> sent);

	/** 밀어 주지 않음 (테스트, Redis 없이 띄울 때) */
	NotificationPush NONE = sent -> {
	};
}
