import { useEffect, useRef, useState } from 'react';
import { useGateway } from '../athena';
import { api } from '../core/api';
import { useTac } from '../core/tactical';
import { Empty, Eyebrow } from '../ui/common';
import { Page } from './Pages';

/**
 * AI 참모 (상황 확인 보조).
 * 게이트웨이가 내가 볼 수 있는 자료만으로 만든 상황 요약을 보여 주고, 질문하면 그 요약을 근거로 AI 가 답한다.
 * AI 가 꺼져 있어도 요약은 그대로 보인다. 참모는 확인만 한다 — 교전·행동 판단은 지휘계통.
 */
interface Ref { kind: 'target' | 'pos' | 'obj'; id: string; label: string }
interface Named { id: string; label?: string; name?: string; age_s: number | null; status?: string }
interface Brief {
  at: string;
  me: { lat: number; lon: number; accuracy?: number | null; age_s: number; source: string } | null;
  link: { athena: boolean; last_message_age_s: number | null; alert_level?: string };
  team: { total: number; stale: (Named & { user_id: string })[]; fresh: (Named & { user_id: string })[] };
  targets: { total: number; stale: Named[]; stale_count: number; enemies: (Named & { dist_nm?: number; bearing?: number })[]; enemy_count: number };
  tasks: { todo: Named[]; running: (Named & { phases: { name: string; at?: string }[] })[] };
  requests: Named[];
  sos: Named[];
  contacts: Named[];
  weather: { sea_state?: number; hs?: number; wind_kts?: number; wind_cardinal?: string; visibility_km?: number; air_temp?: number | null; impacts: string[] } | null;
}
interface AskResult { question: string; answer: string | null; refs: Ref[]; error: string | null; brief: Brief }
interface Turn { q: string; a?: string | null; refs?: Ref[]; error?: string | null; pending?: boolean }

const QUICK = [
  '내 위치정보 상태 확인해 줘',
  '응답 없는 팀원은?',
  '정보가 오래된 표적은?',
  '가장 가까운 적 표적은?',
  '내가 처리할 임무·요청은?',
  '진행 중 임무의 계획 단계는?',
];

const ago = (s: number | null | undefined) => {
  if (s == null) return '시각 미상';
  if (s < 60) return `${Math.max(0, Math.round(s))}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  return `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분 전`;
};

interface Props {
  onClose(): void;
  onShowTarget(id: string): void;
  onShowPosition(uid: string): void;
}

export default function Copilot({ onClose, onShowTarget, onShowPosition }: Props) {
  const tac = useTac();
  const { session, link, geo } = tac;
  const { data, error } = useGateway<{ brief: Brief; refs: Ref[] }>('/api/ai/brief', session.token, link.profile, 30_000);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [q, setQ] = useState('');
  const [brief, setBrief] = useState<Brief | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const busy = turns.some(t => t.pending);

  useEffect(() => { if (data?.brief) setBrief(data.brief); }, [data]);
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' }); }, [turns]);

  const go = (r: Ref) => (r.kind === 'pos' ? onShowPosition(r.id) : onShowTarget(r.id));

  const ask = async (text: string) => {
    const question = text.trim();
    if (!question || busy) return;
    setQ('');
    setTurns(ts => [...ts, { q: question, pending: true }]);
    const fix = geo.fix ? { lat: geo.fix.lat, lon: geo.fix.lon, accuracy: geo.fix.accuracy ?? null } : {};
    let done: Turn;
    try {
      const res = await api<AskResult>(session.token, '/api/ai/ask', { method: 'POST', body: JSON.stringify({ question, ...fix }) });
      setBrief(res.brief);
      done = { q: question, a: res.answer, refs: res.refs, error: res.error };
    } catch (e) {
      done = { q: question, error: e instanceof Error ? e.message : String(e) };
    }
    setTurns(ts => ts.map(t => (t.pending && t.q === question ? done : t)));
  };

  const b = brief;
  const todo = b ? b.tasks.todo.length + b.requests.length : 0;

  return (
    <Page eyebrow="AI COPILOT" title="AI 참모" sub="· 자료 확인 보조 · 판단은 지휘계통" onClose={onClose} className="ai-page">
      {/* 상황 요약: AI 없이 계산한 값 */}
      <section className="lg panel ai-brief">
        <Eyebrow right={<span className="muted">{b ? `${b.at.slice(11, 16)} 기준` : ''}</span>}>상황 요약</Eyebrow>
        {!b ? (
          <Empty title={error ? '요약을 받지 못했습니다' : '요약을 불러오는 중'}>{error || ''}</Empty>
        ) : (
          <>
            <div className="ai-cards">
              <div className={`ai-card ${!b.me || b.me.age_s >= 120 ? 'warn' : ''}`}>
                <span className="ai-k">내 위치</span>
                <b>{b.me ? ago(b.me.age_s) : '없음'}</b>
                <small>{b.me ? `${b.me.source}${b.me.accuracy != null ? ` · ±${Math.round(b.me.accuracy)}m` : ''}` : 'GPS 미수신'}</small>
              </div>
              <div className={`ai-card ${b.team.stale.length ? 'warn' : ''}`}>
                <span className="ai-k">응답 없는 팀원</span>
                <b>{b.team.stale.length}<small> / {b.team.total}명</small></b>
                <small>5분 이상 위치 없음</small>
              </div>
              <div className={`ai-card ${b.targets.stale_count ? 'warn' : ''}`}>
                <span className="ai-k">오래된 표적</span>
                <b>{b.targets.stale_count}<small> / {b.targets.total}개</small></b>
                <small>10분 이상 갱신 없음</small>
              </div>
              <div className={`ai-card ${todo || b.sos.length ? 'warn' : ''}`}>
                <span className="ai-k">처리할 일</span>
                <b>{todo}<small>건</small></b>
                <small>{b.sos.length ? `비상 ${b.sos.length}건 진행 중` : '임무 접수·요청'}</small>
              </div>
            </div>
            <div className="ai-line">
              <span className={`chip ${b.link.athena ? 'ok' : 'warn'}`}>ATHENA {b.link.athena ? '연결' : '끊김'}</span>
              {b.weather && (
                <span className="muted">
                  해상상태 {b.weather.sea_state ?? '-'} · 파고 {b.weather.hs ?? '-'}m · 바람 {b.weather.wind_cardinal || ''} {b.weather.wind_kts ?? '-'}kt
                  {b.weather.air_temp != null ? ` · 기온 ${Math.round(b.weather.air_temp)}℃` : ''}
                </span>
              )}
            </div>
            <BriefList title="응답 없는 팀원" items={b.team.stale.map(m => ({ ref: { kind: 'pos', id: m.user_id, label: m.name || '' }, sub: `마지막 위치 ${ago(m.age_s)}` }))} onGo={go} />
            <BriefList title="가까운 적·위험 표적" items={b.targets.enemies.slice(0, 4).map(t => ({
              ref: { kind: 'target', id: t.id, label: t.name || t.id },
              sub: t.dist_nm != null ? `${String(t.bearing).padStart(3, '0')}° ${t.dist_nm}NM · ${ago(t.age_s)}` : ago(t.age_s),
            }))} onGo={go} />
            <BriefList title="오래된 표적" items={b.targets.stale.slice(0, 4).map(t => ({ ref: { kind: 'target', id: t.id, label: t.name || t.id }, sub: `갱신 ${ago(t.age_s)}` }))} onGo={go} />
            <BriefList title="처리할 임무·요청" items={[...b.tasks.todo, ...b.requests].map(o => ({ ref: { kind: 'obj', id: o.id, label: o.label || '' }, sub: ago(o.age_s) }))} onGo={go} />
          </>
        )}
      </section>

      {/* 질문 */}
      <section className="lg panel ai-chat">
        <Eyebrow right={<span className="muted">ATHENA 자료 기준</span>}>질문</Eyebrow>
        <div className="ai-log" ref={log}>
          {turns.length === 0 && (
            <div className="ai-hint">
              지도와 공유 정보에 있는 사실만으로 답합니다. 교전·무장·행동 판단은 하지 않습니다.
            </div>
          )}
          {turns.map((t, i) => (
            <div key={i} className="ai-turn">
              <div className="ai-q">{t.q}</div>
              {t.pending ? <div className="ai-a muted">자료를 확인하는 중…</div> : (
                <div className="ai-a">
                  {t.a && <p>{t.a}</p>}
                  {t.error && <p className="ai-err">{t.error}</p>}
                  {!!t.refs?.length && (
                    <div className="ai-refs">
                      {t.refs.map(r => (
                        <button key={`${r.kind}:${r.id}`} type="button" className="ai-ref" onClick={() => go(r)}>{r.label} ↗</button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="ai-quick">
          {QUICK.map(x => <button key={x} type="button" className="ai-chip" disabled={busy || !link.online} onClick={() => ask(x)}>{x}</button>)}
        </div>
        <form className="ai-input" onSubmit={e => { e.preventDefault(); ask(q); }}>
          <input className="fld-input" value={q} maxLength={300} disabled={!link.online}
            placeholder={link.online ? '예: 마지막으로 수신한 정보가 언제야?' : '통신 두절 — 위 요약만 볼 수 있습니다'}
            onChange={e => setQ(e.target.value)} />
          <button type="submit" className="btn btn-primary" disabled={busy || !q.trim() || !link.online}>{busy ? '확인 중' : '묻기'}</button>
        </form>
      </section>
    </Page>
  );
}

function BriefList({ title, items, onGo }: { title: string; items: { ref: Ref; sub: string }[]; onGo(r: Ref): void }) {
  if (!items.length) return null;
  return (
    <div className="ai-list">
      <div className="sub-label">{title}</div>
      {items.map(({ ref, sub }) => (
        <button key={`${ref.kind}:${ref.id}`} type="button" className="ai-row" onClick={() => onGo(ref)}>
          <b>{ref.label}</b><span className="muted">{sub}</span>
        </button>
      ))}
    </div>
  );
}
