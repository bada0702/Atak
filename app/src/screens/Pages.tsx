import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ORDER_STATE, shortTime, STAGE_KO, useGateway,
  type Channel, type ChannelMessage, type Environment, type EnvValues, type Incident, type Order, type Units,
} from '../athena';
import { distanceNm, pad3, parseTime, type GeoState } from '../geo';
import { isOwnShip, statusOf, targetLabel, TYPE_KO, type LinkState, type Profile, type SessionInfo, type Target } from '../types';
import { Empty, Eyebrow, LaterButton, mmss, TypeGlyph } from '../ui/common';
import StatusBar from '../ui/StatusBar';

export interface PageProps {
  session: SessionInfo;
  targets: Target[];
  geo: GeoState;
  link: LinkState;
  now: number;
  onProfile(p: Profile): void;
  onLogout(): void;
  onShowTarget(id: string): void;
}

function Page({ p, eyebrow, title, sub, children, className = '' }: {
  p: PageProps; eyebrow: string; title: string; sub?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <div className={`screen page ${className}`}>
      <StatusBar geo={p.geo} now={p.now} link={p.link} onProfile={p.onProfile} onLogout={p.onLogout}
        eyebrow={eyebrow} title={title} sub={sub} />
      <div className="page-body">{children}</div>
    </div>
  );
}

function useEnv(p: PageProps): { env: EnvValues | null; error: string | null } {
  const { data, error } = useGateway<Environment>('/api/athena/environment', p.session.token, p.link.profile, 60_000);
  const own = data?.points.find(pt => pt.kind === 'own') || data?.points[0];
  return { env: own?.env ?? null, error };
}

const PRIORITY_RANK: Record<string, number> = { HIGH: 0, MED: 1, LOW: 2 };

function activeIncident(list: Incident[] | undefined): Incident | null {
  const open = (list || []).filter(i => i.stage !== 'closed');
  open.sort((a, b) => (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3)
    || String(b.updated || b.created).localeCompare(String(a.updated || a.created)));
  return open[0] || null;
}

function WxUnavailable({ error }: { error: string | null | undefined }) {
  return (
    <Empty title="ATHENA 기상 수신 불가">
      {error ? `ATHENA 가 기상 서버에서 받지 못했습니다: ${error.slice(0, 90)}` : '기상 정보를 확인하는 중입니다.'}
    </Empty>
  );
}

/* ───────────── 02 작전 브리핑 ───────────── */
export function Briefing(p: PageProps) {
  const inc = useGateway<{ incidents: Incident[] }>('/api/athena/incidents', p.session.token, p.link.profile);
  const units = useGateway<Units>('/api/units', p.session.token, p.link.profile, 120_000);
  const rooms = useGateway<{ rooms: Channel[] }>('/api/athena/channels', p.session.token, p.link.profile, 60_000);
  const { env, error: envErr } = useEnv(p);
  const incident = activeIncident(inc.data?.incidents);
  const threats = p.targets.filter(t => t.status === 'enemy' || t.status === 'unidentified');
  const top = [...threats].sort((a, b) => (b.threat_score ?? 0) - (a.threat_score ?? 0))[0];
  const steps = incident ? incident.timeline.slice(-3) : [];
  const chain = units.data?.chain || [];
  const forces = [
    ...(chain[1] ? [{ u: chain[1], role: '지휘' }] : []),
    ...(chain[0] ? [{ u: chain[0], role: '본인' }] : []),
    ...(units.data?.siblings || []).map(u => ({ u, role: '협조' })),
    ...(units.data?.children || []).map(u => ({ u, role: '예하' })),
  ];

  return (
    <Page p={p} eyebrow="OPORD" title="작전 브리핑" sub={incident ? `· ${incident.title}` : '· 진행 중인 사건 없음'} className="brief">
      <section className="glass panel">
        <Eyebrow>01 MISSION <b>임무 개요</b></Eyebrow>
        {incident ? (
          <>
            <p className="lead">{incident.title}</p>
            <div className="sub-label">방안 · 지휘관 의도</div>
            <p className="body">{incident.plan || incident.summary || '등록된 방안이 없습니다.'}</p>
            <div className="sub-label">작전 경과 <span className="muted">· {STAGE_KO[incident.stage] || incident.stage} 단계 · {incident.priority}</span></div>
            <ul className="steps">
              {steps.map((s, i) => (
                <li key={i} className={i === steps.length - 1 ? 'now' : ''}>
                  <span className="mono">{shortTime(s.at, p.now)}</span><span>{s.text}{i === steps.length - 1 && <em> · 최신</em>}</span>
                </li>
              ))}
            </ul>
          </>
        ) : <Empty title={inc.error ? 'ATHENA 연결 안 됨' : '진행 중인 사건이 없습니다'}>ATHENA 사건(킬체인·수동 등록)이 생기면 여기에 임무로 표시됩니다.</Empty>}
        <div className="panel-foot">
          <span className="muted">확인 <span className="mono">-/-</span></span>
          <LaterButton stage="3단계" className="grow">브리핑 확인</LaterButton>
        </div>
      </section>

      <section className="glass panel">
        <Eyebrow>02 FORCES · COMMS</Eyebrow>
        <div className="force-list">
          {forces.map(({ u, role }) => (
            <div key={u.id} className={`force ${role === '본인' ? 'me' : ''}`}>
              <span>{u.name} <span className="muted">· {role}</span></span>
              <span className="mono accent">{u.callsign || u.id}</span>
            </div>
          ))}
          {!forces.length && <Empty title="편성 정보 없음">게이트웨이에 제대가 등록되지 않았습니다.</Empty>}
        </div>
        <div className="divider" />
        <div className="nets">
          {(rooms.data?.rooms || []).slice(0, 3).map((r, i) => (
            <div key={r.id} className="net"><span>{r.name}</span><span className="mono">CH{i + 1} · {r.participant_count}명</span></div>
          ))}
          {!rooms.data?.rooms?.length && <div className="muted small">ATHENA 통신방이 없습니다.</div>}
        </div>
      </section>

      <section className="glass panel">
        <Eyebrow>03 WX · THREAT</Eyebrow>
        {env?.live ? (
          <>
            <div className="wx-grid">
              <div><small>파고</small><b className={`mono ${(env.hs ?? 0) >= 2 ? 'warn' : ''}`}>{env.hs?.toFixed(1)}m</b></div>
              <div><small>바람</small><b className="mono">{env.wind_cardinal}{Math.round(env.wind_kts ?? 0)}</b></div>
              <div><small>시정</small><b className="mono">{(env.visibility_km ?? -1) >= 0 ? `${(env.visibility_km! / 1.852).toFixed(0)}NM` : '--'}</b></div>
              <div><small>해상상태</small><b className="mono">SS{env.sea_state ?? '-'}</b></div>
              <div><small>수온</small><b className="mono">{env.sst != null ? `${Math.round(env.sst)}℃` : '--'}</b></div>
              <div><small>주기</small><b className="mono">{env.period != null && env.period >= 0 ? `${env.period.toFixed(0)}s` : '--'}</b></div>
            </div>
            {!!env.impacts?.length && (
              <div className="est-card">
                <div className="est-head"><span className="est-tag">운용 영향</span><span className="mono">ATHENA 규칙</span></div>
                {env.impacts.slice(0, 3).map((m, i) => <div key={i} className={`est-sub ${m.level === 'high' || m.level === 'mid' ? 'warn' : ''}`}>{m.text}</div>)}
              </div>
            )}
          </>
        ) : <WxUnavailable error={env?.error || envErr} />}
        <div className="panel-foot">
          {top ? (
            <button type="button" className="threat-chip" style={{ ['--st' as string]: statusOf(top).color }} onClick={() => p.onShowTarget(top.id)}>
              <TypeGlyph t={top} /> 위협 {threats.length}건 · 최고 <b>{targetLabel(top)}</b> ({statusOf(top).ko})
            </button>
          ) : <span className="muted">적·미식별 표적 없음</span>}
        </div>
      </section>
    </Page>
  );
}

/* ───────────── 04 작전 임무 ───────────── */
export function Tasks(p: PageProps) {
  const { data, error } = useGateway<{ orders: Order[] }>('/api/athena/orders', p.session.token, p.link.profile);
  const orders = useMemo(() => [...(data?.orders || [])].sort((a, b) =>
    (ORDER_STATE[a.status]?.rank ?? 5) - (ORDER_STATE[b.status]?.rank ?? 5) || b.created.localeCompare(a.created)), [data]);
  const [sel, setSel] = useState<string | null>(null);
  const o = orders.find(x => x.id === sel) || orders[0];
  const st = o ? ORDER_STATE[o.status] : null;
  const onMap = o?.target && p.targets.some(t => t.id === o.target!.id);

  return (
    <Page p={p} eyebrow="TASKING" title="작전 임무" sub={`· ${p.session.user.callsign || p.session.user.display_name}`} className="tasks">
      <section className="glass panel task-list">
        <Eyebrow right={<span className="muted">ATHENA 명령 전체</span>}>TASK LIST</Eyebrow>
        <div className="scroll">
          {orders.map(x => {
            const s = ORDER_STATE[x.status] || { ko: x.status, tone: 'off' };
            return (
              <button type="button" key={x.id} className={`task ${s.tone} ${o?.id === x.id ? 'on' : ''}`} onClick={() => setSel(x.id)}>
                <span className="task-top"><span className="task-state">{s.ko}</span><span className="mono muted">{shortTime(x.created, p.now)}</span></span>
                <span className="task-text">{x.task}{x.target ? ` · ${x.target.tn || ''} ${x.target.name || ''}` : ''}</span>
              </button>
            );
          })}
          {!orders.length && <Empty title={error ? 'ATHENA 연결 안 됨' : '받은 명령이 없습니다'}>{error || 'ATHENA 에서 작전명령이 하달되면 여기에 표시됩니다.'}</Empty>}
        </div>
      </section>

      <section className="glass panel task-detail">
        {o && st ? (
          <>
            <div className="td-head">
              <div>
                <div className="td-title">{o.task}{o.target ? ` · ${o.target.name || o.target.tn}` : ''}</div>
                <div className="td-sub">지시 {o.log[0]?.actor || 'ATHENA'} · {shortTime(o.created, p.now)} 하달 · {o.id}{o.incident_id ? ` · ${o.incident_id}` : ''}</div>
              </div>
              <span className={`badge ${st.tone}`}>{st.ko}</span>
            </div>
            <div className="cards3">
              <div className="mini"><small>담당</small><b>{o.assignee ? `${o.assignee.name || ''} ${o.assignee.tn || ''}` : '-'}</b></div>
              <div className="mini"><small>표적</small><b>{o.target ? `${o.target.tn || ''} ${o.target.name || ''}` : '-'}</b></div>
              <div className="mini"><small>교전수칙</small><b>{o.roe || '없음 (감시)'}</b></div>
            </div>
            <Eyebrow>LOG</Eyebrow>
            <ul className="log">
              {o.log.slice(-5).reverse().map((l, i) => (
                <li key={i}><span className="mono muted">{shortTime(l.at, p.now)}</span><span className={`log-state ${ORDER_STATE[l.status]?.tone || ''}`}>{ORDER_STATE[l.status]?.ko || l.status}</span><span>{l.actor}{l.note ? ` — ${l.note}` : ''}</span></li>
              ))}
            </ul>
            <div className="actions">
              <button type="button" className="btn" disabled={!onMap} onClick={() => o.target && p.onShowTarget(o.target.id)}>표적 지도에 표시</button>
              <LaterButton stage="5단계">정찰 지원 요청</LaterButton>
              <LaterButton stage="3단계" className="btn-primary-later">진행 보고</LaterButton>
            </div>
          </>
        ) : <Empty title="선택한 명령 없음" />}
      </section>
    </Page>
  );
}

/* ───────────── 03 작전 현황 · 해상 기상 ───────────── */
export function Status(p: PageProps) {
  const ord = useGateway<{ orders: Order[] }>('/api/athena/orders', p.session.token, p.link.profile);
  const inc = useGateway<{ incidents: Incident[] }>('/api/athena/incidents', p.session.token, p.link.profile);
  const { env, error: envErr } = useEnv(p);
  const orders = (ord.data?.orders || []).filter(o => o.status !== 'cancelled').slice(0, 6);
  const start = Math.min(...orders.map(o => Date.parse(o.created)).filter(Number.isFinite), p.now - 3600_000);
  const span = Math.max(1, p.now - start);
  const pct = (t: number) => `${Math.max(0, Math.min(100, ((t - start) / span) * 100))}%`;
  const events = (inc.data?.incidents || []).flatMap(i => i.timeline.map(e => ({ ...e, inc: i.title })))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 6);
  const incident = activeIncident(inc.data?.incidents);
  const forecast = (env?.forecast || []).filter((_, i) => i % 6 === 0).slice(0, 4);

  return (
    <Page p={p} eyebrow="OPS STATUS" title="작전 현황" sub={incident ? `· ${STAGE_KO[incident.stage] || incident.stage} 단계 진행` : ''} className="status">
      <section className="glass panel">
        <Eyebrow right={<span className="mono muted">{shortTime(new Date(start).toISOString(), p.now)} → NOW</span>}>SYNC MATRIX</Eyebrow>
        <div className="matrix">
          {orders.map(o => {
            const s = ORDER_STATE[o.status];
            const endLog = o.status === 'done' ? o.log[o.log.length - 1]?.at : null;
            const t0 = Date.parse(o.created);
            const t1 = endLog ? Date.parse(endLog) : p.now;
            return (
              <div key={o.id} className="mrow">
                <span className="mname">{o.assignee?.name || o.assignee?.tn || '미배정'}</span>
                <span className="mtrack">
                  <span className={`mbar ${s?.tone || ''}`} style={{ left: pct(t0), width: `calc(${pct(t1)} - ${pct(t0)})` }}>{o.task}</span>
                </span>
              </div>
            );
          })}
          {!orders.length && <Empty title="진행 중인 명령 없음">ATHENA 작전명령을 시간 막대로 표시합니다.</Empty>}
        </div>
        <div className="legend-row muted"><span className="now-mark">│ NOW</span><span className="mbar-key live" />수행 중<span className="mbar-key next" />접수·하달<span className="mbar-key done" />완료</div>
        <div className="divider" />
        <Eyebrow>EVENT LOG</Eyebrow>
        <ul className="events">
          {events.map((e, i) => (
            <li key={i}><span className="mono muted">{shortTime(e.at, p.now)}</span><span className={e.kind === 'killchain' ? 'hot' : ''}>{e.text}</span></li>
          ))}
          {!events.length && <li className="muted">기록 없음</li>}
        </ul>
      </section>

      <section className="glass panel">
        <Eyebrow right={env?.observed ? <span className="mono muted">자함 위치 · {shortTime(env.observed, p.now)}</span> : null}>MARINE WX</Eyebrow>
        {env?.live ? (
          <>
            <div className="wx-tiles">
              <div className={`tile ${(env.hs ?? 0) >= 2 ? 'warn' : ''}`}><small>파고 · 유의파고</small><b className="mono">{env.hs?.toFixed(1)}<i>m</i></b></div>
              <div className="tile"><small>바람</small><b className="mono">{env.wind_cardinal}{Math.round(env.wind_kts ?? 0)}<i>kn</i></b></div>
              <div className="tile"><small>수온 · 해상상태</small><b className="mono">{env.sst != null ? `${Math.round(env.sst)}℃` : '--'} · SS{env.sea_state}</b></div>
              <div className="tile"><small>시정</small><b className="mono">{(env.visibility_km ?? -1) >= 0 ? `${(env.visibility_km! / 1.852).toFixed(0)}NM` : '--'}</b></div>
            </div>
            {forecast.length > 0 && (
              <>
                <div className="sub-label">파고 예보 · 기준선 2.0m</div>
                <div className="bars">
                  {forecast.map(f => (
                    <div key={f.time} className="bar-col">
                      <span className="mono">{f.hs?.toFixed(1) ?? '-'}</span>
                      <span className={`bar ${(f.hs ?? 0) >= 2 ? 'warn' : ''}`} style={{ height: `${Math.min(100, ((f.hs ?? 0) / 3) * 100)}%` }} />
                      <span className="mono muted">{f.time.slice(11, 16).replace(':', '')}</span>
                    </div>
                  ))}
                  <span className="baseline" style={{ bottom: `${(2 / 3) * 100}%` }} />
                </div>
              </>
            )}
            {!!env.impacts?.length && <div className="est-card"><div className="est-sub">{env.impacts[0].text}</div></div>}
          </>
        ) : <WxUnavailable error={env?.error || envErr} />}
      </section>
    </Page>
  );
}

/* ───────────── 05 무전 ───────────── */
const DEFAULT_TACTICAL_CHANNELS: Channel[] = [
  { id: 'ch1', name: '지휘·통제망 (Command Net)', status: 'live', participant_count: 3, created_at: '', freq: 'VHF 156.800 MHz' },
  { id: 'ch2', name: '전술·작전망 (Tactical Net)', status: 'live', participant_count: 5, created_at: '', freq: 'UHF 243.000 MHz' },
  { id: 'ch3', name: '화력·지원망 (Fire Support Net)', status: 'idle', participant_count: 2, created_at: '', freq: 'VHF 157.100 MHz' },
  { id: 'ch4', name: '비상·구호망 (Guard / Distress)', status: 'active', participant_count: 8, created_at: '', freq: '243.0 MHz / MESH' },
];

function playTacticalRadioTone(type: 'open' | 'roger' | 'emergency') {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    if (type === 'open') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.1);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.1);
    } else if (type === 'roger') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1320, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.07);
      gain.gain.setValueAtTime(0.25, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.16);
    } else if (type === 'emergency') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(900, ctx.currentTime);
      osc.frequency.linearRampToValueAtTime(1500, ctx.currentTime + 0.15);
      osc.frequency.linearRampToValueAtTime(900, ctx.currentTime + 0.3);
      gain.gain.setValueAtTime(0.3, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    }
  } catch {}
}

function AudioPlayerButton({ url }: { url: string }) {
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const toggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!audioRef.current) {
      const a = new Audio(url);
      a.onended = () => setPlaying(false);
      a.onerror = () => setPlaying(false);
      audioRef.current = a;
    }
    if (playing) {
      audioRef.current.pause();
      setPlaying(false);
    } else {
      audioRef.current.currentTime = 0;
      audioRef.current.play().catch(() => setPlaying(false));
      setPlaying(true);
    }
  };

  return (
    <button type="button" className={`audio-play-btn ${playing ? 'playing' : ''}`} onClick={toggle}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
        {playing ? <path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z" /> : <polygon points="5 3 19 12 5 21 5 3" />}
      </svg>
      <span>{playing ? '재생 중...' : '음성 교신 재생'}</span>
    </button>
  );
}

export function Radio(p: PageProps) {
  const rooms = useGateway<{ rooms: Channel[] }>('/api/athena/channels', p.session.token, p.link.profile, 15_000);
  const fetchedList = rooms.data?.rooms || [];

  const list = useMemo(() => {
    const res = [...DEFAULT_TACTICAL_CHANNELS];
    for (const r of fetchedList) {
      if (!res.some(c => c.id === r.id)) res.push(r);
    }
    return res;
  }, [fetchedList]);

  const [sel, setSel] = useState<string>('ch1');
  const room = list.find(r => r.id === sel) || list[0];

  const hist = useGateway<{ history: ChannelMessage[] }>(
    room ? `/api/athena/channels/${room.id}/history` : null,
    p.session.token, p.link.profile, 4_000
  );

  const [localMsgs, setLocalMsgs] = useState<ChannelMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [volLevel, setVolLevel] = useState<number>(100);

  // PTT 상태
  const [transmitting, setTransmitting] = useState(false);
  const [txDuration, setTxDuration] = useState(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const txTimerRef = useRef<number | null>(null);
  const txStartRef = useRef<number>(0);
  const recognitionRef = useRef<any>(null);
  const transcriptRef = useRef<string>('');

  const msgs = useMemo(() => {
    const serverMsgs = hist.data?.history || [];
    const map = new Map<string, ChannelMessage>();
    for (const m of serverMsgs) {
      if (m.id) map.set(String(m.id), m);
    }
    for (const m of localMsgs) {
      if (m.id) map.set(String(m.id), m);
    }
    return Array.from(map.values()).sort((a, b) => {
      const ta = new Date(a.timestamp || 0).getTime();
      const tb = new Date(b.timestamp || 0).getTime();
      return tb - ta;
    });
  }, [hist.data, localMsgs]);

  const startPTT = async () => {
    if (transmitting) return;
    try {
      playTacticalRadioTone('open');
      transcriptRef.current = '';

      const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (SpeechRec) {
        try {
          const rec = new SpeechRec();
          rec.lang = 'ko-KR';
          rec.continuous = true;
          rec.interimResults = false;
          rec.onresult = (e: any) => {
            const last = e.results[e.results.length - 1];
            if (last && last[0]) transcriptRef.current += ' ' + last[0].transcript;
          };
          rec.start();
          recognitionRef.current = rec;
        } catch {}
      }

      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const recorder = new MediaRecorder(stream);
          audioChunksRef.current = [];
          recorder.ondataavailable = e => {
            if (e.data.size > 0) audioChunksRef.current.push(e.data);
          };
          recorder.start(100);
          mediaRecorderRef.current = recorder;
        } catch {}
      }

      setTransmitting(true);
      txStartRef.current = Date.now();
      setTxDuration(0);
      txTimerRef.current = window.setInterval(() => {
        setTxDuration(Math.floor((Date.now() - txStartRef.current) / 1000));
      }, 300);
    } catch {}
  };

  const stopPTT = async () => {
    if (!transmitting) return;
    playTacticalRadioTone('roger');
    setTransmitting(false);
    if (txTimerRef.current) {
      window.clearInterval(txTimerRef.current);
      txTimerRef.current = null;
    }

    const durationSec = Math.max(1, Math.round((Date.now() - txStartRef.current) / 1000));

    if (recognitionRef.current) {
      try { recognitionRef.current.stop(); } catch {}
      recognitionRef.current = null;
    }

    let audioBlob: Blob | null = null;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        const recorder = mediaRecorderRef.current;
        await new Promise<void>(resolve => {
          recorder.onstop = () => {
            if (audioChunksRef.current.length > 0) {
              audioBlob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
            }
            recorder.stream?.getTracks().forEach(t => t.stop());
            resolve();
          };
          recorder.stop();
        });
      } catch {}
      mediaRecorderRef.current = null;
    }

    let audioUrl: string | null = null;
    if (audioBlob) {
      try {
        const fd = new FormData();
        fd.append('file', audioBlob, 'radio_voice.webm');
        fd.append('duration', String(durationSec));
        const res = await fetch('/api/radio/upload_voice', {
          method: 'POST',
          headers: { Authorization: `Bearer ${p.session.token}` },
          body: fd,
        });
        if (res.ok) {
          const d = await res.json();
          audioUrl = d.url;
        } else {
          audioUrl = URL.createObjectURL(audioBlob);
        }
      } catch {
        audioUrl = URL.createObjectURL(audioBlob);
      }
    }

    const spokenText = transcriptRef.current.trim();
    const messageText = spokenText
      ? `🎙️ [음성 교신 ${durationSec}초] "${spokenText}"`
      : `🎙️ [음성 교신 ${durationSec}초] 무전 송신 완료, 이상.`;

    const myCallsign = p.session.user.callsign || p.session.user.display_name;

    try {
      const res = await fetch('/api/radio/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${p.session.token}`,
        },
        body: JSON.stringify({
          channel_id: room.id,
          message_text: messageText,
          audio_url: audioUrl,
          audio_duration: durationSec,
          is_emergency: false,
        }),
      });
      if (res.ok) {
        const d = await res.json();
        setLocalMsgs(m => [{
          id: d.message.id,
          user_name: `${myCallsign} (나)`,
          message_text: messageText,
          audio_url: audioUrl,
          audio_duration: durationSec,
          timestamp: d.message.created_at,
        }, ...m]);
      } else {
        setLocalMsgs(m => [{
          id: `loc-${Date.now()}`,
          user_name: `${myCallsign} (나)`,
          message_text: messageText,
          audio_url: audioUrl,
          audio_duration: durationSec,
          timestamp: new Date().toISOString(),
        }, ...m]);
      }
    } catch {
      setLocalMsgs(m => [{
        id: `loc-${Date.now()}`,
        user_name: `${myCallsign} (나)`,
        message_text: messageText,
        audio_url: audioUrl,
        audio_duration: durationSec,
        timestamp: new Date().toISOString(),
      }, ...m]);
    }
  };

  const handleSendText = async () => {
    if (!inputText.trim()) return;
    const text = inputText.trim();
    setInputText('');
    playTacticalRadioTone('roger');
    const myCallsign = p.session.user.callsign || p.session.user.display_name;
    try {
      const res = await fetch('/api/radio/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${p.session.token}`,
        },
        body: JSON.stringify({
          channel_id: room.id,
          message_text: text,
          is_emergency: false,
        }),
      });
      if (res.ok) {
        const d = await res.json();
        setLocalMsgs(m => [{
          id: d.message.id,
          user_name: `${myCallsign} (나)`,
          message_text: text,
          timestamp: d.message.created_at,
        }, ...m]);
      } else {
        setLocalMsgs(m => [{
          id: `txt-${Date.now()}`,
          user_name: `${myCallsign} (나)`,
          message_text: text,
          timestamp: new Date().toISOString(),
        }, ...m]);
      }
    } catch {
      setLocalMsgs(m => [{
        id: `txt-${Date.now()}`,
        user_name: `${myCallsign} (나)`,
        message_text: text,
        timestamp: new Date().toISOString(),
      }, ...m]);
    }
  };

  const handleEmergencyCall = async () => {
    if (!window.confirm(`[🚨 비상 긴급 무전 타전]\n'${room.name}' 채널 전체에 긴급 경보(MAYDAY / TIC)를 발령하시겠습니까?`)) return;
    playTacticalRadioTone('emergency');
    const myCallsign = p.session.user.callsign || p.session.user.display_name;
    const alertMsg = `🚨 [긴급 호출 / MAYDAY] ${myCallsign}: 아군 긴급 교전 발생(TIC), 전 채널 즉각적인 기동 및 화력 지원 요망! 이상!`;

    try {
      const res = await fetch('/api/radio/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${p.session.token}`,
        },
        body: JSON.stringify({
          channel_id: room.id,
          message_text: alertMsg,
          is_emergency: true,
        }),
      });
      if (res.ok) {
        const d = await res.json();
        setLocalMsgs(m => [{
          id: d.message.id,
          user_name: `${myCallsign} (나)`,
          message_text: alertMsg,
          is_emergency: true,
          timestamp: d.message.created_at,
        }, ...m]);
      }
    } catch {
      setLocalMsgs(m => [{
        id: `emg-${Date.now()}`,
        user_name: `${myCallsign} (나)`,
        message_text: alertMsg,
        is_emergency: true,
        timestamp: new Date().toISOString(),
      }, ...m]);
    }
  };

  return (
    <Page p={p} eyebrow="COMMS" title="무전" sub={`· ${p.session.user.callsign || p.session.user.display_name}`} className="radio">
      {/* 1. 채널 목록 */}
      <section className="glass panel">
        <Eyebrow>TACTICAL CHANNELS</Eyebrow>
        <div className="scroll">
          {list.map((r, i) => (
            <button
              type="button"
              key={r.id}
              className={`channel ${room?.id === r.id ? 'on' : ''}`}
              onClick={() => setSel(r.id)}
            >
              <span className="ch-top">
                <b>{r.name}</b>
                <span className="mono muted">{r.status === 'live' ? 'LIVE' : r.status === 'active' ? 'NET' : 'RX'}</span>
              </span>
              <span className="muted">
                {r.freq ? `${r.freq} · ` : ''}참여 {r.participant_count}명
              </span>
            </button>
          ))}
        </div>
        <dl className="kv small-kv">
          <dt>신호</dt><dd className={p.link.online ? 'ok' : 'bad'}>{p.link.online ? (p.link.profile === 'sat' ? '위성망' : 'LTE 전술망') : '두절'}</dd>
          <dt>암호화</dt><dd>AES-256 / TLS 보안</dd>
        </dl>
      </section>

      {/* 2. PTT 송수신 패널 */}
      <section className="glass panel ptt-panel">
        <span className="eyebrow">ACTIVE NET</span>
        <div className="net-name">{room?.name || '채널 선택'}</div>
        <div className="muted">{room?.freq || 'VHF/UHF 전술 주파수'} · 참여 {room?.participant_count ?? 0}명</div>

        {/* PTT 버튼: 누르고 있는 동안 음성 송신 (마우스 & 모바일 터치 지원) */}
        <button
          type="button"
          className={`ptt ${transmitting ? 'transmitting' : ''}`}
          onMouseDown={startPTT}
          onMouseUp={stopPTT}
          onTouchStart={e => { e.preventDefault(); startPTT(); }}
          onTouchEnd={e => { e.preventDefault(); stopPTT(); }}
          title="길게 눌러 음성 송신 (Push-To-Talk)"
          aria-label="PTT 음성 송신"
        >
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="9" y="3" width="6" height="11" rx="3" />
            <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
          </svg>
          <b>{transmitting ? 'TX ON' : 'PTT'}</b>
          <span>{transmitting ? `송신 중 · ${txDuration}초` : '누르고 말하기'}</span>
        </button>

        <div className="actions" style={{ display: 'flex', gap: '8px', width: '100%', justifyContent: 'center' }}>
          <button
            type="button"
            className="ptt-action-btn"
            onClick={() => setVolLevel(v => (v === 100 ? 75 : v === 75 ? 50 : v === 50 ? 25 : v === 25 ? 0 : 100))}
            title="수신 음량 조절"
          >
            {volLevel === 0 ? '🔇 음소거' : `🔊 음량 ${volLevel}%`}
          </button>
          <button
            type="button"
            className="ptt-action-btn danger"
            onClick={handleEmergencyCall}
            title="비상 긴급 호출 (MAYDAY / TIC 타전)"
          >
            🚨 긴급 호출
          </button>
        </div>
      </section>

      {/* 3. 교신 기록 & 문자 송신 */}
      <section className="glass panel" style={{ display: 'flex', flexDirection: 'column' }}>
        <Eyebrow right={<span className="muted">{room?.name}</span>}>COMMS LOG</Eyebrow>
        <div className="scroll" style={{ flex: 1, minHeight: 0 }}>
          {msgs.map((m, i) => (
            <div key={m.id || i} className={`msg ${m.is_emergency ? 'emergency' : ''}`}>
              <div className="msg-head">
                <b>{m.user_name || '참여자'}</b>
                <span className="mono muted">{shortTime(m.timestamp, p.now)}</span>
              </div>
              <div style={{ wordBreak: 'break-word' }}>
                {m.message_text || (m.file_name ? `파일: ${m.file_name}` : '')}
              </div>
              {m.audio_url && (
                <AudioPlayerButton url={m.audio_url} />
              )}
            </div>
          ))}
          {!msgs.length && <Empty title="교신 기록 없음">이 채널에 남은 대화가 없습니다. PTT를 눌러 교신을 시작하세요.</Empty>}
        </div>

        {/* 무전 텍스트 송신 입력란 */}
        <form
          className="chat-input-row"
          onSubmit={e => {
            e.preventDefault();
            handleSendText();
          }}
        >
          <input
            type="text"
            value={inputText}
            onChange={e => setInputText(e.target.value)}
            placeholder="무전 교신 내용 입력 (Enter 송신)..."
          />
          <button type="submit" className="chat-send-btn">
            송신
          </button>
        </form>
      </section>
    </Page>
  );
}

/* ───────────── 07 무인체 현황 ───────────── */
const UXV = /UAV|USV|UUV|UGV|무인|드론|RQ-|MQ-|SITL/i;

export function Unmanned(p: PageProps) {
  const own = p.targets.find(isOwnShip);
  const list = p.targets.filter(t => t.status === 'friendly' && !isOwnShip(t) && UXV.test(`${t.name || ''} ${t.symbol || ''} ${t.tn || ''}`));
  return (
    <Page p={p} eyebrow="UXV" title="무인체 현황" sub={`· ${list.length}대 · 보기·요청 전용`} className="uxv">
      {list.length ? list.slice(0, 6).map(t => {
        const upd = parseTime(t.last_update);
        return (
          <section key={t.id} className="glass panel uxv-card">
            <div className="uxv-head"><TypeGlyph t={t} size={18} /><b>{targetLabel(t)}</b><span className="muted">{t.name !== targetLabel(t) ? t.name : ''}</span>
              <span className="badge track">{TYPE_KO[t.type || ''] || t.type}</span></div>
            <div className="muted">침로 {pad3(t.heading ?? 0)}° · {Math.round(t.speed ?? 0)}kn{t.type === 'aircraft' && t.altitude ? ` · 고도 ${Math.round(t.altitude)}m` : ''}</div>
            <div className="meter-label"><span>배터리·연료</span><span className="muted">ATHENA 미제공</span></div>
            <div className="meter"><span style={{ width: 0 }} /></div>
            <div className="cards2">
              <div className="mini"><small>기함까지</small><b className="mono">{own ? `${distanceNm(own.latitude, own.longitude, t.latitude, t.longitude).toFixed(1)}NM` : '--'}</b></div>
              <div className="mini"><small>갱신</small><b className="mono">{mmss(upd, p.now)}</b></div>
            </div>
            <div className="actions">
              <button type="button" className="btn" onClick={() => p.onShowTarget(t.id)}>지도에서 보기</button>
              <LaterButton stage="5단계">임무 요청</LaterButton>
            </div>
          </section>
        );
      }) : (
        <section className="glass panel wide">
          <Empty title="ATHENA 에 무인체로 식별되는 아군 표적이 없습니다">
            이름·부호에 UAV·USV·UUV·무인·드론이 들어간 아군 표적을 무인체로 봅니다. 배터리·링크 상태는 ATHENA 가 아직 받지 않아 6단계(무인체 연동)에서 추가합니다.
          </Empty>
        </section>
      )}
    </Page>
  );
}

/* ───────────── 09 함내 ───────────── */
export function Ship(p: PageProps) {
  return (
    <Page p={p} eyebrow="SHIP" title="함내 정비·손상통제" className="ship">
      <section className="glass panel wide">
        <Empty title="함정 내부 체계 연동이 필요합니다">
          구획도·장비 경보·정비 이력은 함정 내부 체계(정비 DB·장비 센서)에서 와야 하며, ATHENA 에는 이 정보가 없습니다. 연동 대상이 정해지면 추가합니다.
        </Empty>
      </section>
    </Page>
  );
}
