package com.jejari.notification.web;

import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import io.swagger.v3.oas.annotations.tags.Tag;

import com.jejari.auth.AuthPrincipal;
import com.jejari.notification.NotificationService;
import com.jejari.notification.NotificationService.Page;
import com.jejari.notification.push.NotificationStreams;

/** U-11 알림함 API (기능설계서 7장: GET /notifications, 회원). */
@Tag(name = "알림", description = "U-11 알림함 목록·읽음 처리, 실시간 알림 구독(SSE)")
@RestController
public class NotificationController {

	private final NotificationService notifications;
	private final NotificationStreams streams;

	public NotificationController(NotificationService notifications, NotificationStreams streams) {
		this.notifications = notifications;
		this.streams = streams;
	}

	/**
	 * 실시간 알림 (SSE). 새 알림이 발송되면 {@code event: notification}으로 {notificationId, type, refType, refId}가 온다.
	 * 화면은 fetch + Authorization 헤더로 연다 (EventSource는 헤더를 못 붙이고, 토큰을 주소에 넣으면 로그에 남는다).
	 * 30분마다 서버가 끊고 화면이 다시 붙는다.
	 */
	@GetMapping(path = "/api/v1/notifications/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
	public ResponseEntity<SseEmitter> stream(@AuthenticationPrincipal AuthPrincipal me) {
		SseEmitter emitter = streams.open(me.memberId());
		// Caddy·nginx가 모아 보내지 않게 (Caddy는 event-stream이면 바로 보내지만 다른 프록시를 거칠 때를 위해)
		return ResponseEntity.ok().header("X-Accel-Buffering", "no").header("Cache-Control", "no-cache").body(emitter);
	}

	/** 최신순 알림 + 안 읽은 수. 다음 페이지는 응답의 nextBefore를 before로 */
	@GetMapping("/api/v1/notifications")
	public Page list(@AuthenticationPrincipal AuthPrincipal me, @RequestParam(required = false) Long before,
			@RequestParam(defaultValue = "20") int size) {
		return notifications.list(me.memberId(), before, size);
	}

	/** 읽음 표시. 이미 읽었어도 204 */
	@PatchMapping("/api/v1/notifications/{notificationId}/read")
	public ResponseEntity<Void> read(@AuthenticationPrincipal AuthPrincipal me, @PathVariable long notificationId) {
		notifications.markRead(me.memberId(), notificationId);
		return ResponseEntity.noContent().build();
	}
}
