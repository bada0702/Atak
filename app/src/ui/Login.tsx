import { useState, type FormEvent } from 'react';
import { ApiError, login, offlineLogin, rememberOffline } from '../session';
import type { SessionInfo } from '../types';
import { BrandMark } from './icons';

export default function Login({ onLogin }: { onLogin(s: SessionInfo): void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const id = username.trim();
      let s: SessionInfo;
      try {
        s = await login(id, password);
        await rememberOffline(id, password, s).catch(() => { /* 기억 못 해도 로그인은 계속 */ });
      } catch (err) {
        // 서버에 닿지 않을 때만 단말에 기억한 계정으로 확인한다 (서버가 거절한 것은 그대로 알린다)
        if (!(err instanceof ApiError && err.status === 0)) throw err;
        s = await offlineLogin(id, password);
      }
      onLogin(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="login-screen">
      <div className="login-grid" aria-hidden />
      <form className="login-card glass glass-strong" onSubmit={submit}>
        <div className="login-brand">
          <BrandMark size={40} />
          <div>
            <div className="brand-name big">ATHENA</div>
            <div className="brand-sub">MOBILE · 소부대 전술 단말</div>
          </div>
        </div>
        <label className="field-label">아이디
          <input className="field" value={username} onChange={e => setUsername(e.target.value)}
            autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus required />
        </label>
        <label className="field-label">비밀번호
          <input className="field" type="password" value={password} onChange={e => setPassword(e.target.value)}
            autoComplete="current-password" required />
        </label>
        {error && <p className="form-error">{error}</p>}
        <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? '접속 중…' : '접속'}</button>
        <p className="small muted center">인가된 사용자만 접속할 수 있습니다. 단말을 잃어버리면 즉시 지휘소에 보고하세요.</p>
      </form>
    </div>
  );
}
