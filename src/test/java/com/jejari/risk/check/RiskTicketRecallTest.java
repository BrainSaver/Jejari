package com.jejari.risk.check;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import com.jejari.common.error.BusinessException;
import com.jejari.reservation.ReservationCancelService;
import com.jejari.reservation.ReservationErrorCode;
import com.jejari.reservation.ReservationQueryService;
import com.jejari.reservation.ReservationQueryService.Detail;
import com.jejari.reservation.ReservationQueryService.Station;
import com.jejari.reservation.ReservationQueryService.Summary;
import com.jejari.risk.SubjectType;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

/** 걸린 이용자의 표 회수 (§7.5-11): 수상한 시간대 ± 30분에 결제한 표를 바로 취소, 출발한 표·실패는 건너뜀 */
class RiskTicketRecallTest {

	static final String HASH = "a".repeat(64);
	static final Instant NOW = Instant.parse("2026-12-01T05:00:00Z");

	JdbcTemplate jdbc;
	ReservationCancelService cancels;
	ReservationQueryService queries;
	RiskTicketRecall recall;

	@BeforeEach
	@SuppressWarnings("unchecked")
	void setUp() {
		jdbc = mock(JdbcTemplate.class);
		cancels = mock(ReservationCancelService.class);
		queries = mock(ReservationQueryService.class);
		ObjectProvider<ReservationCancelService> c = mock(ObjectProvider.class);
		when(c.getIfAvailable()).thenReturn(cancels);
		ObjectProvider<ReservationQueryService> q = mock(ObjectProvider.class);
		when(q.getIfAvailable()).thenReturn(queries);
		recall = spy(new RiskTicketRecall(jdbc, c, q, new SimpleMeterRegistry(), Clock.fixed(NOW, ZoneId.of("UTC")), true,
				Duration.ofMinutes(30)));
	}

	void departs(long reservationId, Instant at) {
		Summary s = new Summary(reservationId, "CONFIRMED", 1L, LocalDate.of(2026, 12, 2), "KTX 001",
				new Station("S1", "서울", at), new Station("S2", "부산", at.plusSeconds(9000)), 2, 100_000, NOW, NOW);
		when(queries.detail(anyLong(), eq(reservationId))).thenReturn(new Detail(s, List.of(), null, null, null));
	}

	@Test
	void 수상한_시간대에_결제한_표를_모두_취소한다() {
		doReturn(List.of(new RiskTicketRecall.Ticket(11, 7), new RiskTicketRecall.Ticket(12, 8))).when(recall)
				.tickets(99, SubjectType.CI, HASH);
		departs(11, NOW.plusSeconds(86400));
		departs(12, NOW.plusSeconds(86400));

		assertThat(recall.onCaseOpened(99, SubjectType.CI, HASH)).isEqualTo(2);
		verify(cancels).cancelForRisk(7, 11, 99);
		verify(cancels).cancelForRisk(8, 12, 99);
	}

	@Test
	void 이미_출발한_표는_두고_하나가_실패해도_나머지는_계속한다() {
		doReturn(List.of(new RiskTicketRecall.Ticket(11, 7), new RiskTicketRecall.Ticket(12, 7),
				new RiskTicketRecall.Ticket(13, 7))).when(recall).tickets(99, SubjectType.DEVICE, HASH);
		departs(11, NOW.minusSeconds(60)); // 이미 떠남
		departs(12, NOW.plusSeconds(3600));
		departs(13, NOW.plusSeconds(3600));
		when(cancels.cancelForRisk(7, 12, 99)).thenThrow(new BusinessException(ReservationErrorCode.RESERVATION_NOT_CONFIRMED));

		assertThat(recall.onCaseOpened(99, SubjectType.DEVICE, HASH)).isEqualTo(1);
		verify(cancels, never()).cancelForRisk(7, 11, 99);
		verify(cancels).cancelForRisk(7, 13, 99);
	}

	@Test
	@SuppressWarnings("unchecked")
	void 시간대는_케이스_구간_앞뒤_30분이고_끝은_케이스가_열린_시각까지() {
		Instant from = NOW.minus(Duration.ofMinutes(20));
		Instant to = NOW.minus(Duration.ofMinutes(10));
		when(jdbc.query(anyString(), any(RowMapper.class), eq(99L))).thenReturn(
				List.<Object>of((Object) new Timestamp[] {Timestamp.from(from), Timestamp.from(to), Timestamp.from(NOW)}));
		List<Object> got = new ArrayList<>();
		when(jdbc.query(anyString(), any(RowMapper.class), eq(HASH), any(), any())).thenAnswer(inv -> {
			got.add(inv.getArgument(0));
			got.add(inv.getArgument(3));
			got.add(inv.getArgument(4));
			return List.of();
		});

		assertThat(recall.tickets(99, SubjectType.CI, HASH)).isEmpty();
		assertThat((String) got.get(0)).contains("status = 'CONFIRMED'").contains("source <> 'GROUP'")
				.contains("SELECT member_id FROM member WHERE ci_hash = ?");
		assertThat(((Timestamp) got.get(1)).toInstant()).isEqualTo(from.minus(Duration.ofMinutes(30)));
		assertThat(((Timestamp) got.get(2)).toInstant()).isEqualTo(NOW.plus(Duration.ofMinutes(30))); // 구간 끝(10분 전)보다 늦은 열린 시각
	}

	@Test
	void 끄면_아무것도_하지_않는다() {
		@SuppressWarnings("unchecked")
		ObjectProvider<ReservationCancelService> c = mock(ObjectProvider.class);
		when(c.getIfAvailable()).thenReturn(cancels);
		@SuppressWarnings("unchecked")
		ObjectProvider<ReservationQueryService> q = mock(ObjectProvider.class);
		RiskTicketRecall off = new RiskTicketRecall(jdbc, c, q, new SimpleMeterRegistry(), Clock.systemUTC(), false,
				Duration.ofMinutes(30));
		assertThat(off.onCaseOpened(99, SubjectType.CI, HASH)).isZero();
		verify(cancels, never()).cancelForRisk(anyLong(), anyLong(), anyLong());
	}
}
