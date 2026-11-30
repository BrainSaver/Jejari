package com.jejari.chat;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import com.jejari.common.error.CommonErrorCode;
import com.jejari.common.error.RetryAfterException;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

/** 챗봇 대기실: 요청 스레드를 붙잡지 않고, 동시 수·줄 길이를 넘으면 바로 돌려보낸다 */
class ChatGateTest {

	ChatGate gate;

	ChatGate gate(int threads, int capacity, long maxWaitMs, long deadlineMs) {
		return gate = new ChatGate(new SimpleMeterRegistry(), threads, capacity, maxWaitMs, deadlineMs);
	}

	@AfterEach
	void stop() {
		gate.destroy();
	}

	@Test
	void 일꾼이_답하고_요청_스레드는_바로_돌아온다() throws Exception {
		ChatGate g = gate(2, 4, 5000, 25000);
		CountDownLatch release = new CountDownLatch(1);
		var f = g.submit(deadline -> {
			await(release);
			return "ok";
		});
		assertThat(f).isNotDone();
		release.countDown();
		assertThat(f.get(2, TimeUnit.SECONDS)).isEqualTo("ok");
	}

	@Test
	void 마감은_줄에_들어온_때부터_정해진_시간_뒤다() throws Exception {
		ChatGate g = gate(1, 1, 5000, 25000);
		long before = System.nanoTime();
		long deadline = g.submit(d -> d).get(2, TimeUnit.SECONDS);
		assertThat(deadline - before).isBetween(TimeUnit.SECONDS.toNanos(24), TimeUnit.SECONDS.toNanos(26));
	}

	@Test
	void 일꾼과_줄이_다_차면_바로_503과_Retry_After() {
		ChatGate g = gate(2, 1, 5000, 25000);
		CountDownLatch release = new CountDownLatch(1);
		g.submit(d -> await(release));
		g.submit(d -> await(release)); // 일꾼 2명 사용 중
		g.submit(d -> "a");            // 줄 1칸 가득
		try {
			assertThatThrownBy(() -> g.submit(d -> "b")).isInstanceOfSatisfying(RetryAfterException.class, e -> {
				assertThat(e.getErrorCode()).isEqualTo(CommonErrorCode.SERVICE_UNAVAILABLE);
				assertThat(e.retryAfterSec()).isEqualTo(ChatGate.RETRY_AFTER_SEC);
				assertThat(e.getMessage()).isEqualTo(ChatGate.BUSY_MESSAGE);
			});
			assertThat(g.busyCount()).isEqualTo(1);
		} finally {
			release.countDown();
		}
	}

	@Test
	void 줄에서_너무_오래_기다린_질문은_모델을_부르지_않고_돌려보낸다() throws Exception {
		ChatGate g = gate(1, 2, 50, 25000);
		CountDownLatch release = new CountDownLatch(1);
		boolean[] ran = { false };
		g.submit(d -> await(release));
		var late = g.submit(d -> {
			ran[0] = true;
			return "x";
		});
		Thread.sleep(150);
		release.countDown();
		assertThatThrownBy(() -> late.get(2, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
				.hasCauseInstanceOf(RetryAfterException.class);
		assertThat(ran[0]).isFalse();
	}

	@Test
	void 동시에_답하는_질문은_일꾼_수를_넘지_않는다() throws Exception {
		ChatGate g = gate(3, 50, 5000, 25000);
		java.util.concurrent.atomic.AtomicInteger now = new java.util.concurrent.atomic.AtomicInteger();
		java.util.concurrent.atomic.AtomicInteger peak = new java.util.concurrent.atomic.AtomicInteger();
		java.util.List<java.util.concurrent.CompletableFuture<Integer>> fs = new java.util.ArrayList<>();
		for (int i = 0; i < 20; i++) {
			fs.add(g.submit(d -> {
				peak.accumulateAndGet(now.incrementAndGet(), Math::max);
				try {
					Thread.sleep(20);
				} catch (InterruptedException e) {
					Thread.currentThread().interrupt();
				}
				return now.decrementAndGet();
			}));
		}
		for (var f : fs) {
			f.get(5, TimeUnit.SECONDS);
		}
		assertThat(peak.get()).isLessThanOrEqualTo(3);
	}

	private static String await(CountDownLatch l) {
		try {
			l.await(5, TimeUnit.SECONDS);
		} catch (InterruptedException e) {
			Thread.currentThread().interrupt();
		}
		return "done";
	}
}
