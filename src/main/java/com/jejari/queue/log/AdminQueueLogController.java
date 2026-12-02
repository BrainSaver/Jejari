package com.jejari.queue.log;

import java.time.Clock;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * 관리자 실시간 현황(A-04)의 "대기열 다시 보기" 카드가 쓰는 queue_log 조회. 읽기 전용이고 회원 번호 외 개인정보가 없어
 * 현황과 같은 VIEWER 권한이다.
 */
@Tag(name = "관리자 · 대시보드", description = "ADM-03 실시간 예매 현황")
@RestController
@RequestMapping("/api/v1/admin/queue-log")
@PreAuthorize("hasAuthority('ADMIN_VIEWER')")
public class AdminQueueLogController {

	private final QueueLogReader reader;
	private final Clock clock;

	public AdminQueueLogController(QueueLogReader reader, Clock clock) {
		this.reader = reader;
		this.clock = clock;
	}

	/** 운행 하나의 최근 진입 (기본 2만, 최대 5만 건). 넘치면 truncated = true이고 오래된 쪽이 잘린다 */
	@GetMapping("/runs/{runId}")
	public QueueLogReader.Timeline timeline(@PathVariable long runId, @RequestParam(required = false) Integer limit) {
		return reader.timeline(runId, limit, clock.millis());
	}
}
