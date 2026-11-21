/**
 * 설정 > ATHENA 연동 (관리자 화면): 본체 연결 주소·TLS → 연결 상태 → 멀티캐스트 → AI 참모(Ollama).
 * 저장하면 게이트웨이가 다시 켜지지 않고 바로 적용한다 (/api/admin/settings/athena).
 * 멀티캐스트 패널은 Settings 가 넘겨준다 (관리자가 아니면 멀티캐스트만 보인다).
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError } from '../core/api';
import { useTac } from '../core/tactical';
import { Eyebrow } from '../ui/common';
import { Field, Seg } from '../ui/Sheet';

interface Cfg { athena_url: string; athena_verify_tls: boolean; ollama_url: string; ai_model: string; ai_timeout_s: number }
interface View {
  config: Cfg; defaults: Cfg; saved: (keyof Cfg)[]; ws_url: string;
  status: { connected: boolean; source: string; alert_level: string; last_message_age_s: number | null; targets: number };
  direct: { available: boolean; path: string | null };
}
const SOURCE_KO: Record<string, string> = {
  upstream: 'ATHENA 본체 WebSocket', direct: 'ATHENA v4 직접 연동 (DB)', multicast: '멀티캐스트 수신', disconnected: '연결 안 됨', none: '연결 전',
};
const age = (s: number | null) => (s == null ? '-' : s < 60 ? `${Math.round(s)}초 전` : s < 3600 ? `${Math.round(s / 60)}분 전` : `${Math.round(s / 3600)}시간 전`);
const trimUrl = (u: string) => u.trim().replace(/\/+$/, '');

export default function ServerPanel({ multicast }: { multicast?: ReactNode }) {
  const tac = useTac();
  const [view, setView] = useState<View | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const [tls, setTls] = useState(false);
  const [ai, setAi] = useState({ ollama_url: '', ai_model: '', ai_timeout_s: '' });
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);

  const fill = (v: View) => {
    setView(v);
    setUrl(v.config.athena_url); setTls(v.config.athena_verify_tls);
    setAi({ ollama_url: v.config.ollama_url, ai_model: v.config.ai_model, ai_timeout_s: String(v.config.ai_timeout_s) });
  };
  const load = useCallback((first = false) => {
    api<View>(tac.token, '/api/admin/settings/athena')
      .then(v => { if (first) fill(v); else setView(v); setErr(''); })
      .catch(e => setErr(e instanceof ApiError ? e.message : String(e)));
  }, [tac.token]);
  useEffect(() => {
    load(true);
    const t = window.setInterval(() => load(), 5000); // 연결 상태
    return () => window.clearInterval(t);
  }, [load]);

  const put = async (body: Partial<Cfg> | null, ok: string) => {
    setBusy(true);
    try {
      const v = await api<View>(tac.token, '/api/admin/settings/athena', body ? { method: 'PUT', body: JSON.stringify(body) } : { method: 'DELETE' });
      fill(v);
      tac.toast(ok, 'ok');
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
    } finally {
      setBusy(false);
    }
  };
  const runTest = async () => {
    setBusy(true); setTest(null);
    try {
      setTest(await api<{ ok: boolean; message: string }>(tac.token, '/api/admin/settings/athena/test',
        { method: 'POST', body: JSON.stringify({ athena_url: url, athena_verify_tls: tls }) }));
    } catch (e) {
      setTest({ ok: false, message: e instanceof ApiError ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  if (!view) return <><section className="lg panel"><Eyebrow>ATHENA · 본체 연결</Eyebrow><p className="small muted">{err || '불러오는 중…'}</p></section>{multicast}</>;
  const s = view.status;
  const linkDirty = trimUrl(url) !== view.config.athena_url || tls !== view.config.athena_verify_tls;
  const aiDirty = trimUrl(ai.ollama_url) !== view.config.ollama_url || ai.ai_model.trim() !== view.config.ai_model || Number(ai.ai_timeout_s) !== view.config.ai_timeout_s;

  return (
    <>
      <section className="lg panel">
        <Eyebrow right={<span className={`badge ${s.connected ? 'live' : 'order'}`}>{s.connected ? '수신 중' : '끊김'}</span>}>ATHENA · 본체 연결</Eyebrow>
        <div className="scroll">
          <Field label="ATHENA 서버 주소" hint={<>표적 수신 <span className="mono">{linkDirty ? '(저장 후 적용)' : view.ws_url}</span> · 부호·명령·지도 타일도 이 주소에서 받습니다</>}>
            <input className="fld-input mono" value={url} placeholder="https://127.0.0.1:5001" autoCapitalize="none"
              onChange={e => { setUrl(e.target.value); setTest(null); }} />
          </Field>
          <Field label="TLS 인증서 검증" hint="ATHENA 기본 인증서는 자체 서명이라 끕니다. 정식 인증서를 쓰면 켭니다">
            <Seg<'off' | 'on'> value={tls ? 'on' : 'off'} onChange={v => { setTls(v === 'on'); setTest(null); }}
              options={[{ v: 'off', label: '검증 안 함' }, { v: 'on', label: '검증' }]} />
          </Field>
          {test && <p className="small" style={{ color: test.ok ? 'var(--ok)' : 'var(--warn)' }}>{test.ok ? '✓ ' : '✕ '}{test.message}</p>}
          <p className="small muted">기본값(환경변수): <span className="mono">{view.defaults.athena_url}</span></p>
        </div>
        <div className="actions">
          <button type="button" className="btn" disabled={busy || !url.trim()} onClick={runTest}>연결 시험</button>
          <button type="button" className="btn btn-primary" disabled={busy || !linkDirty || !url.trim()}
            onClick={() => window.confirm(`ATHENA 연결 주소를 ${trimUrl(url)} 로 바꿀까요?\n표적 수신이 새 주소로 다시 연결됩니다.`)
              && put({ athena_url: url, athena_verify_tls: tls }, 'ATHENA 연결 저장 · 바로 다시 연결합니다')}>저장·적용</button>
        </div>
      </section>

      <section className="lg panel">
        <Eyebrow>STATUS · 연결 상태</Eyebrow>
        <div className="scroll">
          <dl className="kv">
            <dt>표적 출처</dt><dd>{SOURCE_KO[s.source] || s.source}</dd>
            <dt>ATHENA 표적</dt><dd className="mono">{s.targets}개</dd>
            <dt>마지막 수신</dt><dd>{age(s.last_message_age_s)}</dd>
            <dt>경계 단계</dt><dd className="mono">{s.alert_level}</dd>
            <dt>v4 직접 연동</dt><dd>{view.direct.available ? '사용 가능' : '사용 불가'} <span className="muted mono">{view.direct.path || ''}</span></dd>
          </dl>
          <p className="small muted">본체 WebSocket 이 끊기면 v4 직접 연동(같은 PC의 ATHENA DB) → 멀티캐스트 순으로 표적을 받습니다. 5초마다 새로 고칩니다.</p>
        </div>
      </section>

      {multicast}

      <section className="lg panel">
        <Eyebrow right={<span className={`badge ${view.config.ollama_url ? 'live' : 'off'}`}>{view.config.ollama_url ? '사용' : '꺼짐'}</span>}>AI · 참모 (Ollama)</Eyebrow>
        <div className="scroll">
          <Field label="Ollama 주소" hint="비우면 AI 없이 상황 요약만 합니다">
            <input className="fld-input mono" value={ai.ollama_url} placeholder="http://127.0.0.1:11434" autoCapitalize="none"
              onChange={e => setAi({ ...ai, ollama_url: e.target.value })} />
          </Field>
          <div className="fld-grid">
            <Field label="모델"><input className="fld-input mono" value={ai.ai_model} autoCapitalize="none" onChange={e => setAi({ ...ai, ai_model: e.target.value })} /></Field>
            <Field label="응답 대기 (초)"><input className="fld-input mono" inputMode="numeric" value={ai.ai_timeout_s} onChange={e => setAi({ ...ai, ai_timeout_s: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
          </div>
          <p className="small muted mono">기본값: {view.defaults.ollama_url || '(없음)'} · {view.defaults.ai_model} · {view.defaults.ai_timeout_s}초</p>
        </div>
        <div className="actions">
          {view.saved.length > 0 && (
            <button type="button" className="btn" disabled={busy}
              onClick={() => window.confirm('ATHENA 연결·AI 설정을 모두 환경변수 기본값으로 되돌릴까요?') && put(null, '기본값으로 되돌림')}>전체 기본값으로</button>
          )}
          <button type="button" className="btn btn-primary" disabled={busy || !aiDirty || !ai.ai_model.trim()}
            onClick={() => put({ ollama_url: ai.ollama_url, ai_model: ai.ai_model, ai_timeout_s: Number(ai.ai_timeout_s) }, 'AI 참모 설정 저장')}>저장·적용</button>
        </div>
      </section>
    </>
  );
}
