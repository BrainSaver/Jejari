package com.jejari.group;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import com.jejari.auth.AuthErrorCode;
import com.jejari.common.config.AppPolicy;
import com.jejari.common.error.BusinessException;
import com.jejari.common.error.ErrorCode;
import com.jejari.common.hmac.Pseudonymizer;
import com.jejari.common.pii.PiiCipher;
import com.jejari.group.GroupApplyService.ApplyCommand;
import com.jejari.group.GroupApplyService.PassengerInput;
import com.jejari.member.GuestGuard;
import com.jejari.train.RunInfo;
import com.jejari.train.TrainRunReader;

/**
 * 대표자 자격 검사 (GroupApplyService.checkRep). 정지·제한 회원이 "번호 불일치"가 아니라 제 오류를 받는지 본다.
 * DB·Redis 없이 돌도록 조회만 흉내 낸다. 검사는 Redis 잠금·저장보다 앞이라, 막히면 아무것도 쓰지 않는다.
 */
class GroupApplyRepCheckTest {

	static final long MEMBER = 42;
	static final long RUN = 9001;
	static final String REP_PHONE = "01012345678";
	static final String REP_HASH = "hash-rep";
	static final LocalDateTime NOW = LocalDateTime.of(2026, 11, 30, 12, 0);

	JdbcTemplate jdbc = mock(JdbcTemplate.class);
	StringRedisTemplate redis = mock(StringRedisTemplate.class);
	GroupApplyService service;

	@BeforeEach
	void setUp() {
		TrainRunReader runs = mock(TrainRunReader.class);
		when(runs.find(RUN)).thenReturn(Optional.of(new RunInfo(RUN, 1, "KTX", RunInfo.ON_SALE, null, null,
				NOW.toLocalDate().plusDays(45), NOW.plusDays(45), null, Map.of("A", 1, "B", 2))));
		when(jdbc.queryForList(eq("SELECT sale_open_at FROM train_run WHERE run_id = ?"), eq(LocalDateTime.class), any()))
				.thenReturn(List.of(NOW.minusDays(1)));

		AppPolicy policy = mock(AppPolicy.class);
		when(policy.getLong(AppPolicy.GROUP_MIN_SIZE)).thenReturn(11L);
		when(policy.getLong(AppPolicy.GROUP_MAX_SIZE)).thenReturn(200L);

		Pseudonymizer pseudonymizer = mock(Pseudonymizer.class);
		when(pseudonymizer.phone(anyString())).thenAnswer(inv -> REP_PHONE.equals(inv.getArgument(0)) ? REP_HASH
				: "hash-" + inv.getArgument(0));

		service = new GroupApplyService(jdbc, mock(TransactionTemplate.class), redis, runs, mock(GroupAllocator.class),
				mock(GuestGuard.class), mock(PiiCipher.class), pseudonymizer, policy,
				Clock.fixed(NOW.atZone(ZoneId.of("Asia/Seoul")).toInstant(), ZoneId.of("Asia/Seoul")));
	}

	@Test
	void 정지_회원은_번호_불일치가_아니라_AUTH_BANNED() {
		member("BANNED", REP_HASH); // 번호는 맞아도
		assertRejected(AuthErrorCode.AUTH_BANNED);
	}

	@Test
	void 제한_회원은_GROUP_REP_RESTRICTED() {
		member("RESTRICTED", REP_HASH);
		assertRejected(GroupErrorCode.GROUP_REP_RESTRICTED);
	}

	@Test
	void 정상_회원이_번호가_다르면_그대로_번호_불일치() {
		member("ACTIVE", "hash-other");
		assertRejected(GroupErrorCode.GROUP_REP_PHONE_MISMATCH);
	}

	@Test
	void 회원_행이_없으면_번호_불일치() {
		when(jdbc.queryForList("SELECT status, phone_hash FROM member WHERE member_id = ?", MEMBER)).thenReturn(List.of());
		assertRejected(GroupErrorCode.GROUP_REP_PHONE_MISMATCH);
	}

	private void member(String status, String phoneHash) {
		Map<String, Object> row = new HashMap<>();
		row.put("STATUS", status);
		row.put("PHONE_HASH", phoneHash);
		when(jdbc.queryForList("SELECT status, phone_hash FROM member WHERE member_id = ?", MEMBER)).thenReturn(List.of(row));
	}

	private void assertRejected(ErrorCode code) {
		assertThatThrownBy(() -> service.apply(MEMBER, command())).isInstanceOf(BusinessException.class)
				.extracting(e -> ((BusinessException) e).getErrorCode()).isEqualTo(code);
		verify(redis, never()).opsForValue(); // 잠금·저장 전에 막힘
		verify(jdbc, never()).update(anyString(), any(Object[].class));
	}

	private static ApplyCommand command() {
		List<PassengerInput> pax = new ArrayList<>();
		pax.add(new PassengerInput("대표자", REP_PHONE, false, "ADULT", true));
		for (int i = 1; i < 11; i++) {
			pax.add(new PassengerInput("탑승자", "0102000" + String.format("%04d", i), false, "ADULT", false));
		}
		return new ApplyCommand(RUN, "A", "B", true, pax);
	}

}
