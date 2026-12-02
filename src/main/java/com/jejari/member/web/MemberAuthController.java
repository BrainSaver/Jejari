package com.jejari.member.web;

import java.util.concurrent.CompletableFuture;

import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import io.swagger.v3.oas.annotations.tags.Tag;

import com.jejari.auth.web.TokenResponses;
import com.jejari.auth.web.TokenResponses.TokenResponse;
import com.jejari.common.hmac.Pseudonymizer;
import com.jejari.common.web.UserAgents;
import com.jejari.member.MemberAuthEnabled;
import com.jejari.member.login.LoginGate;
import com.jejari.member.login.LoginService;
import com.jejari.member.password.PasswordResetService;
import com.jejari.member.signup.SignupService;
import com.jejari.member.verify.MockIdentityProvider.Provider;
import com.jejari.member.verify.VerificationTokens;

import jakarta.servlet.http.HttpServletRequest;

/**
 * AUTH-01·02·03·08 본인인증·회원가입·로그인·비밀번호 재설정. 경로는 {@code /api/v1/auth/**} (로그인 없이 호출, SecurityConfig).
 * 모든 응답에 {@code Cache-Control: no-store} — 토큰·마스킹 정보가 브라우저·프록시 캐시에 남지 않게.
 */
@Tag(name = "회원 인증", description = "AUTH-01~04·08 본인인증·회원가입·로그인·토큰 재발급·로그아웃·비밀번호 재설정")
@RestController
@RequestMapping("/api/v1/auth")
@MemberAuthEnabled
public class MemberAuthController {

	private final SignupService signup;
	private final LoginService login;
	private final TokenResponses tokenResponses;
	private final ClientIpResolver ipResolver;
	private final Pseudonymizer pseudonymizer;
	private final LoginGate gate;
	private final PasswordResetService passwordReset;

	public MemberAuthController(SignupService signup, LoginService login, TokenResponses tokenResponses,
			ClientIpResolver ipResolver, Pseudonymizer pseudonymizer, LoginGate gate, PasswordResetService passwordReset) {
		this.gate = gate;
		this.passwordReset = passwordReset;
		this.signup = signup;
		this.login = login;
		this.tokenResponses = tokenResponses;
		this.ipResolver = ipResolver;
		this.pseudonymizer = pseudonymizer;
	}

	/** 1단계: 모의 본인인증 → 1회용 verificationToken (가입 또는 비밀번호 재설정에 한 번만 쓸 수 있음) */
	@PostMapping("/verify")
	public ResponseEntity<VerifyResponse> verify(@RequestBody VerifyRequest req, HttpServletRequest http) {
		VerificationTokens.Issued issued = signup.verify(req.name(), req.phone(), req.provider(), ipHash(http));
		return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-store")
				.body(new VerifyResponse(issued.token(), issued.expiresIn()));
	}

	/** 2단계: 가입. 로그인 세션은 주지 않는다 (가입 후 로그인 화면으로) */
	@PostMapping("/signup")
	public ResponseEntity<SignupResponse> signup(@RequestBody SignupRequest req, HttpServletRequest http) {
		String masked = signup.signup(req.verificationToken(), req.email(), req.password(), ipHash(http));
		return ResponseEntity.status(HttpStatus.CREATED).header(HttpHeaders.CACHE_CONTROL, "no-store")
				.body(new SignupResponse(masked));
	}

	/**
	 * AUTH-08 비밀번호 재설정 (모의 본인인증). 이메일과 본인인증(CI)이 둘 다 맞는 계정의 비밀번호를 바꾸고
	 * 모든 기기의 로그인을 끊는다. 로그인 세션은 주지 않는다 (로그인 화면으로)
	 */
	@PostMapping("/password/reset")
	public ResponseEntity<SignupResponse> resetPassword(@RequestBody PasswordResetRequest req, HttpServletRequest http) {
		String masked = passwordReset.reset(req.verificationToken(), req.email(), req.newPassword(), ipHash(http));
		return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-store").body(new SignupResponse(masked));
	}

	/**
	 * 로그인 → 액세스 토큰(본문) + 리프레시 토큰(HttpOnly·Secure·SameSite=Strict 쿠키).
	 * 로그인 대기실({@link LoginGate})의 일꾼이 처리하고, 이 요청 스레드는 바로 풀려난다 (서블릿 비동기).
	 * 대기실이 가득 차면 429 AUTH_LOGIN_BUSY + Retry-After
	 */
	@PostMapping("/login")
	public CompletableFuture<ResponseEntity<TokenResponse>> login(@RequestBody LoginRequest req, HttpServletRequest http) {
		String ip = ipHash(http), ua = userAgent(http);     // 요청 객체는 이 스레드에서만 읽는다
		boolean remember = Boolean.TRUE.equals(req.remember());
		return gate.submit(() -> tokenResponses.ok(login.login(req.email(), req.password(), ip, ua, remember)));
	}

	private String ipHash(HttpServletRequest http) {
		return pseudonymizer.ip(ipResolver.resolve(http));
	}

	/** 제어 문자 제거 + UTF-8 300바이트 (UserAgents, 보안 점검 2026-11-25 §2.3) */
	private static String userAgent(HttpServletRequest http) {
		return UserAgents.from(http);
	}

	// ---- 요청·응답. 비밀값이 든 요청은 toString에서 가린다 (실수로 로그에 찍혀도 새지 않게) ----

	public record VerifyRequest(String name, String phone, Provider provider) {
		@Override
		public String toString() {
			return "VerifyRequest[provider=" + provider + "]";
		}
	}

	public record VerifyResponse(String verificationToken, long expiresIn) {
		@Override
		public String toString() {
			return "VerifyResponse[expiresIn=" + expiresIn + "]";
		}
	}

	public record SignupRequest(String verificationToken, String email, String password) {
		@Override
		public String toString() {
			return "SignupRequest[***]";
		}
	}

	/** 가입·비밀번호 재설정 응답: 마스킹한 이메일 */
	public record SignupResponse(String email) {
	}

	public record PasswordResetRequest(String verificationToken, String email, String newPassword) {
		@Override
		public String toString() {
			return "PasswordResetRequest[***]";
		}
	}

	/** @param remember "로그인 상태 유지" (없으면 false) */
	public record LoginRequest(String email, String password, Boolean remember) {
		@Override
		public String toString() {
			return "LoginRequest[***]";
		}
	}
}
