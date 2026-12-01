package com.jejari.auth.admin;

import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.util.Optional;

import org.junit.jupiter.api.Test;

import com.jejari.auth.AdminRole;
import com.jejari.auth.admin.AdminAccountRepository.AdminAccount;
import com.jejari.member.password.PasswordHasher;

/** 시연용 관리자 비밀번호 덮어쓰기: 값이 있을 때만, 있는 계정만, 규칙 검사 없이 */
class AdminPasswordResetTest {

	final AdminAccountRepository accounts = mock(AdminAccountRepository.class);
	final PasswordHasher hasher = mock(PasswordHasher.class);

	@Test
	void 값이_있으면_짧은_비밀번호도_해시해서_덮어쓴다() {
		when(accounts.findByLoginId("admin")).thenReturn(Optional.of(new AdminAccount(1L, "$old", AdminRole.SUPERVISOR, "ACTIVE")));
		when(hasher.hash("1234")).thenReturn(new PasswordHasher.Hashed("$argon2id$new", "m=1", "p1"));
		new AdminPasswordReset(accounts, hasher, "Admin", "1234").run(null);
		verify(accounts).setPassword(1L, "$argon2id$new");
	}

	@Test
	void 값이_없거나_계정이_없으면_아무것도_안_한다() {
		new AdminPasswordReset(accounts, hasher, "", "").run(null);
		new AdminPasswordReset(accounts, hasher, "admin", "").run(null);
		when(accounts.findByLoginId("nobody")).thenReturn(Optional.empty());
		new AdminPasswordReset(accounts, hasher, "nobody", "1234").run(null);
		verify(accounts, never()).setPassword(anyLong(), anyString());
	}
}
