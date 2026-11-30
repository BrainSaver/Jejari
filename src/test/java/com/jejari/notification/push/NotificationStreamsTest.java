package com.jejari.notification.push;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import tools.jackson.databind.json.JsonMapper;

/** 알림 SSE: 내 연결에만 가는지, 끊긴 연결을 치우는지, Redis가 죽어도 이 인스턴스에는 가는지 (인프라 없이) */
class NotificationStreamsTest {

	final NotificationStreams streams = new NotificationStreams();

	@RestController
	class Probe {
		@GetMapping("/s/{member}")
		SseEmitter open(@PathVariable long member) {
			return streams.open(member);
		}
	}

	final MockMvc mvc = MockMvcBuilders.standaloneSetup(new Probe()).build();

	static NotificationPush.Sent offer(long id, long member) {
		return new NotificationPush.Sent(id, member, "WAITLIST_OFFER", "RESERVATION", 900L + id);
	}

	@Test
	void 붙으면_ready_그다음_내_알림만_온다() throws Exception {
		MvcResult mine = mvc.perform(get("/s/1")).andExpect(request().asyncStarted()).andReturn();
		MvcResult other = mvc.perform(get("/s/2")).andExpect(request().asyncStarted()).andReturn();

		streams.deliver(offer(10, 1));
		streams.closeAll();

		String body = mine.getResponse().getContentAsString();
		assertThat(body).startsWith("event:ready\n");
		assertThat(body).contains("event:notification\nid:10\n").contains("\"type\":\"WAITLIST_OFFER\"")
				.contains("\"refId\":910");
		assertThat(other.getResponse().getContentAsString()).doesNotContain("notification");
	}

	@Test
	void 회원당_연결은_다섯_개까지_오래된_것부터_닫는다() throws Exception {
		for (int i = 0; i < NotificationStreams.MAX_PER_MEMBER + 2; i++) {
			mvc.perform(get("/s/3"));
		}
		assertThat(streams.connections()).isEqualTo(NotificationStreams.MAX_PER_MEMBER);
	}

	@Test
	void 연결이_없는_회원에게_보내도_아무_일_없다() {
		streams.deliver(offer(11, 99));
		assertThat(streams.connections()).isZero();
	}

	@Test
	void Redis가_죽으면_이_인스턴스_연결에라도_보낸다() throws Exception {
		MvcResult mine = mvc.perform(get("/s/4")).andReturn();
		StringRedisTemplate redis = mock(StringRedisTemplate.class);
		doThrow(new RedisConnectionFailureException("down")).when(redis).convertAndSend(eq(RedisNotificationPush.CHANNEL),
				anyString());
		RedisNotificationPush push = new RedisNotificationPush(redis, streams, JsonMapper.builder().build());

		push.sent(List.of(offer(12, 4)));
		streams.closeAll();

		verify(redis).convertAndSend(eq(RedisNotificationPush.CHANNEL), anyString());
		assertThat(mine.getResponse().getContentAsString()).contains("id:12");
	}

	@Test
	void Redis로_받은_메시지를_내_연결에_내려준다() throws Exception {
		MvcResult mine = mvc.perform(get("/s/5")).andReturn();
		JsonMapper json = JsonMapper.builder().build();
		RedisNotificationPush push = new RedisNotificationPush(mock(StringRedisTemplate.class), streams, json);

		byte[] body = json.writeValueAsBytes(offer(13, 5));
		push.onMessage(new org.springframework.data.redis.connection.DefaultMessage(
				RedisNotificationPush.CHANNEL.getBytes(), body), null);
		streams.closeAll();

		assertThat(mine.getResponse().getContentAsString()).contains("id:13").contains("\"memberId\":5");
	}
}
