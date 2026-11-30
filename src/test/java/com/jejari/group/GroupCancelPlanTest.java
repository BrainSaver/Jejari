package com.jejari.group;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import java.util.Set;
import java.util.stream.IntStream;

import org.junit.jupiter.api.Test;

import com.jejari.common.error.BusinessException;
import com.jejari.group.GroupCancelService.Plan;

/** 단체 취소 판단 (§18.6a): 남는 인원이 기준(11명) 밑이면 전체 일괄 취소 */
class GroupCancelPlanTest {

	static List<Integer> active(int n) {
		return IntStream.rangeClosed(1, n).boxed().toList();
	}

	@Test
	void 남는_인원이_기준_이상이면_일부_취소() {
		Plan p = GroupCancelService.plan(active(13), 1, Set.of(12, 13), 11);
		assertThat(p.cancelAll()).isFalse();
		assertThat(p.cancelCount()).isEqualTo(2);
		assertThat(p.remainingCount()).isEqualTo(11);
	}

	@Test
	void 남는_인원이_기준_밑이면_전체_일괄_취소() {
		Plan p = GroupCancelService.plan(active(12), 1, Set.of(12, 11), 11);
		assertThat(p.cancelAll()).isTrue();
		assertThat(p.reason()).isEqualTo("BELOW_MIN");
		assertThat(p.cancelCount()).as("전체가 취소된다").isEqualTo(12);
		assertThat(p.remainingCount()).isZero();
	}

	@Test
	void 아무도_안_고르거나_전원을_고르면_전체_취소() {
		assertThat(GroupCancelService.plan(active(15), 1, Set.of(), 11).reason()).isEqualTo("ALL_SELECTED");
		assertThat(GroupCancelService.plan(active(11), 1, Set.copyOf(active(11)), 11).reason()).isEqualTo("ALL_SELECTED");
	}

	@Test
	void 대표자만_빠질_수는_없다() {
		assertThatThrownBy(() -> GroupCancelService.plan(active(15), 1, Set.of(1), 11))
				.isInstanceOf(BusinessException.class)
				.extracting(e -> ((BusinessException) e).getErrorCode()).isEqualTo(GroupErrorCode.GROUP_REP_CANNOT_LEAVE);
	}

	@Test
	void 대표자가_낀_일부_취소는_남는_인원과_상관없이_거절() {
		// 대표자가 못 타면 단체 전체 취소를 직접 고르게 한다 (대표자 검사가 인원 검사보다 먼저)
		assertThatThrownBy(() -> GroupCancelService.plan(active(12), 1, Set.of(1, 2), 11))
				.isInstanceOf(BusinessException.class)
				.extracting(e -> ((BusinessException) e).getErrorCode()).isEqualTo(GroupErrorCode.GROUP_REP_CANNOT_LEAVE);
	}

	@Test
	void 이미_취소했거나_없는_순번은_거절() {
		List<Integer> act = List.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13); // 12번은 이미 취소
		assertThatThrownBy(() -> GroupCancelService.plan(act, 1, Set.of(12), 11)).isInstanceOf(BusinessException.class);
	}
}
