package com.jejari.notification;

import java.time.Clock;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.jdbc.core.JdbcTemplate;

import com.jejari.notification.push.NotificationPush;
import com.jejari.notification.push.NotificationStreams;
import com.jejari.notification.push.RedisNotificationPush;

import tools.jackson.databind.json.JsonMapper;

/** 알림 빈. 스캐너·발송기는 테스트에서 끄고 {@code scanOnce()}·{@code dispatchOnce()}를 직접 부릅니다. */
@Configuration
public class NotificationConfig {

	@Bean
	NotificationPolicy notificationPolicy(JdbcTemplate jdbc) {
		return new NotificationPolicy(jdbc);
	}

	@Bean
	@ConditionalOnProperty(name = "jejari.notification.reminder-enabled", havingValue = "true", matchIfMissing = true)
	PayReminderScanner payReminderScanner(JdbcTemplate jdbc, NotificationPolicy policy, Clock clock) {
		return new PayReminderScanner(jdbc, policy, clock);
	}

	@Bean
	@ConditionalOnProperty(name = "jejari.notification.dispatcher-enabled", havingValue = "true", matchIfMissing = true)
	NotificationDispatcher notificationDispatcher(JdbcTemplate jdbc, NotificationPolicy policy, NotificationPush push) {
		return new NotificationDispatcher(jdbc, policy, push);
	}

	// ── 실시간 전달 (SSE). 알림함 화면·배지가 페이지를 옮기지 않아도 바로 바뀌게 ──

	@Bean
	NotificationStreams notificationStreams() {
		return new NotificationStreams();
	}

	@Bean
	RedisNotificationPush notificationPush(StringRedisTemplate redis, NotificationStreams streams, JsonMapper json) {
		return new RedisNotificationPush(redis, streams, json);
	}

	/** 모든 인스턴스가 같은 채널을 듣는다. Redis가 늦게 떠도 컨테이너가 다시 붙는다 */
	@Bean
	RedisMessageListenerContainer notificationPushListener(RedisConnectionFactory redis, RedisNotificationPush push) {
		RedisMessageListenerContainer c = new RedisMessageListenerContainer();
		c.setConnectionFactory(redis);
		c.addMessageListener(push, new ChannelTopic(RedisNotificationPush.CHANNEL));
		return c;
	}
}
