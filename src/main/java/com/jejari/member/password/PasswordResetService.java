package com.jejari.member.password;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.util.List;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import com.jejari.auth.AuthErrorCode;
import com.jejari.common.error.BusinessException;
import com.jejari.common.error.CommonErrorCode;
import com.jejari.common.hmac.Pseudonymizer;
import com.jejari.common.pii.PiiMasker;
import com.jejari.member.AuthLimiter;
import com.jejari.member.AuthPolicy;
import com.jejari.member.MemberAuthEnabled;
import com.jejari.member.password.PasswordHasher.Hashed;
import com.jejari.member.signup.SignupService;
import com.jejari.member.verify.VerificationTokens;
import com.jejari.member.verify.VerifiedIdentity;

/**
 * 비밀번호 재설정 (모의 본인인증). 비밀번호를 잊은 회원이 가입 때와 같은 본인인증으로 새 비밀번호를 정한다.
 *
 * <pre>
 * 1. POST /auth/verify          이름·휴대폰 → 1회용 verificationToken (가입과 같은 입구)
 * 2. POST /auth/password/reset  {verificationToken, email, newPassword}
 *    IP 제한 → 이메일·비밀번호 규칙 → 토큰 확인(peek) → 이메일 + CI가 둘 다 맞는 회원 찾기 → Argon2id 해싱
 *    → 토큰 소비(GETDEL) → 한 트랜잭션: 비밀번호 교체 + 실패 수·잠금 초기화 + 모든 로그인 세션 끊기
 *    → Redis 실패 카운터 삭제
 * </pre>
 *
 * <ul>
 *   <li><b>이메일과 CI를 둘 다 맞춰야 한다.</b> 한 사람(같은 CI)이 계정을 여러 개 가질 수 있어서 CI만으로는 어느 계정인지
 *       모르고, 이메일만으로는 본인인지 모른다.</li>
 *   <li>메일·문자를 보내지 않으므로 ERD의 {@code password_reset_token}(확장 예정)은 쓰지 않는다. 본인인증 토큰이 그 역할을 한다.
 *       실제 본인인증(PASS 등)으로 바꿀 때는 {@code MockIdentityProvider}만 교체하면 이 흐름은 그대로다.</li>
 *   <li>모의 인증의 한계: 이름·휴대폰만 알면 누구나 인증을 통과하므로, 남의 이름·번호·이메일을 모두 알면 비밀번호를 바꿀 수 있다.
 *       시연용이고, 가입도 같은 수준이다.</li>
 *   <li>입력 실수(이메일 오타·비밀번호 규칙)로는 토큰을 잃지 않는다. 토큰은 해싱이 끝난 뒤에만 소비한다 (가입과 같은 순서).</li>
 *   <li>IP 제한은 가입과 같은 카운터 {@code rate:signup:{ipHash}}를 쓴다. 본인인증(verify)도 이 카운터를 올리므로
 *       "가입·재설정 합쳐 시간당 N번"이 된다 (Redis 키 패턴을 새로 만들지 않기 위해).</li>
 *   <li>재설정에 성공하면 로그인 잠금도 풀린다. 본인임을 증명했으니 15분을 더 기다릴 이유가 없다.</li>
 * </ul>
 */
@Service
@MemberAuthEnabled
public class PasswordResetService {
	private static final Logger log = LoggerFactory.getLogger(PasswordResetService.class);

	private final VerificationTokens tokens;
	private final PasswordHasher hasher;
	private final Pseudonymizer pseudonymizer;
	private final AuthLimiter limiter;
	private final AuthPolicy policy;
	private final JdbcTemplate jdbc;
	private final TransactionTemplate tx;
	private final Clock clock;

	public PasswordResetService(VerificationTokens tokens, PasswordHasher hasher, Pseudonymizer pseudonymizer,
			AuthLimiter limiter, AuthPolicy policy, JdbcTemplate jdbc, TransactionTemplate tx, Clock clock) {
		this.tokens = tokens;
		this.hasher = hasher;
		this.pseudonymizer = pseudonymizer;
		this.limiter = limiter;
		this.policy = policy;
		this.jdbc = jdbc;
		this.tx = tx;
		this.clock = clock;
	}

	/** @return 마스킹한 이메일 (응답용) */
	public String reset(String verificationToken, String rawEmail, String newPassword, String ipHash) {
		checkRate(ipHash);
		String email = SignupService.normalizeEmail(rawEmail);
		PasswordPolicy.validate(newPassword, email);
		String ciHash = tokens.peek(verificationToken).ciHash();
		long memberId = findMember(email, ciHash);

		Hashed hashed = hasher.hash(newPassword); // 느린 해시는 트랜잭션 밖에서
		VerifiedIdentity id = tokens.consume(verificationToken);
		try {
			tx.executeWithoutResult(st -> apply(memberId, email, id.ciHash(), hashed));
		} catch (RuntimeException e) {
			// 저장 실패(DB 바쁨, 그 사이 탈퇴·정지 등) → 바뀐 것이 없으니 토큰을 되돌려 다시 시도할 수 있게 (가입과 같음)
			try {
				tokens.restore(verificationToken, id);
			} catch (RuntimeException restoreFailed) {
				e.addSuppressed(restoreFailed);
			}
			throw e;
		}
		limiter.clearFailures(pseudonymizer.email(email)); // 커밋 뒤. 실패해도 잠금은 길어야 lock_minutes
		log.info("회원 {} 비밀번호 재설정 (모의 본인인증)", memberId);
		return PiiMasker.email(email);
	}

	/**
	 * 이메일·CI가 둘 다 맞고 비밀번호가 있는(=비회원이 아닌) 탈퇴하지 않은 회원.
	 * 없으면 이메일이 틀렸는지 인증이 틀렸는지 구분하지 않고 AUTH_RESET_MISMATCH. 정지 회원은 AUTH_BANNED.
	 */
	private long findMember(String email, String ciHash) {
		List<Member> rows = jdbc.query("""
				SELECT m.member_id, m.status
				  FROM member m JOIN member_credential c ON c.member_id = m.member_id
				 WHERE m.email = ? AND m.ci_hash = ? AND m.withdrawn_at IS NULL""",
				(rs, i) -> new Member(rs.getLong(1), rs.getString(2)), email, ciHash);
		if (rows.isEmpty()) {
			throw new BusinessException(AuthErrorCode.AUTH_RESET_MISMATCH);
		}
		Member m = rows.get(0);
		if ("BANNED".equals(m.status())) {
			throw new BusinessException(AuthErrorCode.AUTH_BANNED);
		}
		return m.memberId();
	}

	private void apply(long memberId, String email, String ciHash, Hashed hashed) {
		// 확인과 저장 사이에 탈퇴·정지·이메일 변경이 있었을 수 있으니 행을 잠그고 한 번 더 본다
		List<String> status = jdbc.queryForList("""
				SELECT status FROM member
				 WHERE member_id = ? AND email = ? AND ci_hash = ? AND withdrawn_at IS NULL FOR UPDATE""",
				String.class, memberId, email, ciHash);
		if (status.isEmpty()) {
			throw new BusinessException(AuthErrorCode.AUTH_RESET_MISMATCH);
		}
		if ("BANNED".equals(status.get(0))) {
			throw new BusinessException(AuthErrorCode.AUTH_BANNED);
		}
		jdbc.update("""
				UPDATE member_credential
				   SET password_hash = ?, hash_algo = ?, hash_params = ?, pepper_key_id = ?, needs_rehash = 'N',
				       password_changed_at = ?, failed_count = 0, locked_until = NULL, updated_at = SYSTIMESTAMP
				 WHERE member_id = ?""", hashed.hash(), PasswordHasher.ALGO, hashed.params(), hashed.pepperKeyId(),
				Timestamp.from(clock.instant()), memberId);
		// 비밀번호를 잊은 사이 누가 로그인해 있었을 수도 있다 → 모든 기기의 세션을 끊는다 (내 정보 변경과 같은 사유 코드)
		jdbc.update("""
				UPDATE auth_session SET revoked_at = SYSTIMESTAMP, revoke_reason = 'LOGOUT', updated_at = SYSTIMESTAMP
				 WHERE member_id = ? AND revoked_at IS NULL""", memberId);
	}

	private void checkRate(String ipHash) {
		long n = limiter.hit(AuthLimiter.signupRateKey(ipHash), Duration.ofHours(1));
		if (n > policy.limitFor(AuthPolicy.SIGNUP_RATE_PER_HOUR, ipHash)) {
			throw new BusinessException(CommonErrorCode.RATE_LIMITED);
		}
	}

	private record Member(long memberId, String status) {
	}
}
