package com.jejari.notification.push;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.http.MediaType;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * 이 앱 인스턴스에 붙어 있는 알림 스트림(SSE) 연결. 회원 ID → 열린 연결들 (탭마다 하나).
 *
 * <p>연결은 요청 스레드를 붙잡지 않습니다 (Servlet 비동기). 25초마다 주석 줄({@code : ping})을 보내
 * 프록시가 끊지 않게 하고, 보내다 실패한 연결(탭을 닫음)은 그때 지웁니다.
 * 회원 하나가 탭을 아주 많이 열어도 {@link #MAX_PER_MEMBER}개까지만 두고 가장 오래된 것부터 닫습니다.
 */
public class NotificationStreams implements SmartLifecycle {

	private static final Logger log = LoggerFactory.getLogger(NotificationStreams.class);

	static final int MAX_PER_MEMBER = 5;
	/** 연결 하나의 최대 수명. 끝나면 화면이 다시 붙는다 (그 사이 액세스 토큰도 새로 받음) */
	static final long TIMEOUT_MS = 30 * 60_000L;

	private final Map<Long, List<SseEmitter>> byMember = new ConcurrentHashMap<>();

	public SseEmitter open(long memberId) {
		SseEmitter emitter = new SseEmitter(TIMEOUT_MS);
		List<SseEmitter> list = byMember.computeIfAbsent(memberId, k -> new CopyOnWriteArrayList<>());
		list.add(emitter);
		while (list.size() > MAX_PER_MEMBER) {
			SseEmitter oldest = list.remove(0);
			oldest.complete();
		}
		Runnable drop = () -> remove(memberId, emitter);
		emitter.onCompletion(drop);
		emitter.onTimeout(drop);
		emitter.onError(e -> drop.run());
		// 붙자마자 한 줄: 화면은 이걸 받고 "실시간 연결됨"으로 보고, 그 사이 놓친 알림이 있을 수 있으니 안 읽은 수를 다시 읽는다
		send(memberId, emitter, SseEmitter.event().name("ready").data("{}", MediaType.APPLICATION_JSON));
		return emitter;
	}

	/** 이 인스턴스에 연결이 있으면 보낸다. 없으면 아무것도 안 함 (다른 인스턴스가 보냄) */
	public void deliver(NotificationPush.Sent n) {
		List<SseEmitter> list = byMember.get(n.memberId());
		if (list == null) {
			return;
		}
		for (SseEmitter e : list) {
			send(n.memberId(), e, SseEmitter.event().name("notification").id(String.valueOf(n.notificationId()))
					.data(n, MediaType.APPLICATION_JSON));
		}
	}

	@Scheduled(fixedDelay = 25_000)
	void ping() {
		byMember.forEach((member, list) -> list.forEach(e -> send(member, e, SseEmitter.event().comment("ping"))));
	}

	/** 열린 연결 수 (테스트·관찰용) */
	public int connections() {
		return byMember.values().stream().mapToInt(List::size).sum();
	}

	private volatile boolean running;

	@Override
	public void start() {
		running = true;
	}

	/**
	 * 앱을 내릴 때 웹 서버보다 먼저 연결을 닫는다 (phase가 가장 커서 가장 먼저 멈춤). 열린 SSE가 남아 있으면 graceful shutdown이
	 * 끝나지 않은 요청으로 보고 제한 시간(10초)을 다 기다린다. 웹 서버가 내려간 뒤 닫으면 응답 객체가 이미 회수돼 예외가 난다
	 * (2026-11-30 실제 앱 확인). 화면은 곧 다른 인스턴스(또는 다시 뜬 앱)로 다시 붙는다.
	 */
	@Override
	public void stop() {
		running = false;
		closeAll();
	}

	@Override
	public boolean isRunning() {
		return running;
	}

	@Override
	public int getPhase() {
		return Integer.MAX_VALUE;
	}

	void closeAll() {
		byMember.values().forEach(list -> list.forEach(e -> {
			try {
				e.complete();
			} catch (RuntimeException ignored) {
				// 이미 끊긴 연결
			}
		}));
		byMember.clear();
	}

	private void send(long memberId, SseEmitter emitter, SseEmitter.SseEventBuilder event) {
		try {
			emitter.send(event);
		} catch (IOException | IllegalStateException e) {
			// 탭을 닫았거나 이미 끝난 연결. 정상적인 일이라 debug로만
			log.debug("알림 스트림 끊김 member={}: {}", memberId, e.toString());
			remove(memberId, emitter);
			emitter.complete(); // 오류로 끝내면 오류 처리기를 한 번 더 거친다. 이미 끊긴 연결이라 조용히 닫기만
		}
	}

	private void remove(long memberId, SseEmitter emitter) {
		byMember.computeIfPresent(memberId, (k, list) -> {
			list.remove(emitter);
			return list.isEmpty() ? null : list;
		});
	}
}
