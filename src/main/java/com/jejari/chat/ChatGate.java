package com.jejari.chat;

import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongFunction;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import com.jejari.common.error.CommonErrorCode;
import com.jejari.common.error.RetryAfterException;

import io.micrometer.core.instrument.FunctionCounter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;

/**
 * 챗봇 대기실 (벌크헤드). 챗봇 질문은 Tomcat 요청 스레드가 아니라 <b>전용 일꾼 N명</b>이 처리한다.
 *
 * <p>왜: 질문 하나가 Groq를 최대 4번(도구 3바퀴 + 마지막 답) 부르고, 한 번에 최대 20초를 기다린다. 예전에는 그동안 요청 스레드를
 * 붙잡아서 질문이 몰리면 예매·대기열 요청과 같은 스레드 200개를 나눠 쓰다 다 차 버릴 수 있었다 (IP별 한도만 있고 전체 동시 수
 * 한도가 없었음). 지금은
 * <ul>
 *   <li>요청 스레드는 줄에 넣자마자 풀려난다 (컨트롤러가 CompletableFuture를 돌려줌, 서블릿 비동기). 챗봇이 아무리 몰려도 예매
 *       스레드를 쓰지 않는다</li>
 *   <li>동시에 답하는 질문은 {@code jejari.chat.max-concurrent}(기본 16)개까지. Groq 무료 한도도 그 이상은 못 받는다</li>
 *   <li>줄은 {@code jejari.chat.queue-capacity}(기본 32)까지. 넘거나 줄에서 {@code queue-wait-ms}(기본 5초)를 넘게 기다리면
 *       Groq를 부르지 않고 바로 503 + {@code Retry-After}</li>
 *   <li>질문 하나의 전체 마감은 줄에 들어온 때부터 {@code jejari.chat.deadline-ms}(기본 25초). Spring 비동기 기본 시간
 *       (30초)보다 짧아 일꾼이 응답이 끊긴 질문을 붙잡고 있지 않는다. 마감은 {@link ChatService#reply}가 지킨다</li>
 * </ul>
 * 지표: {@code jejari_chat_queue_size}, {@code jejari_chat_active}, {@code jejari_chat_busy_total}.
 */
@Component
public class ChatGate implements DisposableBean {

	private static final Logger log = LoggerFactory.getLogger(ChatGate.class);
	static final long RETRY_AFTER_SEC = 10;
	static final String BUSY_MESSAGE = "지금 질문이 많이 몰려서 조금 바빠요. 10초쯤 뒤에 다시 물어봐 주시겠어요?";

	private final ThreadPoolExecutor workers;
	private final long maxWaitMs;
	private final long deadlineMs;
	private final AtomicLong busy = new AtomicLong();

	public ChatGate(MeterRegistry meters, @Value("${jejari.chat.max-concurrent:16}") int threads,
			@Value("${jejari.chat.queue-capacity:32}") int capacity,
			@Value("${jejari.chat.queue-wait-ms:5000}") long maxWaitMs,
			@Value("${jejari.chat.deadline-ms:25000}") long deadlineMs) {
		int n = Math.max(1, threads);
		this.maxWaitMs = maxWaitMs;
		this.deadlineMs = deadlineMs;
		this.workers = new ThreadPoolExecutor(n, n, 0, TimeUnit.MILLISECONDS,
				new ArrayBlockingQueue<>(Math.max(1, capacity)), r -> {
					Thread t = new Thread(r, "chat-gate");
					t.setDaemon(true);
					return t;
				}, new ThreadPoolExecutor.AbortPolicy());
		Gauge.builder("jejari.chat.queue.size", workers, w -> w.getQueue().size())
				.description("챗봇 대기실에서 기다리는 질문 수").register(meters);
		Gauge.builder("jejari.chat.active", workers, ThreadPoolExecutor::getActiveCount)
				.description("지금 답하고 있는 챗봇 질문 수").register(meters);
		FunctionCounter.builder("jejari.chat.busy", busy, AtomicLong::get)
				.description("챗봇 대기실이 가득 차거나 너무 오래 기다려 돌려보낸 수").register(meters);
		log.info("챗봇 대기실: 일꾼 {}명, 줄 {}개, 최대 대기 {}ms, 질문당 마감 {}ms", n, capacity, maxWaitMs, deadlineMs);
	}

	/**
	 * 줄에 넣고 바로 돌아온다. 줄이 가득 차면 즉시 {@link RetryAfterException}.
	 * work는 마감 시각({@link System#nanoTime()} 기준)을 받아 그 전에 끝내야 한다.
	 */
	public <T> CompletableFuture<T> submit(LongFunction<T> work) {
		CompletableFuture<T> out = new CompletableFuture<>();
		long enqueued = System.nanoTime();
		long deadline = enqueued + TimeUnit.MILLISECONDS.toNanos(deadlineMs);
		Map<String, String> mdc = MDC.getCopyOfContextMap(); // traceId를 일꾼 스레드로
		try {
			workers.execute(() -> {
				if (mdc != null) {
					MDC.setContextMap(mdc);
				}
				try {
					if ((System.nanoTime() - enqueued) / 1_000_000 > maxWaitMs) {
						out.completeExceptionally(rejected()); // 줄에서 너무 오래 기다림: Groq를 부르지 않는다
						return;
					}
					out.complete(work.apply(deadline));
				} catch (Throwable e) {
					out.completeExceptionally(e);
				} finally {
					MDC.clear();
				}
			});
		} catch (RejectedExecutionException e) {
			throw rejected();
		}
		return out;
	}

	private RetryAfterException rejected() {
		busy.incrementAndGet();
		return new RetryAfterException(CommonErrorCode.SERVICE_UNAVAILABLE, BUSY_MESSAGE, RETRY_AFTER_SEC);
	}

	long busyCount() {
		return busy.get();
	}

	@Override
	public void destroy() {
		workers.shutdownNow();
	}
}
