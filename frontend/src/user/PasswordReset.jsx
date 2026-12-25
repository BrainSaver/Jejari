import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { formatPhone } from '../lib/format.js';
import { post } from '../api/client.js';
import Icon from '../admin/Icon.jsx';
import { safeNext } from '../lib/safeNext.js';
import { PROVIDERS, maskPhone, pwRules } from './Signup.jsx';
import { BUSY_MESSAGE, isBusy } from '../lib/busy.js';

/**
 * 비밀번호 재설정 (AUTH-08, 로그인 화면의 [비밀번호를 잊으셨나요?]). 두 단계:
 *   1. POST /api/v1/auth/verify          {name, phone, provider} → 1회용 verificationToken (가입과 같은 모의 본인인증)
 *   2. POST /api/v1/auth/password/reset  {verificationToken, email, newPassword} → 로그인 화면으로
 * 비밀번호는 원문을 저장하지 않아 "찾아서 보여 주기"는 없고, 본인임을 다시 확인한 뒤 새로 정하는 것만 된다.
 * 서버는 이메일과 본인인증(이름+휴대폰)이 둘 다 맞는 계정만 바꾸고, 모든 기기의 로그인을 끊고, 로그인 잠금도 푼다.
 */
export default function PasswordReset() {
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const navigate = useNavigate();
  const [step, setStep] = useState(1);
  const [who, setWho] = useState({ name: '', phone: '', provider: 'MOCK_PASS' });
  const [token, setToken] = useState(null);
  const [acc, setAcc] = useState({ email: params.get('email') || '', pw1: '', pw2: '' });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const verify = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post('/api/v1/auth/verify', who);
      setToken(r.verificationToken);
      setStep(2);
    } catch (err) {
      setError(isBusy(err) ? BUSY_MESSAGE
        : err.code === 'AUTH_VERIFY_FAILED' ? '본인인증에 실패했어요. 가입할 때 넣은 이름과 휴대폰 번호를 확인해 주세요.' : err.message);
    } finally {
      setBusy(false);
    }
  };

  const rules = pwRules(acc.pw1, acc.email);
  const ok = rules.every((r) => r.ok) && acc.pw1 === acc.pw2;

  const reset = async (e) => {
    e.preventDefault();
    if (!ok) return;
    setBusy(true);
    setError(null);
    const email = acc.email.trim();
    try {
      await post('/api/v1/auth/password/reset', { verificationToken: token, email, newPassword: acc.pw1 });
      navigate(`/login?reset=1&email=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}`, { replace: true });
    } catch (err) {
      if (err.code === 'AUTH_RESET_MISMATCH') {
        // 토큰은 그대로라 이메일만 고쳐 다시 누르면 된다. 이름·번호가 틀렸다면 처음부터
        setError('이 본인인증 정보로 가입한 계정 중에 그 이메일이 없어요. 이메일을 확인하거나, 이름·번호가 틀렸다면 처음부터 다시 해 주세요.');
      } else if (err.code === 'AUTH_VERIFY_FAILED') {
        setError('본인인증 시간이 지났어요. 처음부터 다시 해 주세요.');
        setStep(1);
      } else if (err.code === 'AUTH_BANNED') {
        setError('이용이 정지된 계정이라 비밀번호를 바꿀 수 없어요.');
      } else setError(isBusy(err) ? BUSY_MESSAGE : err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="body" style={{ justifyContent: 'flex-start' }}>
      <p className="guide"><Icon name="info" /><span>가입할 때 한 본인인증을 다시 하고, 이메일과 새 비밀번호를 넣으면 바뀌어요.</span></p>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        {step === 1 ? (
          <>
            <li style={{ borderTop: '3px solid var(--ink)', paddingTop: 8, fontSize: 13, fontWeight: 700 }}>1 본인인증</li>
            <li style={{ borderTop: '3px solid var(--line)', paddingTop: 8, fontSize: 13, color: 'var(--faint)' }}>2 새 비밀번호</li>
          </>
        ) : (
          <>
            <li style={{ borderTop: '3px solid var(--go)', paddingTop: 8, fontSize: 13, color: 'var(--go-d)', fontWeight: 600 }}>✓ 본인인증</li>
            <li style={{ borderTop: '3px solid var(--ink)', paddingTop: 8, fontSize: 13, fontWeight: 700 }}>2 새 비밀번호</li>
          </>
        )}
      </ol>
      {error && <div className="alert stop" role="alert"><Icon name="info" /><span>{error}</span></div>}

      {step === 1 ? (
        <form className="stack" style={{ gap: 0 }} onSubmit={verify}>
          <h2 style={{ fontSize: 20, margin: '10px 0 4px' }}>비밀번호를 다시 정할게요</h2>
          <p className="mut" style={{ margin: '0 0 18px', fontSize: 14 }}>
            비밀번호는 암호화해 저장해서 원래 비밀번호를 알려 드릴 수는 없어요. 가입할 때 넣은 이름과 휴대폰 번호로 본인인증을 해 주세요.
          </p>
          <div className="field"><label htmlFor="nm">이름</label><input id="nm" value={who.name} onChange={(e) => setWho({ ...who, name: e.target.value })} required /></div>
          <div className="field">
            <label htmlFor="ph">휴대폰 번호</label>
            <input id="ph" inputMode="tel" maxLength={13} placeholder="010-1234-5678" value={who.phone} onChange={(e) => setWho({ ...who, phone: formatPhone(e.target.value) })} required />
          </div>
          <div className="field">
            <label htmlFor="mt">인증 수단</label>
            <select id="mt" value={who.provider} onChange={(e) => setWho({ ...who, provider: e.target.value })}>
              {PROVIDERS.map(([v, l]) => <option key={v} value={v}>{l} ({v})</option>)}
            </select>
          </div>
          <button className="btn ink" type="submit" disabled={busy}>{busy ? '인증하는 중…' : '인증하기'}</button>
        </form>
      ) : (
        <form className="stack" style={{ gap: 0 }} onSubmit={reset}>
          <div className="alert go" style={{ margin: '6px 0 16px' }}>
            <Icon name="info" /><span>본인인증을 마쳤어요. {who.name}, {maskPhone(who.phone)}</span>
          </div>
          <div className="field">
            <label htmlFor="em3">가입한 이메일</label>
            <input id="em3" type="email" autoComplete="username" value={acc.email} onChange={(e) => setAcc({ ...acc, email: e.target.value })} required />
          </div>
          <div className="field">
            <label htmlFor="npw1">새 비밀번호</label>
            <input id="npw1" type="password" autoComplete="new-password" value={acc.pw1} onChange={(e) => setAcc({ ...acc, pw1: e.target.value })} required />
            <ul style={{ listStyle: 'none', margin: '2px 0 0', padding: 0, fontSize: 12.5 }}>
              {rules.map((r) => (
                <li key={r.label} style={{ color: !acc.pw1 ? 'var(--mut)' : r.ok ? 'var(--go-d)' : 'var(--stop)', fontWeight: 700 }}>
                  {acc.pw1 ? (r.ok ? '✓ ' : '× ') : '· '}{r.label}
                </li>
              ))}
            </ul>
          </div>
          <div className="field">
            <label htmlFor="npw2">새 비밀번호 확인</label>
            <input id="npw2" type="password" autoComplete="new-password" value={acc.pw2} onChange={(e) => setAcc({ ...acc, pw2: e.target.value })} required />
            {acc.pw2 && acc.pw1 !== acc.pw2 && <span className="hint" style={{ color: 'var(--stop)', fontWeight: 700 }}>비밀번호가 서로 달라요.</span>}
          </div>
          <button className="btn" type="submit" disabled={busy || !ok}>{busy ? '바꾸는 중…' : '비밀번호 바꾸기'}</button>
        </form>
      )}
      <p className="mut" style={{ textAlign: 'center', margin: '6px 0 0', fontSize: 14 }}>
        비밀번호가 생각났나요? <Link className="link" to={`/login?next=${encodeURIComponent(next)}`}>로그인</Link>
      </p>
    </main>
  );
}
