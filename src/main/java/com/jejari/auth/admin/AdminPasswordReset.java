package com.jejari.auth.admin;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

import com.jejari.member.MemberAuthEnabled;
import com.jejari.member.password.PasswordHasher;

/**
 * 시연용 관리자 비밀번호 덮어쓰기 (임시, 12-01). 관리자 화면에 비밀번호 변경이 없어서 만든 것.
 * {@code JEJARI_ADMIN_RESET_ID}·{@code JEJARI_ADMIN_RESET_PASSWORD}가 둘 다 있으면 기동할 때 그 관리자의 비밀번호를 바꾼다.
 *
 * <p>시연에서 짧은 비밀번호(예: 1234)를 쓰려고 <b>비밀번호 규칙(PasswordPolicy)을 일부러 적용하지 않는다</b>.
 * 해시는 로그인과 같은 PasswordHasher(Argon2id + pepper)로 만든다. 값이 있는 동안은 기동할 때마다 다시 덮어쓰므로
 * 바꾼 뒤에는 .env에서 두 줄을 지운다. <b>프로젝트가 끝나면 이 클래스를 지운다</b> (최종 정리 목록).
 */
@Component
@MemberAuthEnabled
public class AdminPasswordReset implements ApplicationRunner {

	private static final Logger log = LoggerFactory.getLogger(AdminPasswordReset.class);

	private final AdminAccountRepository accounts;
	private final PasswordHasher hasher;
	private final String loginId;
	private final String password;

	public AdminPasswordReset(AdminAccountRepository accounts, PasswordHasher hasher,
			@Value("${jejari.admin.reset.login-id:}") String loginId,
			@Value("${jejari.admin.reset.password:}") String password) {
		this.accounts = accounts;
		this.hasher = hasher;
		this.loginId = loginId;
		this.password = password;
	}

	@Override
	public void run(ApplicationArguments args) {
		if (loginId.isBlank() || password.isEmpty()) {
			return;
		}
		String id = AdminLoginService.normalizeOrNull(loginId);
		var account = id == null ? null : accounts.findByLoginId(id).orElse(null);
		if (account == null) {
			log.warn("JEJARI_ADMIN_RESET_ID의 관리자가 없어 비밀번호를 바꾸지 않았습니다");
			return;
		}
		accounts.setPassword(account.adminId(), hasher.hash(password).hash());
		log.warn("관리자 admin_id={}의 비밀번호를 .env 값으로 바꿨습니다 (시연용). .env의 JEJARI_ADMIN_RESET_* 두 줄을 지우세요",
				account.adminId());
	}
}
