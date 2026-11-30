package com.jejari.notification.push;

import java.util.List;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.connection.Message;
import org.springframework.data.redis.connection.MessageListener;
import org.springframework.data.redis.core.StringRedisTemplate;

import tools.jackson.databind.json.JsonMapper;

/**
 * 앱이 여러 대일 때: 발송기는 아무 인스턴스에서나 돌고, 회원의 SSE 연결은 다른 인스턴스에 있을 수 있습니다.
 * 그래서 보낸 알림을 Redis Pub/Sub 채널 {@link #CHANNEL}에 올리고, 모든 인스턴스가 받아 자기 연결에만 내려 줍니다.
 *
 * <p>Pub/Sub은 키를 만들지 않아 메모리(noeviction)에 남는 것이 없습니다. 받는 쪽이 잠깐 끊겨 놓친 메시지는 사라지지만,
 * 알림 자체는 알림함에 있고 화면이 다시 붙을 때 안 읽은 수를 다시 읽으므로 잃는 것은 "즉시"뿐입니다.
 * Redis가 죽어 있으면 올리기를 포기하고 로그만 남깁니다 (발송·{@code sent_at}은 이미 끝난 뒤).
 */
public class RedisNotificationPush implements NotificationPush, MessageListener {

	private static final Logger log = LoggerFactory.getLogger(RedisNotificationPush.class);

	public static final String CHANNEL = "jejari:notification:sent";

	private final StringRedisTemplate redis;
	private final NotificationStreams streams;
	private final JsonMapper json;

	public RedisNotificationPush(StringRedisTemplate redis, NotificationStreams streams, JsonMapper json) {
		this.redis = redis;
		this.streams = streams;
		this.json = json;
	}

	@Override
	public void sent(List<Sent> sent) {
		for (Sent n : sent) {
			try {
				redis.convertAndSend(CHANNEL, json.writeValueAsString(n));
			} catch (RuntimeException e) {
				// 이 인스턴스의 연결에라도 바로 보낸다 (앱 1대면 이걸로 충분)
				log.warn("알림 실시간 전달을 Redis에 올리지 못해 이 인스턴스에만 보냄 id={}: {}", n.notificationId(), e.toString());
				streams.deliver(n);
			}
		}
	}

	@Override
	public void onMessage(Message message, byte[] pattern) {
		try {
			streams.deliver(json.readValue(message.getBody(), Sent.class));
		} catch (RuntimeException e) {
			log.warn("알림 실시간 메시지를 읽지 못함: {}", e.toString());
		}
	}
}
