package com.jejari.seat.web;

import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import org.junit.jupiter.api.Test;

import com.jejari.auth.ActorType;
import com.jejari.auth.AuthPrincipal;
import com.jejari.risk.check.InstantStepGuard;
import com.jejari.seat.SeatMapService;
import com.jejari.train.RunInfo;
import com.jejari.train.TrainLayoutReader;
import com.jejari.train.TrainRunReader;

/**
 * 좌석표를 보여 준 시각(§2.1-0b)은 X-Search-Auto 헤더와 상관없이 남는다. 헤더는 누구나 붙일 수 있어서, 빼 주면
 * 그것 하나로 선점 즉시 차단을 건너뛰었다 (12-02 점검)
 */
class SeatMapControllerTest {

	static final long RUN = 9001L;
	static final long TRAIN = 1L;
	static final long MEMBER = 42L;

	TrainRunReader runs = mock(TrainRunReader.class);
	TrainLayoutReader layouts = mock(TrainLayoutReader.class);
	SeatMapService seatMap = mock(SeatMapService.class);
	InstantStepGuard instant = mock(InstantStepGuard.class);
	SeatMapController controller = new SeatMapController(runs, layouts, seatMap);

	SeatMapControllerTest() {
		RunInfo run = mock(RunInfo.class);
		when(run.trainId()).thenReturn(TRAIN);
		when(runs.find(RUN)).thenReturn(Optional.of(run));
		when(seatMap.states(anyLong(), anyLong())).thenReturn(Map.of());
		when(layouts.layout(TRAIN)).thenReturn(new TrainLayoutReader.Layout(TRAIN, List.of()));
		controller.setInstantStepGuard(instant);
	}

	AuthPrincipal me() {
		return new AuthPrincipal(ActorType.MEMBER, MEMBER, "s");
	}

	@Test
	void 사람이_부른_좌석표는_본_시각을_남긴다() {
		controller.seats(me(), RUN, null, null, null, null);
		verify(instant).seatMapShown(MEMBER, RUN);
	}

	@Test
	void 화면이_스스로_다시_부른_표시를_붙여도_본_시각을_남긴다() {
		controller.seats(me(), RUN, null, null, null, "1");
		verify(instant).seatMapShown(MEMBER, RUN);
	}
}
