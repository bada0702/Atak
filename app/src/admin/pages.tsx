import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { activeSos } from '../core/tactical';
import { TASK_PRIORITY_KO, TASK_STATE, TASK_TYPE_KO } from '../features/TaskSheet';
import { ECHELONS } from '../map/land';
import { areaKind, lineKind, markerKind } from '../map/marks';
import { symbolDef, symbolOf } from '../map/ntds';
import { ROLE_KO, STATUS, statusOf, targetLabel, type SharedObject } from '../types';
import { fmt, pointOf, useAct, useAdmin, type EditReq, type Equipment, type Member, type Unit } from './data';
import { ObjGlyph, opacityOf, TargetGlyph } from './icons';
import { TargetEditor } from './TargetEditor';

/* ── 공통 조각 ── */
const J = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });
const POST = (body?: unknown): RequestInit => ({ method: 'POST', ...(body === undefined ? {} : J(body)) });
const PATCH = (body: unknown): RequestInit => ({ method: 'PATCH', ...J(body) });
const DEL: RequestInit = { method: 'DELETE' };

function Panel({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="ad-panel">
      <header><h2>{title}</h2>{right}</header>
      {children}
    </section>
  );
}

function UnitSelect({ value, onChange, empty }: { value: string; onChange(v: string): void; empty?: string }) {
  const { units } = useAdmin();
  return (
    <select value={value} onChange={e => onChange(e.target.value)}>
      {empty !== undefined && <option value="">{empty}</option>}
      {units.map(u => <option key={u.id} value={u.id}>{u.name}{u.callsign ? ` (${u.callsign})` : ''}</option>)}
    </select>
  );
}

const MapBtn = ({ pt }: { pt: [number, number] | null }) => {
  const d = useAdmin();
  return pt ? <button type="button" className="ad-btn sm" onClick={() => d.focus(pt[0], pt[1])}>지도</button> : null;
};

/* ── 표적 ── */
export function Targets() {
  const d = useAdmin();
  const act = useAct();
  const [tab, setTab] = useState<'athena' | 'mobile'>('athena');
  const [q, setQ] = useState('');
  // 상황 지도에서 '수정'·'여기에 표적 생성'을 누르면 편집기를 연다
  const [ed, setEd] = useState<EditReq | null>(d.editing);
  useEffect(() => { if (d.editing) { setEd(d.editing); setTab('mobile'); } }, [d.editing]);
  const close = () => { setEd(null); d.edit(null); };
  const has = (s: string) => !q || s.toLowerCase().includes(q.toLowerCase());
  const athena = d.targets.filter(t => has(`${targetLabel(t)} ${t.name || ''} ${t.type || ''} ${statusOf(t).ko}`));
  const mobile = Object.values(d.objects)
    .filter(o => ['marker', 'contact', 'line', 'area'].includes(o.kind) && has(`${o.data.label || ''} ${o.data.tn || ''} ${o.callsign || ''} ${o.author_name} ${objKindName(o)}`))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const table = tab === 'athena' ? (
    <table className="ad-table">
      <thead><tr><th>부호</th><th>TN</th><th>이름</th><th>유형</th><th>상태</th><th>위도</th><th>경도</th><th>속력</th><th>침로</th><th>위협</th><th>갱신</th><th /></tr></thead>
      <tbody>{athena.map(t => (
        <tr key={t.id}>
          <td><TargetGlyph t={t} /></td>
          <td className="mono">{targetLabel(t)}</td><td>{t.name || '-'}</td><td>{symbolOf(t).name || t.type || '-'}</td>
          <td><span className="ad-dot" style={{ background: statusOf(t).color }} />{statusOf(t).ko}</td>
          <td className="mono">{t.latitude.toFixed(4)}</td><td className="mono">{t.longitude.toFixed(4)}</td>
          <td>{t.speed ?? '-'}</td><td>{t.heading ?? '-'}</td><td>{t.threat_score ?? '-'}</td><td>{fmt(t.last_update)}</td>
          <td><MapBtn pt={[t.longitude, t.latitude]} /></td>
        </tr>
      ))}</tbody>
    </table>
  ) : (
    <table className="ad-table">
      <thead><tr><th>부호</th><th>TN</th><th>종류</th><th>이름</th><th>작성자</th><th>제대</th><th>공유</th><th>투명도</th><th>갱신</th><th /></tr></thead>
      <tbody>{mobile.map(o => (
        <tr key={o.id} className={ed?.id === o.id ? 'ad-sel' : ''}>
          <td><ObjGlyph o={o} /></td>
          <td className="mono">{String(o.data.tn || '-')}</td><td>{objKindName(o)}</td><td>{o.data.label || '-'}</td>
          <td>{o.callsign || o.author_name}{o.data.relay ? <span className="ad-dim"> ({o.data.relay.name} 중계)</span> : null}</td>
          <td>{d.unitName(o.unit_id)}</td><td>{o.scope === 'all' ? '전체' : '계통'}</td>
          <td>{Math.round(opacityOf(o) * 100)}%</td><td>{fmt(o.updated_at)}</td>
          <td className="ad-actions">
            <MapBtn pt={pointOf(o)} />
            <button type="button" className="ad-btn sm" onClick={() => setEd({ id: o.id, n: Date.now() })}>수정</button>
            <button type="button" className="ad-btn sm danger" onClick={() => window.confirm('이 표적을 삭제할까요? 모든 단말에서 사라집니다.')
              && act(async () => { await d.call(`/api/objects/${encodeURIComponent(o.id)}`, DEL); if (ed?.id === o.id) close(); }, '삭제')}>삭제</button>
          </td>
        </tr>
      ))}</tbody>
    </table>
  );
  return (
    <div className={ed ? 'ad-split' : ''}>
      {ed && (
        <Panel title={ed.id ? '표적 수정' : '표적 생성'}>
          <TargetEditor key={ed.n} id={ed.id} at={ed.lon != null && ed.lat != null ? { lon: ed.lon, lat: ed.lat } : undefined} preset={ed.preset} draw={ed.draw} onClose={close} />
        </Panel>
      )}
      <Panel title="표적 관리" right={<>
        <div className="ad-tabs">
          <button type="button" className={tab === 'athena' ? 'on' : ''} onClick={() => setTab('athena')}>ATHENA 전체 ({d.targets.length})</button>
          <button type="button" className={tab === 'mobile' ? 'on' : ''} onClick={() => setTab('mobile')}>모바일 ({mobile.length})</button>
        </div>
        <input className="ad-search" placeholder="검색 (TN·이름·종류·작성자)" value={q} onChange={e => setQ(e.target.value)} />
        <button type="button" className="ad-btn primary" onClick={() => { setTab('mobile'); setEd({ n: Date.now() }); }}>+ 표적 생성</button>
      </>}>
        {tab === 'athena' && <p className="ad-dim">ATHENA 표적은 ATHENA 본체가 관리합니다 (읽기 전용). 관리자가 만드는 표적은 모바일 표적으로 모든 단말에 공유됩니다.</p>}
        {table}
      </Panel>
    </div>
  );
}

/** 모바일 표적의 종류 이름: 접촉은 피아·부호·제대, 마커는 표식 종류 */
function objKindName(o: SharedObject): string {
  const x = o.data;
  if (o.kind === 'contact') return [STATUS[String(x.affiliation)]?.ko, symbolDef(String(x.symbol || ''))?.name || '접촉',
    x.echelon ? ECHELONS.find(e => e.id === x.echelon)?.ko : ''].filter(Boolean).join(' ');
  if (o.kind === 'marker') return markerKind(String(x.icon || '')).ko;
  if (o.kind === 'line') return `선 · ${lineKind(String(x.icon || '')).ko}`;
  return `구역 · ${areaKind(String(x.icon || '')).ko}`;
}

/* ── 작전명령 ── */
const TASK_TYPES = Object.entries(TASK_TYPE_KO);
const PRIORITIES = Object.entries(TASK_PRIORITY_KO);

export function Orders() {
  const d = useAdmin();
  const act = useAct();
  const blank = { title: '', assignee_unit: '', mtype: 'recon', priority: 'priority', purpose: '', desired: '', note: '', target_id: '', lat: '', lon: '' };
  const [f, setF] = useState(blank);
  const set = (k: keyof typeof blank) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const tasks = Object.values(d.objects).filter(o => o.kind === 'task').sort((a, b) => b.updated_at.localeCompare(a.updated_at));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const t = d.targets.find(x => x.id === f.target_id);
    const lat = Number(f.lat), lon = Number(f.lon);
    const geom = t ? { type: 'Point', coordinates: [t.longitude, t.latitude] }
      : f.lat && f.lon && Number.isFinite(lat) && Number.isFinite(lon) ? { type: 'Point', coordinates: [lon, lat] } : undefined;
    const ok = await act(() => d.call('/api/admin/orders', POST({
      title: f.title, assignee_unit: f.assignee_unit, mtype: f.mtype, priority: f.priority, purpose: f.purpose,
      desired: f.desired, note: f.note, target_id: f.target_id || undefined, geom,
    })), '작전명령 하달');
    if (ok) setF(blank);
  };

  return (
    <div className="ad-split">
      <Panel title="작전명령 하달">
        <form className="ad-form" onSubmit={submit}>
          <label>받을 제대<UnitSelect value={f.assignee_unit} onChange={v => setF({ ...f, assignee_unit: v })} empty="제대 선택" /></label>
          <label>제목<input value={f.title} onChange={set('title')} maxLength={80} required /></label>
          <div className="ad-row">
            <label>임무 종류<select value={f.mtype} onChange={set('mtype')}>{TASK_TYPES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label>우선순위<select value={f.priority} onChange={set('priority')}>{PRIORITIES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          </div>
          <label>목적<textarea value={f.purpose} onChange={set('purpose')} maxLength={400} rows={2} /></label>
          <label>원하는 결과<textarea value={f.desired} onChange={set('desired')} maxLength={400} rows={2} /></label>
          <label>ATHENA 표적 (선택)
            <select value={f.target_id} onChange={set('target_id')}>
              <option value="">없음 — 아래 좌표 사용</option>
              {d.targets.map(t => <option key={t.id} value={t.id}>{targetLabel(t)} {t.name || ''} · {statusOf(t).ko}</option>)}
            </select>
          </label>
          {!f.target_id && <div className="ad-row">
            <label>위도<input value={f.lat} onChange={set('lat')} placeholder="37.4500" /></label>
            <label>경도<input value={f.lon} onChange={set('lon')} placeholder="125.9500" /></label>
          </div>}
          <label>지시 사항<textarea value={f.note} onChange={set('note')} maxLength={400} rows={3} /></label>
          <button type="submit" className="ad-btn primary" disabled={!f.assignee_unit || !f.title.trim()}>하달</button>
          <p className="ad-dim">받은 제대의 임무 화면에 '승인' 상태로 도착하며, 제대가 접수·수행·결과 보고를 진행합니다.</p>
        </form>
      </Panel>
      <Panel title={`임무 현황 (${tasks.length})`}>
        <table className="ad-table">
          <thead><tr><th>우선</th><th>제목</th><th>제대</th><th>상태</th><th>작성</th><th>갱신</th><th /></tr></thead>
          <tbody>{tasks.map(o => (
            <tr key={o.id}>
              <td>{TASK_PRIORITY_KO[String(o.data.priority)] || '-'}</td>
              <td>{String(o.data.title || '')}{o.data.rescue_for ? <span className="ad-tag bad">구조</span> : null}</td>
              <td>{d.unitName(String(o.data.assignee_unit || ''))}</td>
              <td><span className={`ad-tag ${TASK_STATE[String(o.data.status)]?.tone || ''}`}>{TASK_STATE[String(o.data.status)]?.ko || String(o.data.status)}</span></td>
              <td>{o.callsign || o.author_name}</td><td>{fmt(o.updated_at)}</td><td><MapBtn pt={pointOf(o)} /></td>
            </tr>
          ))}</tbody>
        </table>
      </Panel>
    </div>
  );
}

/* ── SOS·구조 ── */
const SOS_KO: Record<string, string> = { sent: '발신', ack: '접수·구조 출동', approved: '승인', denied: '거부', done: '완료', cancelled: '해제' };

export function SosPage() {
  const d = useAdmin();
  const list = Object.values(d.objects).filter(o => o.kind === 'sos')
    .sort((a, b) => Number(activeSos(b)) - Number(activeSos(a)) || b.created_at.localeCompare(a.created_at));
  return (
    <Panel title={`SOS·구조 (진행 중 ${list.filter(activeSos).length})`}>
      {!list.length && <p className="ad-dim">비상 경보가 없습니다.</p>}
      <div className="ad-cards">{list.map(o => <SosCard key={o.id} o={o} />)}</div>
    </Panel>
  );
}

function SosCard({ o }: { o: SharedObject }) {
  const d = useAdmin();
  const act = useAct();
  const [unit, setUnit] = useState('');
  const [note, setNote] = useState('');
  const pt = pointOf(o);
  const live = activeSos(o);
  const rescue = o.data.rescue as { unit_name: string; at: string; task_id: string } | undefined;
  const task = rescue ? d.objects[rescue.task_id] : undefined;
  return (
    <div className={`ad-sos ${live ? (rescue ? 'going' : 'live') : 'over'}`}>
      <div className="ad-sos-head">
        <b>{o.callsign || o.author_name}</b><span>{d.unitName(o.unit_id)}</span>
        <span className="ad-tag">{SOS_KO[String(o.data.status)] || String(o.data.status)}</span>
        <span className="ad-grow" /><span className="ad-dim">{fmt(o.created_at)}</span>
      </div>
      <div className="ad-dim">{pt ? `${pt[1].toFixed(5)}, ${pt[0].toFixed(5)}` : '위치 없음'} · {String(o.data.note || '')}</div>
      {rescue && <div>구조팀 <b>{rescue.unit_name}</b> 출동 ({fmt(rescue.at)}) · 구조 임무 {task ? TASK_STATE[String(task.data.status)]?.ko || task.data.status : '-'}</div>}
      {o.data.acks?.length ? <div className="ad-dim">수신 확인: {o.data.acks.map(a => a.callsign).join(', ')}</div> : null}
      <div className="ad-actions">
        <MapBtn pt={pt} />
        {live && <>
          <UnitSelect value={unit} onChange={setUnit} empty="구조 제대 선택" />
          <input placeholder="지시 (선택)" value={note} onChange={e => setNote(e.target.value)} maxLength={400} />
          <button type="button" className="ad-btn danger" disabled={!unit}
            onClick={() => act(() => d.call(`/api/admin/sos/${encodeURIComponent(o.id)}/rescue`, POST({ unit_id: unit, note })), '구조 임무 하달')}>
            {rescue ? '추가 구조팀 지정' : '구조팀 지정'}
          </button>
          <button type="button" className="ad-btn" onClick={() => window.confirm('구조 완료로 처리할까요?')
            && act(() => d.call(`/api/objects/${encodeURIComponent(o.id)}/status`, POST({ status: 'done', note: '구조 완료' })), '구조 완료')}>완료 처리</button>
        </>}
      </div>
      {Array.isArray(o.data.log) && o.data.log.length > 0 && (
        <details><summary>처리 이력 ({o.data.log.length})</summary>
          <ul className="ad-log">{o.data.log.map((l, i) => <li key={i}>{fmt(l.at)} · {l.by} · {SOS_KO[l.status] || l.status} {l.note}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

/* ── 긴급 알림 ── */
const LEVEL_KO: Record<string, string> = { urgent: '긴급', warning: '경고', info: '공지' };

export function Alerts() {
  const d = useAdmin();
  const act = useAct();
  const [text, setText] = useState('');
  const [level, setLevel] = useState('urgent');
  const [unit, setUnit] = useState('');
  const list = Object.values(d.objects).filter(o => o.kind === 'alert').sort((a, b) => b.created_at.localeCompare(a.created_at));
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.confirm(`${unit ? d.unitName(unit) + ' 및 하위 제대' : '전체 단말'}에 ${LEVEL_KO[level]} 알림을 보낼까요?`)) return;
    if (await act(() => d.call('/api/admin/alerts', POST({ text, level, unit_id: unit || null })), '긴급 알림 전송')) setText('');
  };
  // 대상 인원 수 (확인률 계산)
  const targetCount = (o: SharedObject) => {
    const units = o.data.units as string[] | undefined;
    return d.members.filter(m => !units || units.includes(m.unit_id)).length;
  };
  return (
    <div className="ad-split">
      <Panel title="긴급 알림 전송">
        <form className="ad-form" onSubmit={send}>
          <label>대상<UnitSelect value={unit} onChange={setUnit} empty="전체 단말" /></label>
          <label>수준<select value={level} onChange={e => setLevel(e.target.value)}>{Object.entries(LEVEL_KO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>내용<textarea value={text} onChange={e => setText(e.target.value)} maxLength={400} rows={4} required /></label>
          <button type="submit" className="ad-btn danger" disabled={!text.trim()}>전송</button>
          <p className="ad-dim">단말에 화면 전체 경보(소리·진동)로 뜨고, 대원이 '확인'을 눌러야 닫힙니다. 오프라인 단말은 연결되면 받습니다.</p>
        </form>
      </Panel>
      <Panel title={`보낸 알림 (${list.length})`}>
        <table className="ad-table">
          <thead><tr><th>시각</th><th>수준</th><th>대상</th><th>내용</th><th>확인</th><th /></tr></thead>
          <tbody>{list.map(o => (
            <tr key={o.id}>
              <td>{fmt(o.created_at)}</td>
              <td><span className={`ad-tag ${o.data.level === 'urgent' ? 'bad' : o.data.level === 'warning' ? 'warn' : ''}`}>{LEVEL_KO[String(o.data.level)]}</span></td>
              <td>{Array.isArray(o.data.units) ? d.unitName((o.data.units as string[])[0]) + ' 이하' : '전체'}</td>
              <td className="ad-wrap">{String(o.data.text || '')}</td>
              <td title={(o.data.acks || []).map(a => `${a.callsign} ${fmt(a.at)}`).join('\n')}>{o.data.acks?.length || 0}/{targetCount(o)}</td>
              <td><button type="button" className="ad-btn sm" onClick={() => window.confirm('알림을 회수할까요? 아직 확인하지 않은 단말에서도 사라집니다.')
                && act(() => d.call(`/api/objects/${encodeURIComponent(o.id)}`, DEL), '회수')}>회수</button></td>
            </tr>
          ))}</tbody>
        </table>
      </Panel>
    </div>
  );
}

/* ── 부대 ── */
export function Units() {
  const d = useAdmin();
  const act = useAct();
  const [edit, setEdit] = useState<(Partial<Unit> & { mode: 'add' | 'edit' }) | null>(null);
  const kids = useMemo(() => {
    const m = new Map<string | null, Unit[]>();
    for (const u of d.units) m.set(u.parent_id, [...(m.get(u.parent_id) || []), u]);
    return m;
  }, [d.units]);
  const count = (id: string) => d.members.filter(m => m.unit_id === id).length;
  const eq = (id: string) => d.equipment.filter(e => e.unit_id === id).length;

  const rows: ReactNode[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const u of kids.get(parent) || []) {
      rows.push(
        <tr key={u.id}>
          <td style={{ paddingLeft: 10 + depth * 22 }}>{depth ? '└ ' : ''}<b>{u.name}</b></td>
          <td>{u.echelon_ko}</td><td>{u.callsign || '-'}</td><td className="mono">{u.id}</td><td>{count(u.id)}</td><td>{eq(u.id)}</td>
          <td className="ad-actions">
            <button type="button" className="ad-btn sm" onClick={() => setEdit({ mode: 'add', parent_id: u.id, echelon: 'platoon', name: '', callsign: '' })}>하위 추가</button>
            <button type="button" className="ad-btn sm" onClick={() => setEdit({ ...u, mode: 'edit' })}>수정</button>
            <button type="button" className="ad-btn sm danger" onClick={() => {
              const to = u.parent_id;
              if (!window.confirm(`${u.name} 제대를 삭제할까요?${to ? ` 소속 인원은 ${d.unitName(to)}(으)로 옮깁니다.` : ''}`)) return;
              act(() => d.call(`/api/units/${encodeURIComponent(u.id)}${to ? `?move_to=${encodeURIComponent(to)}` : ''}`, DEL), '제대 삭제');
            }}>삭제</button>
          </td>
        </tr>,
      );
      walk(u.id, depth + 1);
    }
  };
  walk(null, 0);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    const body = { name: edit.name, echelon: edit.echelon, callsign: edit.callsign || null, parent_id: edit.parent_id || null };
    const ok = await act(() => edit.mode === 'add'
      ? d.call('/api/units', POST(body))
      : d.call(`/api/units/${encodeURIComponent(edit.id!)}`, PATCH(body)), edit.mode === 'add' ? '제대 추가' : '제대 수정');
    if (ok) setEdit(null);
  };

  return (
    <Panel title={`부대 편성 (${d.units.length})`} right={<button type="button" className="ad-btn primary" onClick={() => setEdit({ mode: 'add', parent_id: null, echelon: 'command', name: '', callsign: '' })}>최상위 제대 추가</button>}>
      {edit && (
        <form className="ad-form ad-inline" onSubmit={save}>
          <label>이름<input value={edit.name || ''} onChange={e => setEdit({ ...edit, name: e.target.value })} maxLength={40} required /></label>
          <label>규모<select value={edit.echelon} onChange={e => setEdit({ ...edit, echelon: e.target.value })}>{Object.entries(d.echelons).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>호출부호<input value={edit.callsign || ''} onChange={e => setEdit({ ...edit, callsign: e.target.value })} maxLength={24} /></label>
          <label>상위 제대<UnitSelect value={edit.parent_id || ''} onChange={v => setEdit({ ...edit, parent_id: v || null })} empty="(최상위)" /></label>
          <button type="submit" className="ad-btn primary">{edit.mode === 'add' ? '추가' : '저장'}</button>
          <button type="button" className="ad-btn" onClick={() => setEdit(null)}>취소</button>
        </form>
      )}
      <table className="ad-table">
        <thead><tr><th>제대</th><th>규모</th><th>호출부호</th><th>ID</th><th>인원</th><th>장비</th><th /></tr></thead>
        <tbody>{rows}</tbody>
      </table>
    </Panel>
  );
}

/* ── 인원·토큰 ── */
/** 토큰 유효기간 (시간·일 단위). 바꾸면 이후 로그인부터 적용된다 */
function TokenTtl() {
  const d = useAdmin();
  const act = useAct();
  const [cur, setCur] = useState<number | null>(null);
  const [n, setN] = useState('12');
  const [unit, setUnit] = useState<'h' | 'd'>('h');
  useEffect(() => {
    d.call<{ ttl_hours: number }>('/api/admin/settings/token').then(r => {
      setCur(r.ttl_hours);
      if (r.ttl_hours % 24 === 0) { setUnit('d'); setN(String(r.ttl_hours / 24)); } else { setUnit('h'); setN(String(r.ttl_hours)); }
    }).catch(() => { /* 다음에 다시 */ });
  }, [d.call]);
  const hours = Math.round(Number(n) * (unit === 'd' ? 24 : 1));
  const valid = Number.isFinite(hours) && hours >= 1 && hours <= 720;
  const label = (h: number) => (h % 24 === 0 ? `${h / 24}일` : `${h}시간`);
  const save = (e: FormEvent) => {
    e.preventDefault();
    act(async () => { const r = await d.call<{ ttl_hours: number }>('/api/admin/settings/token', { method: 'PUT', body: JSON.stringify({ ttl_hours: hours }) }); setCur(r.ttl_hours); },
      `토큰 유효기간 ${label(hours)} · 다음 로그인부터 적용`);
  };
  return (
    <form className="ad-form ad-inline" onSubmit={save}>
      <b>토큰 유효기간</b>
      <span className="ad-dim">현재 {cur === null ? '-' : label(cur)}</span>
      <label>기간<input type="number" min={1} max={unit === 'd' ? 30 : 720} value={n} onChange={e => setN(e.target.value)} /></label>
      <label>단위<select value={unit} onChange={e => setUnit(e.target.value as 'h' | 'd')}><option value="h">시간</option><option value="d">일</option></select></label>
      <button type="submit" className="ad-btn primary" disabled={!valid || hours === cur}>적용</button>
      <span className="ad-dim">{valid ? `= ${hours}시간` : '1시간 ~ 30일 사이로 정하세요'} · 이미 로그인한 단말은 기존 만료 시각을 따릅니다 (바로 적용하려면 토큰 폐기 후 재로그인)</span>
    </form>
  );
}

export function Members() {
  const d = useAdmin();
  const act = useAct();
  const [q, setQ] = useState('');
  const [unitF, setUnitF] = useState('');
  const [add, setAdd] = useState<{ username: string; display_name: string; callsign: string; unit_id: string; role: string; password: string } | null>(null);
  const [edit, setEdit] = useState<Member | null>(null);
  const lastSeen = (id: string) => d.positions.find(p => p.user_id === id)?.t;
  const list = d.members.filter(m => (!unitF || m.unit_id === unitF)
    && (!q || `${m.username} ${m.display_name} ${m.callsign || ''}`.toLowerCase().includes(q.toLowerCase())));
  const expired = (m: Member) => !!m.token_expires_at && Date.parse(m.token_expires_at) < Date.now();

  const resetPw = (m: Member) => {
    const pw = window.prompt(`${m.display_name}(${m.username})의 새 비밀번호 (8자 이상). 저장하면 그 사용자의 모든 단말이 로그아웃됩니다.`);
    if (pw === null) return;
    if (pw.length < 8) return d.toast('비밀번호는 8자 이상이어야 합니다', 'bad');
    act(() => d.call(`/api/team/members/${m.id}`, PATCH({ password: pw })), '비밀번호 초기화 · 새 비밀번호를 본인에게 전달하세요');
  };

  const submitAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!add) return;
    if (await act(() => d.call('/api/team/members', POST({ ...add, callsign: add.callsign || null })), '사용자 추가')) setAdd(null);
  };
  const submitEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    const ok = await act(() => d.call(`/api/team/members/${edit.id}`, PATCH({
      display_name: edit.display_name, callsign: edit.callsign || null, unit_id: edit.unit_id, role: edit.role,
    })), '사용자 수정');
    if (ok) setEdit(null);
  };

  return (
    <Panel title={`인원·토큰 (${d.members.length})`} right={<>
      <UnitSelect value={unitF} onChange={setUnitF} empty="전체 제대" />
      <input className="ad-search" placeholder="아이디·이름·호출부호" value={q} onChange={e => setQ(e.target.value)} />
      <button type="button" className="ad-btn primary" onClick={() => setAdd({ username: '', display_name: '', callsign: '', unit_id: d.units[0]?.id || '', role: 'member', password: '' })}>사용자 추가</button>
    </>}>
      <TokenTtl />
      {add && (
        <form className="ad-form ad-inline" onSubmit={submitAdd}>
          <label>아이디<input value={add.username} onChange={e => setAdd({ ...add, username: e.target.value })} minLength={2} maxLength={32} required /></label>
          <label>이름<input value={add.display_name} onChange={e => setAdd({ ...add, display_name: e.target.value })} maxLength={40} required /></label>
          <label>호출부호<input value={add.callsign} onChange={e => setAdd({ ...add, callsign: e.target.value })} maxLength={24} /></label>
          <label>소속<UnitSelect value={add.unit_id} onChange={v => setAdd({ ...add, unit_id: v })} /></label>
          <label>역할<select value={add.role} onChange={e => setAdd({ ...add, role: e.target.value })}>{Object.entries(ROLE_KO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>초기 비밀번호<input type="password" value={add.password} onChange={e => setAdd({ ...add, password: e.target.value })} minLength={8} required autoComplete="new-password" /></label>
          <button type="submit" className="ad-btn primary">추가</button>
          <button type="button" className="ad-btn" onClick={() => setAdd(null)}>취소</button>
        </form>
      )}
      {edit && (
        <form className="ad-form ad-inline" onSubmit={submitEdit}>
          <b>{edit.username}</b>
          <label>이름<input value={edit.display_name} onChange={e => setEdit({ ...edit, display_name: e.target.value })} maxLength={40} required /></label>
          <label>호출부호<input value={edit.callsign || ''} onChange={e => setEdit({ ...edit, callsign: e.target.value })} maxLength={24} /></label>
          <label>소속<UnitSelect value={edit.unit_id} onChange={v => setEdit({ ...edit, unit_id: v })} /></label>
          <label>역할<select value={edit.role} onChange={e => setEdit({ ...edit, role: e.target.value as Member['role'] })}>{Object.entries(ROLE_KO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <button type="submit" className="ad-btn primary">저장</button>
          <button type="button" className="ad-btn" onClick={() => setEdit(null)}>취소</button>
        </form>
      )}
      <table className="ad-table">
        <thead><tr><th>아이디</th><th>이름</th><th>호출부호</th><th>소속</th><th>역할</th><th>마지막 위치 보고</th><th>토큰 발급(로그인)</th><th>토큰 만료</th><th>마지막 폐기·초기화</th><th /></tr></thead>
        <tbody>{list.map(m => {
          const seen = lastSeen(m.id);
          return (
            <tr key={m.id} className={m.active ? '' : 'ad-off'}>
              <td className="mono">{m.username}</td><td>{m.display_name}</td><td>{m.callsign || '-'}</td>
              <td>{m.unit_name}{m.pending_unit_name ? <span className="ad-tag warn">→ {m.pending_unit_name} 요청</span> : null}</td>
              <td>{ROLE_KO[m.role]}</td>
              <td>{seen ? <><span className={`ad-dot ${Date.now() - seen < 180_000 ? 'on' : ''}`} />{new Date(seen).toLocaleString('ko-KR', { hour12: false })}</> : '-'}</td>
              <td>{fmt(m.token_issued_at)}</td>
              <td className={expired(m) ? 'ad-dim' : ''}>{m.token_expires_at ? `${fmt(m.token_expires_at)}${expired(m) ? ' (만료)' : ''}` : '-'}</td>
              <td>{fmt(m.tokens_revoked_at)}</td>
              <td className="ad-actions">{m.manageable ? <>
                <button type="button" className="ad-btn sm" onClick={() => setEdit(m)}>수정</button>
                <button type="button" className="ad-btn sm" onClick={() => resetPw(m)}>비밀번호 초기화</button>
                <button type="button" className="ad-btn sm warn" onClick={() => window.confirm(`${m.display_name}의 모든 토큰을 폐기할까요? 사용 중인 단말은 30초 안에 로그아웃됩니다.`)
                  && act(() => d.call(`/api/team/members/${m.id}/revoke`, POST()), '토큰 폐기')}>토큰 폐기</button>
                <button type="button" className="ad-btn sm danger" onClick={() => window.confirm(`${m.display_name}(${m.username}) 사용자를 삭제할까요? 되돌릴 수 없습니다.`)
                  && act(() => d.call(`/api/team/members/${m.id}`, DEL), '사용자 삭제')}>삭제</button>
              </> : <span className="ad-dim">본인</span>}</td>
            </tr>
          );
        })}</tbody>
      </table>
      <p className="ad-dim">토큰은 로그인할 때 발급되며 유효기간이 지나면 다시 로그인해야 합니다. 비밀번호 초기화·토큰 폐기를 하면 그 사용자의 기존 토큰이 모두 무효가 됩니다.</p>
    </Panel>
  );
}

/* ── 장비·이동수단 ── */
export const EQUIP_CATEGORIES = ['이동수단(차량)', '이동수단(선박)', '이동수단(항공·드론)', '지원장비', '통신', '화기', '감시·정찰', '의무', '기타'];
const EQ_STATUS: Record<Equipment['status'], string> = { ok: '정상', limited: '제한', down: '고장·불가' };

export function EquipmentPage() {
  const d = useAdmin();
  const act = useAct();
  const blank = { unit_id: '', name: '', category: EQUIP_CATEGORIES[0], serial: '', qty: 1, status: 'ok' as Equipment['status'], note: '' };
  const [f, setF] = useState(blank);
  const [editId, setEditId] = useState<string | null>(null);
  const [unitF, setUnitF] = useState('');
  const [catF, setCatF] = useState('');
  const [stF, setStF] = useState('');
  const list = d.equipment.filter(e => (!unitF || e.unit_id === unitF) && (!catF || e.category === catF) && (!stF || e.status === stF));
  const sum = (pred: (e: Equipment) => boolean) => list.filter(pred).reduce((n, e) => n + e.qty, 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await act(() => editId
      ? d.call(`/api/admin/equipment/${editId}`, PATCH(f))
      : d.call('/api/admin/equipment', POST(f)), editId ? '장비 수정' : '장비 등록');
    if (ok) { setF(blank); setEditId(null); }
  };

  return (
    <div className="ad-split wide-right">
      <Panel title={editId ? '장비 수정' : '장비 등록'}>
        <form className="ad-form" onSubmit={submit}>
          <label>제대<UnitSelect value={f.unit_id} onChange={v => setF({ ...f, unit_id: v })} empty="제대 선택" /></label>
          <label>분류<select value={f.category} onChange={e => setF({ ...f, category: e.target.value })}>
            {[...new Set([...EQUIP_CATEGORIES, f.category])].map(c => <option key={c}>{c}</option>)}
          </select></label>
          <label>장비명<input value={f.name} onChange={e => setF({ ...f, name: e.target.value })} maxLength={80} required placeholder="예: 소형 전술차량, 고무보트, 휴대용 무전기" /></label>
          <div className="ad-row">
            <label>일련번호·차량번호<input value={f.serial} onChange={e => setF({ ...f, serial: e.target.value })} maxLength={60} /></label>
            <label>수량<input type="number" min={0} max={99999} value={f.qty} onChange={e => setF({ ...f, qty: Number(e.target.value) })} /></label>
          </div>
          <label>상태<select value={f.status} onChange={e => setF({ ...f, status: e.target.value as Equipment['status'] })}>
            {Object.entries(EQ_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select></label>
          <label>비고 (정비 내용·배치 위치 등)<textarea value={f.note} onChange={e => setF({ ...f, note: e.target.value })} maxLength={400} rows={3} /></label>
          <button type="submit" className="ad-btn primary" disabled={!f.unit_id || !f.name.trim()}>{editId ? '저장' : '등록'}</button>
          {editId && <button type="button" className="ad-btn" onClick={() => { setEditId(null); setF(blank); }}>취소</button>}
        </form>
      </Panel>
      <Panel title={`장비·이동수단 (${list.length}종 · 정상 ${sum(e => e.status === 'ok')} / 제한 ${sum(e => e.status === 'limited')} / 고장 ${sum(e => e.status === 'down')})`} right={<>
        <UnitSelect value={unitF} onChange={setUnitF} empty="전체 제대" />
        <select value={catF} onChange={e => setCatF(e.target.value)}><option value="">전체 분류</option>{EQUIP_CATEGORIES.map(c => <option key={c}>{c}</option>)}</select>
        <select value={stF} onChange={e => setStF(e.target.value)}><option value="">전체 상태</option>{Object.entries(EQ_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
      </>}>
        <table className="ad-table">
          <thead><tr><th>제대</th><th>분류</th><th>장비명</th><th>번호</th><th>수량</th><th>상태</th><th>비고</th><th>갱신</th><th /></tr></thead>
          <tbody>{list.map(e => (
            <tr key={e.id}>
              <td>{d.unitName(e.unit_id)}</td><td>{e.category || '-'}</td><td>{e.name}</td><td className="mono">{e.serial || '-'}</td><td>{e.qty}</td>
              <td>
                <select className={`ad-st ${e.status}`} value={e.status}
                  onChange={x => act(() => d.call(`/api/admin/equipment/${e.id}`, PATCH({ status: x.target.value })), '상태 변경')}>
                  {Object.entries(EQ_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </td>
              <td className="ad-wrap">{e.note}</td><td>{fmt(e.updated_at)} · {e.updated_by}</td>
              <td className="ad-actions">
                <button type="button" className="ad-btn sm" onClick={() => { setEditId(e.id); setF({ unit_id: e.unit_id, name: e.name, category: e.category, serial: e.serial, qty: e.qty, status: e.status, note: e.note }); }}>수정</button>
                <button type="button" className="ad-btn sm danger" onClick={() => window.confirm(`${e.name} 을(를) 삭제할까요?`)
                  && act(() => d.call(`/api/admin/equipment/${e.id}`, DEL), '장비 삭제')}>삭제</button>
              </td>
            </tr>
          ))}</tbody>
        </table>
        {!list.length && <p className="ad-dim">등록된 장비가 없습니다.</p>}
      </Panel>
    </div>
  );
}
