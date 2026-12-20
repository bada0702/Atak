import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { shortTime, useGateway, type Channel, type ChannelMessage } from '../athena';
import { api, ApiError, useFileUrl } from '../core/api';
import { staleness, STALE_KO, useTac } from '../core/tactical';
import { age, mgrs, rangeText } from '../geo';
import { symbolDef } from '../map/ntds';
import { REQ_KO, REQ_STATE, PRIORITY_KO, geomCenter, hhmm } from '../features/sheets';
import { SymbolGlyph, SymbolPicker } from '../features/SymbolPicker';
import { ROLE_KO, STATUS, type Role, type SharedObject, type TeamMember } from '../types';
import { Empty, Eyebrow } from '../ui/common';
import { Field, HoldButton, Seg, Sheet } from '../ui/Sheet';
import { Page, PageTabs } from './Pages';

/* ───────────── 팀 ───────────── */
type TeamTab = 'roster' | 'members' | 'units';

export function Team({ onShowPosition, onClose }: { onShowPosition(userId: string): void; onClose?: () => void }) {
  const tac = useTac();
  const me = tac.session.user;
  const [rev, setRev] = useState(0);
  const [tab, setTab] = useState<TeamTab>('roster');
  const members = useGateway<TeamMember[]>(`/api/team/members?r=${rev}`, tac.token, tac.link.profile, 60_000);
  const units = tac.units?.all || [];
  const fix = tac.geo.fix ? { lat: tac.geo.fix.lat, lon: tac.geo.fix.lon } : null;
  const canManage = tac.canCommand(me.unit_id);
  const list = members.data || [];
  const byUnit = useMemo(() => {
    const order = units.map(u => u.id);
    const groups = new Map<string, TeamMember[]>();
    for (const m of list) groups.set(m.unit_id, [...(groups.get(m.unit_id) || []), m]);
    return [...groups.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  }, [list, units]);
  const live = Object.values(tac.positions).filter(p => staleness(p.t, tac.now) === 'live').length;
  const reload = () => setRev(r => r + 1);
  const cur: TeamTab = canManage ? tab : 'roster';
  const joinRequests = list.filter(m => m.approvable).length;

  const tabs = canManage && (
    <PageTabs value={cur} onChange={setTab}
      items={[{ k: 'roster', ko: '현황' }, { k: 'members', ko: '팀원 관리', badge: joinRequests }, { k: 'units', ko: '제대 관리' }]} />
  );

  return (
    <Page eyebrow="TEAM" title="팀" sub={`· 위치 정상 ${live} / ${list.length}명`} tabs={tabs} className="team" onClose={onClose}>
      {cur === 'roster' && (
        <>
          <section className="lg panel roster">
            <Eyebrow right={<span className="muted">누르면 지도에서 보기</span>}>ROSTER</Eyebrow>
            <div className="scroll">
              {byUnit.map(([unitId, ms]) => (
                <div key={unitId} className="roster-unit">
                  <div className="roster-unit-head">{tac.unitName(unitId)}<span className="muted mono">{units.find(u => u.id === unitId)?.callsign || ''}</span></div>
                  {ms.map(m => {
                    const p = tac.positions[m.id];
                    const st = p ? staleness(p.t, tac.now) : null;
                    return (
                      <button key={m.id} type="button" className={`member ${st || 'none'} ${m.id === me.id ? 'me' : ''}`}
                        disabled={!p} onClick={() => p && onShowPosition(m.id)}>
                        <SymbolGlyph symbol={p?.symbol || 'per'} status={st === 'lost' || !p ? 'neutral' : 'friendly'} size={28} />
                        <span className="m-name"><b>{m.callsign || m.display_name}</b><small>{m.display_name} · {ROLE_KO[m.role]}{!m.active ? ' · 정지' : ''}</small></span>
                        <span className="m-state">{p ? <><i />{STALE_KO[st!]} · {age(p.t, tac.now)}</> : '보고 없음'}</span>
                        <span className="m-range mono">{p && m.id !== me.id ? rangeText(p.lat, p.lon, fix) : ''}{p?.state === 'sos' && <b className="bad"> SOS</b>}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
              {!list.length && <Empty title={members.error ? '팀원 목록을 받지 못했습니다' : '팀원 확인 중'}>{members.error}</Empty>}
            </div>
          </section>

          <section className="lg panel">
            <Eyebrow>MY MARK · 내 표시</Eyebrow>
            <p className="small muted">팀 지도에 내 위치를 이 부호로 보입니다. 아군 틀로 그려집니다.</p>
            <SymbolPicker value={tac.ctl.mySymbol} status="friendly" onChange={tac.ctl.setMySymbol} />
            {canManage && (
              <div className="actions">
                <button type="button" className="btn" onClick={() => setTab('members')}>팀원 관리</button>
                <button type="button" className="btn" onClick={() => setTab('units')}>제대 관리</button>
              </div>
            )}
          </section>
        </>
      )}
      {cur === 'members' && <MemberAdmin members={list} error={members.error} onChanged={reload} />}
      {cur === 'units' && <UnitAdmin members={list} onChanged={reload} />}
    </Page>
  );
}

/** 관리 화면 공통: 서버 호출 → 알림 → 다시 읽기 */
function useAdminCall(after: () => void) {
  const tac = useTac();
  const [busy, setBusy] = useState(false);
  const call = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      tac.toast(ok, 'ok');
      after();
      return true;
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, call };
}

/**
 * 제대 관리: 왼쪽은 추가·수정 입력, 오른쪽은 전체 편성 목록(수정·삭제).
 * 지휘자는 자기 제대와 그 아래만, 관리자는 전부(최상위 포함) 다룬다.
 * - 추가: 새 제대를 만들면서 기존 제대를 그 아래로 옮길 수 있다 (기존 제대 위에 상위 제대를 끼워 넣기).
 * - 삭제: 계정은 지우지 않는다. 소속 팀원은 고른 제대(기본: 상위 제대)로, 하위 제대는 한 단계 위로 올라간다.
 *   최상위 제대는 관리자만 지우고, 팀원이 있으면 옮길 제대를 골라야 한다.
 */
function UnitAdmin({ members, onChanged }: { members: TeamMember[]; onChanged(): void }) {
  const tac = useTac();
  const me = tac.session.user;
  const all = tac.units?.all || [];
  const echelons = Object.entries(tac.units?.echelons || {});
  const blank = { name: '', echelon: 'team', parent_id: me.unit_id, callsign: '' };
  const [form, setForm] = useState(blank);
  const [adopt, setAdopt] = useState<string[]>([]);
  const [editId, setEditId] = useState<string | null>(null);
  const [del, setDel] = useState<{ id: string; dest: string } | null>(null);
  const { busy, call } = useAdminCall(() => { tac.reloadUnits(); onChanged(); });
  const editing = editId ? all.find(u => u.id === editId) || null : null;

  // 편성 순서(상위 → 하위)로 펼치고 깊이를 붙인다
  const rows = useMemo(() => {
    const out: { u: (typeof all)[number]; depth: number }[] = [];
    const ids = new Set(all.map(u => u.id));
    const walk = (parent: string | null, depth: number) => {
      for (const u of all.filter(x => (x.parent_id && ids.has(x.parent_id) ? x.parent_id : null) === parent)) {
        if (out.some(r => r.u.id === u.id) || depth > 16) continue;
        out.push({ u, depth });
        walk(u.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [all]);
  const under = (id: string, ancestor: string) => {
    let cur: string | null | undefined = id;
    for (let i = 0; cur && i < 32; i++) {
      if (cur === ancestor) return true;
      cur = all.find(u => u.id === cur)?.parent_id;
    }
    return false;
  };
  // 상위로 고를 수 있는 제대: 내가 다룰 수 있고, 고치는 제대 자신·그 아래는 뺀다
  const parents = all.filter(u => tac.canCommand(u.id) && !(editing && under(u.id, editing.id)));
  const lockParent = !!editing && editing.id === me.unit_id && me.role !== 'admin';
  // 새 제대 아래로 데려올 수 있는 제대: 고른 상위 제대의 바로 아래에 있는 것 (최상위로 만들면 지금의 최상위 제대들)
  const adoptable = editing ? [] : all.filter(u => (u.parent_id || '') === form.parent_id && tac.canCommand(u.id) && u.id !== me.unit_id);

  const startEdit = (u: (typeof all)[number]) => {
    setEditId(u.id);
    setAdopt([]);
    setForm({ name: u.name, echelon: u.echelon, parent_id: u.parent_id || '', callsign: u.callsign || '' });
  };
  const reset = () => { setEditId(null); setAdopt([]); setForm(blank); };
  const save = async () => {
    const name = form.name.trim();
    if (!name) return tac.toast('제대 이름을 넣으세요', 'warn');
    const body = { name, echelon: form.echelon, callsign: form.callsign.trim() || null, ...(lockParent ? {} : { parent_id: form.parent_id || null }) };
    const done = editing
      ? await call(() => api(tac.token, `/api/units/${encodeURIComponent(editing.id)}`, { method: 'PATCH', body: JSON.stringify(body) }), `${name} 수정`)
      : await call(async () => {
        const made = await api<{ unit: { id: string } }>(tac.token, '/api/units', { method: 'POST', body: JSON.stringify(body) });
        for (const id of adopt.filter(x => adoptable.some(u => u.id === x))) {
          await api(tac.token, `/api/units/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ parent_id: made.unit.id }) });
        }
      }, adopt.length ? `${name} 제대 추가 · 하위 제대 ${adopt.length}개 편입` : `${name} 제대 추가`);
    if (done) reset();
  };
  const remove = (u: (typeof all)[number], dest: string, summary: string) =>
    call(() => api(tac.token, `/api/units/${encodeURIComponent(u.id)}${dest ? `?move_to=${encodeURIComponent(dest)}` : ''}`, { method: 'DELETE' }), summary)
      .then(ok => { if (ok) { setDel(null); if (editId === u.id) reset(); } });

  return (
    <>
      <section className="lg panel">
        <Eyebrow right={editing ? <button type="button" className="btn btn-sm" onClick={reset}>새로 추가</button> : undefined}>
          {editing ? 'EDIT · 제대 수정' : 'NEW · 제대 추가'}
        </Eyebrow>
        <div className="scroll">
          {editing && <p className="small muted">고치는 중: <b>{editing.name}</b></p>}
          <div className="fld-grid">
            <Field label="제대 이름"><input className="fld-input" value={form.name} maxLength={40} placeholder="예: 알파팀" onChange={e => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="규모">
              <select className="fld-input" value={form.echelon} onChange={e => setForm({ ...form, echelon: e.target.value })}>
                {echelons.map(([id, ko]) => <option key={id} value={id}>{ko}</option>)}
              </select>
            </Field>
            <Field label="상위 제대" hint={lockParent ? '내 제대의 상위는 관리자만 바꿉니다' : undefined}>
              <select className="fld-input" value={form.parent_id} disabled={lockParent} onChange={e => { setForm({ ...form, parent_id: e.target.value }); setAdopt([]); }}>
                {(me.role === 'admin' || lockParent) && <option value="">없음 (최상위)</option>}
                {lockParent && form.parent_id && <option value={form.parent_id}>{tac.unitName(form.parent_id)}</option>}
                {!lockParent && parents.map(u => <option key={u.id} value={u.id}>{u.name} ({u.echelon_ko})</option>)}
              </select>
            </Field>
            <Field label="호출부호 (선택)"><input className="fld-input" value={form.callsign} maxLength={24} onChange={e => setForm({ ...form, callsign: e.target.value })} /></Field>
          </div>
          {adoptable.length > 0 && (
            <div className="fld">
              <span className="fld-label">이 제대 아래로 옮길 기존 제대 (선택)</span>
              <div className="chips-pick">
                {adoptable.map(u => (
                  <button key={u.id} type="button" className={adopt.includes(u.id) ? 'on' : ''}
                    onClick={() => setAdopt(a => (a.includes(u.id) ? a.filter(x => x !== u.id) : [...a, u.id]))}>{u.name}</button>
                ))}
              </div>
              <span className="fld-hint">고르면 새 제대가 그 제대들의 상위 제대가 됩니다. 소속 팀원은 그대로 따라갑니다.</span>
            </div>
          )}
        </div>
        <div className="actions">
          {editing && <button type="button" className="btn" disabled={busy} onClick={reset}>취소</button>}
          <button type="button" className="btn btn-primary" disabled={busy} onClick={save}>{editing ? '저장' : '제대 추가'}</button>
        </div>
      </section>

      <section className="lg panel">
        <Eyebrow right={<span className="muted">{all.length}개</span>}>UNITS · 제대 목록</Eyebrow>
        <div className="scroll">
          {rows.map(({ u, depth }) => {
            const people = members.filter(m => m.unit_id === u.id).length;
            const subs = all.filter(x => x.parent_id === u.id).length;
            const mine = tac.canCommand(u.id);
            const top = !u.parent_id;
            const canDelete = mine && u.id !== me.unit_id && (!top || me.role === 'admin');
            const dests = all.filter(x => x.id !== u.id && tac.canCommand(x.id));
            const open = del?.id === u.id;
            const destName = open && del.dest ? tac.unitName(del.dest) : '';
            const subsTo = u.parent_id ? tac.unitName(u.parent_id) : '최상위';
            return (
              <div key={u.id} className={`adm-block ${editId === u.id || open ? 'on' : ''}`} style={{ marginLeft: depth * 14 }}>
                <div className="adm-row">
                  <span className="adm-main">
                    <b>{u.name}{u.id === me.unit_id && <em> 내 제대</em>}{top && <em> 최상위</em>}</b>
                    <small>{u.echelon_ko}{u.callsign ? ` · ${u.callsign}` : ''} · 팀원 {people}명{subs ? ` · 하위 ${subs}개` : ''}</small>
                  </span>
                  {mine && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => startEdit(u)}>수정</button>}
                  {canDelete && (
                    <button type="button" className={`btn btn-sm ${open ? 'btn-on' : 'btn-danger-action'}`} disabled={busy}
                      onClick={() => setDel(open ? null : { id: u.id, dest: u.parent_id || '' })}>{open ? '닫기' : '삭제'}</button>
                  )}
                </div>
                {open && (
                  <div className="adm-confirm">
                    {people > 0 && (
                      <Field label={`소속 팀원 ${people}명을 옮길 제대`}>
                        <select className="fld-input" value={del.dest} onChange={e => setDel({ id: u.id, dest: e.target.value })}>
                          {top && <option value="">고르세요</option>}
                          {dests.map(x => <option key={x.id} value={x.id}>{x.name} ({x.echelon_ko})</option>)}
                        </select>
                      </Field>
                    )}
                    <p className="small muted">
                      {people > 0 ? `팀원 ${people}명 → ${destName || '(옮길 제대를 고르세요)'}. ` : '소속 팀원 없음. '}
                      {subs > 0 ? `하위 제대 ${subs}개 → ${subsTo}${top ? ' 제대가 됩니다' : ' 바로 아래로 올라갑니다'}. ` : ''}
                      계정과 기록은 지워지지 않습니다.
                    </p>
                    <HoldButton className="btn btn-danger-action" ms={1400} disabled={busy || (people > 0 && !del.dest)}
                      onHold={() => remove(u, people > 0 ? del.dest : '', `${u.name} 삭제${people ? ` · 팀원 ${people}명 ${destName}(으)로 이동` : ''}`)}>
                      길게 눌러 {u.name} 삭제
                    </HoldButton>
                  </div>
                )}
              </div>
            );
          })}
          {!rows.length && <Empty title="제대가 없습니다">왼쪽에서 제대를 추가하세요</Empty>}
        </div>
      </section>
    </>
  );
}

/** 교신망 목록의 삭제 단추. 실수로 지우지 않게 길게 눌러야 한다 (교신 기록도 함께 지워진다). */
function NetDelete({ name, onHold }: { name: string; onHold(): void }) {
  return (
    <HoldButton className="net-del" ms={900} title={`길게 눌러 '${name}' 삭제 (교신 기록도 지워집니다)`} onHold={onHold}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
      </svg>
    </HoldButton>
  );
}

/** 교신 한 건의 삭제 단추 (보낸 사람·지휘자에게만 보인다). 모두의 화면에서 지워지므로 길게 눌러야 한다. */
function MsgDelete({ onHold }: { onHold(): void }) {
  return (
    <HoldButton className="msg-del" ms={700} title="길게 눌러 이 교신 삭제 (모든 참여자에게서 지워집니다)" onHold={onHold}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
      </svg>
    </HoldButton>
  );
}

/**
 * 팀원 관리(편성): 왼쪽에서 팀(제대)을 고르고, 오른쪽 대상 목록에서 팀원을 골라 그 팀에 넣는다.
 * 대상 목록에는 내가 지휘하는 제대(내 제대와 그 아래)에 속한 팀원이 오른다 —
 * 본인이 설정에서 소속을 내 계통으로 바꾼 사람도 여기에 나타난다.
 * 계정 등록·정보 수정·분실 차단·삭제는 팀원 줄의 「수정」과 「새 팀원」에서 한다.
 */
function MemberAdmin({ members, error, onChanged }: { members: TeamMember[]; error: string | null; onChanged(): void }) {
  const tac = useTac();
  const me = tac.session.user;
  const all = tac.units?.all || [];
  const teams = all.filter(u => tac.canCommand(u.id));
  const [teamId, setTeamId] = useState(me.unit_id);
  const [picked, setPicked] = useState<string[]>([]);
  const [q, setQ] = useState('');
  const [sheet, setSheet] = useState<{ member: TeamMember | null } | null>(null);
  const { busy, call } = useAdminCall(onChanged);

  const team = teams.find(u => u.id === teamId) || teams[0] || null;
  const name = (m: TeamMember) => m.callsign || m.display_name;
  const byName = (a: TeamMember, b: TeamMember) => name(a).localeCompare(name(b));
  const inTeam = members.filter(m => team && m.unit_id === team.id).sort(byName);
  // 대상: 내가 다룰 수 있는 팀원 중 이 팀에 아직 없는 사람
  const pool = members.filter(m => m.manageable && (!team || m.unit_id !== team.id)).sort((a, b) => a.unit_name.localeCompare(b.unit_name) || byName(a, b));
  const needle = q.trim().toLowerCase();
  const shown = needle ? pool.filter(m => `${m.username} ${m.display_name} ${m.callsign || ''} ${m.unit_name}`.toLowerCase().includes(needle)) : pool;
  const chosen = picked.filter(id => pool.some(m => m.id === id));
  const count = (unitId: string) => members.filter(m => m.unit_id === unitId).length;

  const move = (ids: string[], unitId: string, ok: string) => call(async () => {
    for (const id of ids) await api(tac.token, `/api/team/members/${id}`, { method: 'PATCH', body: JSON.stringify({ unit_id: unitId }) });
  }, ok);
  const assign = async () => {
    if (!team || !chosen.length) return;
    if (await move(chosen, team.id, `${chosen.length}명 → ${team.name} 편성`)) setPicked([]);
  };
  const parent = team?.parent_id && tac.canCommand(team.parent_id) ? team.parent_id : null;
  // 편입 요청: 본인이 설정에서 내 계통의 제대로 소속 변경을 요청한 사람
  const requests = members.filter(m => m.approvable).sort(byName);
  const decide = (m: TeamMember, approve: boolean) => call(
    () => api(tac.token, `/api/team/members/${m.id}/join`, { method: 'POST', body: JSON.stringify({ approve }) }),
    approve ? `${name(m)} → ${m.pending_unit_name} 편입 승인` : `${name(m)} 편입 요청 거절`);

  return (
    <>
      <section className="lg panel">
        <Eyebrow right={<button type="button" className="btn btn-primary btn-sm" onClick={() => setSheet({ member: null })}>+ 새 팀원</button>}>TEAM · 팀 편성</Eyebrow>
        <div className="team-tabs" role="tablist" aria-label="편성할 팀">
          {teams.map(u => (
            <button key={u.id} type="button" role="tab" aria-selected={team?.id === u.id} className={team?.id === u.id ? 'on' : ''}
              onClick={() => { setTeamId(u.id); setPicked([]); }}>{u.name}<b>{count(u.id)}</b></button>
          ))}
        </div>
        <div className="scroll">
          {inTeam.map(m => (
            <div key={m.id} className={`adm-row ${m.active ? '' : 'off'}`}>
              <span className="adm-main">
                <b>{name(m)}{m.id === me.id && <em> 나</em>}</b>
                <small>{m.username} · {m.display_name} · {ROLE_KO[m.role]}{!m.active ? ' · 정지' : ''}</small>
              </span>
              {m.manageable && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setSheet({ member: m })}>수정</button>}
              {m.manageable && parent && (
                <button type="button" className="btn btn-sm" disabled={busy} title={`${tac.unitName(parent)}(으)로 되돌리기`}
                  onClick={() => move([m.id], parent, `${name(m)} → ${tac.unitName(parent)}`)}>빼기</button>
              )}
            </div>
          ))}
          {team && !inTeam.length && <Empty title={`${team.name}에 팀원이 없습니다`}>오른쪽 대상 목록에서 골라 넣으세요</Empty>}
          {!members.length && <Empty title={error ? '팀원 목록을 받지 못했습니다' : '팀원 확인 중'}>{error}</Empty>}
        </div>
        <p className="small muted">「빼기」는 상위 제대로 되돌립니다. 팀(알파·브라보 …)은 제대 관리에서 만듭니다.</p>
      </section>

      <section className="lg panel">
        <Eyebrow right={<span className="muted">{pool.length}명</span>}>POOL · 편성 대상</Eyebrow>
        <input className="fld-input" value={q} placeholder="이름·호출부호·아이디·제대 찾기" onChange={e => setQ(e.target.value)} />
        <div className="scroll">
          {requests.length > 0 && <div className="task-sep">편입 요청 {requests.length}건 · 승인하면 요청한 제대로 옮겨집니다</div>}
          {requests.map(m => (
            <div key={`req-${m.id}`} className="adm-row req">
              <span className="adm-main">
                <b>{name(m)}</b>
                <small>{m.username} · {ROLE_KO[m.role]} · {m.unit_name} → <em>{m.pending_unit_name}</em></small>
              </span>
              <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => decide(m, true)}>승인</button>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => decide(m, false)}>거절</button>
            </div>
          ))}
          {requests.length > 0 && <div className="task-sep">편성 대상</div>}
          {shown.map(m => {
            const on = chosen.includes(m.id);
            return (
              <button key={m.id} type="button" role="checkbox" aria-checked={on} className={`adm-row pick ${on ? 'on' : ''} ${m.active ? '' : 'off'}`}
                onClick={() => setPicked(p => (p.includes(m.id) ? p.filter(x => x !== m.id) : [...p, m.id]))}>
                <i className="adm-check" aria-hidden="true" />
                <span className="adm-main">
                  <b>{name(m)}</b>
                  <small>{m.username} · {m.display_name} · {ROLE_KO[m.role]}</small>
                </span>
                <span className="adm-unit">{m.unit_name}</span>
              </button>
            );
          })}
          {!shown.length && <Empty title={pool.length ? '찾는 팀원이 없습니다' : '편성할 대상이 없습니다'}>
            {pool.length ? undefined : '팀원이 설정에서 소속을 내 제대로 요청해 승인받거나, 「새 팀원」으로 등록하면 여기에 나옵니다'}
          </Empty>}
        </div>
        <div className="actions">
          <button type="button" className="btn" disabled={!shown.length} onClick={() => setPicked(chosen.length === shown.length ? [] : shown.map(m => m.id))}>
            {chosen.length && chosen.length === shown.length ? '선택 해제' : '모두 선택'}
          </button>
          <button type="button" className="btn btn-primary grow" disabled={busy || !team || !chosen.length} onClick={assign}>
            {chosen.length ? `${chosen.length}명 → ${team?.name || ''}에 편성` : '대상을 고르세요'}
          </button>
        </div>
      </section>

      {sheet && <MemberSheet member={sheet.member} defaultUnit={team?.id || me.unit_id} onClose={() => setSheet(null)} onChanged={onChanged} />}
    </>
  );
}

/** 팀원 계정: 새로 등록하거나, 정보 수정·비밀번호 재설정·분실 차단·삭제 */
function MemberSheet({ member, defaultUnit, onClose, onChanged }: { member: TeamMember | null; defaultUnit: string; onClose(): void; onChanged(): void }) {
  const tac = useTac();
  const me = tac.session.user;
  const units = (tac.units?.all || []).filter(u => tac.canCommand(u.id));
  const [form, setForm] = useState({
    username: member?.username || '', display_name: member?.display_name || '', callsign: member?.callsign || '',
    unit_id: member?.unit_id || defaultUnit, role: (member?.role || 'member') as Role, password: '',
  });
  const { busy, call } = useAdminCall(onChanged);

  const save = async () => {
    if (!form.display_name.trim()) return tac.toast('이름을 넣으세요', 'warn');
    let done: boolean;
    if (member) {
      if (form.password && form.password.length < 8) return tac.toast('비밀번호는 8자 이상', 'warn');
      const body = { display_name: form.display_name.trim(), callsign: form.callsign.trim() || null, unit_id: form.unit_id, role: form.role,
        ...(form.password ? { password: form.password } : {}) };
      done = await call(() => api(tac.token, `/api/team/members/${member.id}`, { method: 'PATCH', body: JSON.stringify(body) }),
        `${form.display_name} 수정${form.password ? ' · 비밀번호 재설정' : ''}`);
    } else {
      if (!form.username.trim()) return tac.toast('아이디를 넣으세요', 'warn');
      if (form.password.length < 8) return tac.toast('비밀번호는 8자 이상', 'warn');
      done = await call(() => api(tac.token, '/api/team/members', { method: 'POST', body: JSON.stringify({ ...form, callsign: form.callsign || null }) }), `${form.display_name} 등록`);
    }
    if (done) onClose();
  };

  return (
    <Sheet eyebrow="MEMBER" title={member ? `팀원 수정 · ${member.username}` : '새 팀원 등록'} onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={save}>{member ? '저장' : '등록'}</button>
      </>}>
      <div className="fld-row">
        <Field label="아이디" hint={member ? '아이디는 본인이 설정에서 바꿉니다' : undefined}>
          <input className="fld-input" value={form.username} autoCapitalize="none" disabled={!!member} onChange={e => setForm({ ...form, username: e.target.value })} />
        </Field>
        <Field label="이름"><input className="fld-input" value={form.display_name} maxLength={40} onChange={e => setForm({ ...form, display_name: e.target.value })} /></Field>
      </div>
      <div className="fld-row">
        <Field label="호출부호"><input className="fld-input" value={form.callsign} maxLength={24} onChange={e => setForm({ ...form, callsign: e.target.value })} /></Field>
        <Field label="제대">
          <select className="fld-input" value={form.unit_id} onChange={e => setForm({ ...form, unit_id: e.target.value })}>
            {!units.some(u => u.id === form.unit_id) && <option value={form.unit_id}>{tac.unitName(form.unit_id)}</option>}
            {units.map(u => <option key={u.id} value={u.id}>{u.name} ({u.echelon_ko})</option>)}
          </select>
        </Field>
      </div>
      <Field label="보직">
        <Seg value={form.role} onChange={(role: Role) => setForm({ ...form, role })}
          options={[{ v: 'member', label: '대원' }, { v: 'leader', label: '지휘자' }, ...(me.role === 'admin' ? [{ v: 'admin' as Role, label: '관리자' }] : [])]} />
      </Field>
      <Field label={member ? '비밀번호 재설정 (비우면 그대로)' : '초기 비밀번호 (8자 이상)'} hint={member ? '바꾸면 그 팀원은 다시 로그인해야 합니다' : undefined}>
        <input className="fld-input" type="password" autoComplete="new-password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} />
      </Field>
      {member && (
        <div className="sheet-actions">
          <HoldButton className="btn" ms={900} disabled={busy} title="단말 분실: 발급된 토큰을 모두 무효로"
            onHold={() => call(() => api(tac.token, `/api/team/members/${member.id}/revoke`, { method: 'POST' }), `${member.username} 접속 차단 (30초 안에 끊김)`)}>길게 눌러 접속 차단 (분실)</HoldButton>
          <HoldButton className="btn btn-danger-action" ms={1400} disabled={busy}
            onHold={() => call(() => api(tac.token, `/api/team/members/${member.id}`, { method: 'DELETE' }), `${member.username} 삭제`).then(ok => { if (ok) onClose(); })}>길게 눌러 계정 삭제</HoldButton>
        </div>
      )}
    </Sheet>
  );
}

interface Net { id: string; name: string; scope: 'all' | 'unit'; athena?: boolean }

function VoiceClip({ url, mime }: { url: string; mime?: string }) {
  const tac = useTac();
  const src = useFileUrl(tac.token, url);
  return src ? <audio className="voice" src={src} controls preload="none" /> : <span className="muted small">음성 받는 중… {mime || ''}</span>;
}

interface UserNet { id: string; name: string; owner_id: string; owner_name?: string; owner_callsign?: string; member_count: number; joined: boolean; manage: boolean }
interface NetMember { id: string; username: string; display_name: string; callsign: string | null; unit_id: string; role: string }

/** 사용자 교신망 목록 (생성·참가·삭제 뒤 바로 다시 읽는다) */
function useUserNets() {
  const tac = useTac();
  const [nets, setNets] = useState<UserNet[]>([]);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const r = await api<{ nets: UserNet[] }>(tac.token, '/api/nets');
      setNets(r.nets);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  }, [tac.token]);
  useEffect(() => {
    reload();
    const id = window.setInterval(reload, tac.link.profile === 'sat' ? 60_000 : 20_000);
    return () => window.clearInterval(id);
  }, [reload, tac.link.profile]);
  return { nets, error, reload };
}

export function Comms({ onClose }: { onClose?: () => void } = {}) {
  const tac = useTac();
  const me = tac.session.user;
  const base: Net[] = [
    { id: 'all', name: '전체망', scope: 'all' },
    { id: `unit:${me.unit_id}`, name: `${tac.session.unit?.name || '내 제대'} 지휘망`, scope: 'unit' },
  ];
  const userNets = useUserNets();
  const rooms = useGateway<{ rooms: Channel[] }>('/api/athena/channels', tac.token, tac.link.profile, 60_000);
  const joined = userNets.nets.filter(n => n.joined).map(n => ({ id: `net:${n.id}`, name: n.name, scope: 'all' as const }));
  const athenaNets = (rooms.data?.rooms || []).map(r => ({ id: r.id, name: r.name, scope: 'all' as const, athena: true }));
  const allNets: Net[] = [...base, ...joined, ...athenaNets];
  const [sel, setSel] = useState(base[0].id);
  const net = allNets.find(n => n.id === sel) || base[0];
  const userNet = net.id.startsWith('net:') ? userNets.nets.find(n => `net:${n.id}` === net.id) || null : null;

  const [form, setForm] = useState<null | { mode: 'create' } | { mode: 'join'; net: UserNet }>(null);
  const [showMembers, setShowMembers] = useState(false);
  const [text, setText] = useState('');
  const [urgent, setUrgent] = useState(false);

  const hist = useGateway<{ history: ChannelMessage[] }>(net.athena ? `/api/athena/channels/${encodeURIComponent(net.id)}/history` : null,
    tac.token, tac.link.profile, 15_000);
  // 사용자 망: 참가 전에 오간 교신도 보이게 서버 기록과 합친다
  const netHist = useGateway<{ items: SharedObject[] }>(userNet ? `/api/nets/${userNet.id}/history` : null, tac.token, tac.link.profile, 30_000);
  // 이 화면에서 지운 교신: 서버 기록(netHist)을 다시 받기 전까지 다시 나타나지 않게 거른다
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  const msgs = useMemo(() => {
    const m = new Map<string, SharedObject>();
    for (const o of netHist.data?.items || []) if (!removed.has(o.id)) m.set(o.id, o);
    for (const o of Object.values(tac.objects)) if (o.kind === 'msg' && o.data.channel === net.id) m.set(o.id, o);
    return [...m.values()].filter(o => o.data.channel === net.id).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }, [tac.objects, net.id, netHist.data, removed]);
  const removeMsg = (m: SharedObject) => {
    setRemoved(s => new Set(s).add(m.id));
    tac.del(m.id);
  };
  const unread = (id: string) => Object.values(tac.objects).filter(o => o.kind === 'msg' && o.data.channel === id && o.author_id !== me.id
    && Date.now() - Date.parse(o.created_at) < 10 * 60_000).length;
  const scroller = useRef<HTMLDivElement>(null);
  // 맨 아래(마지막 교신)를 보고 있으면, 음성 재생기·사진처럼 늦게 그려져 내용이 길어져도 맨 아래에 붙어 있는다.
  // 위로 올려 지난 교신을 읽는 중이면 끌어내리지 않는다.
  const stick = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    el.scrollTo({ top: el.scrollHeight });
    const onScroll = () => { stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; };
    const ro = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    for (const c of Array.from(el.children)) ro.observe(c);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { ro.disconnect(); el.removeEventListener('scroll', onScroll); };
  }, [msgs.length, sel]);

  const send = (extra: Partial<SharedObject['data']> = {}, file?: { blob: Blob; name: string }) => {
    const t = text.trim();
    if (!t && !file) return;
    tac.put('msg', { channel: net.id, text: t || undefined, emergency: urgent || undefined, ...extra }, { scope: net.scope, file, label: `교신 · ${net.name}` });
    setText('');
    setUrgent(false);
  };

  const call = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      tac.toast(ok, 'ok');
      await userNets.reload();
      return true;
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
      return false;
    }
  };
  const leave = (n: UserNet) => call(() => api(tac.token, `/api/nets/${n.id}/members/${me.id}`, { method: 'DELETE' }), `${n.name} 에서 나왔습니다`)
    .then(ok => ok && setSel(base[0].id));
  const remove = (n: UserNet) => call(() => api(tac.token, `/api/nets/${n.id}`, { method: 'DELETE' }), `${n.name} 삭제`)
    .then(ok => ok && setSel(base[0].id));

  // ── 음성 (누르고 말하기 → 녹음해서 보낸다. 실시간 PTT 는 위성망을 고려해 다음 단계) ──
  const [rec, setRec] = useState<{ started: number } | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const startRec = async () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return tac.toast('음성은 HTTPS 접속에서만 녹음할 수 있습니다', 'warn');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg'].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
      const r = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 16000 } : undefined);
      chunks.current = [];
      r.ondataavailable = e => e.data.size && chunks.current.push(e.data);
      r.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        const secs = Math.round((Date.now() - started) / 1000);
        if (secs < 1) return;
        const type = r.mimeType || 'audio/webm';
        const ext = type.includes('mp4') ? '.m4a' : type.includes('ogg') ? '.ogg' : '.webm';
        const blob = new Blob(chunks.current, { type });
        send({ text: `음성 ${secs}초`, duration: secs }, { blob, name: `voice${ext}` });
      };
      const started = Date.now();
      r.start();
      recorder.current = r;
      setRec({ started });
      navigator.vibrate?.(20);
    } catch {
      tac.toast('마이크를 쓸 수 없습니다 (권한 확인)', 'bad');
    }
  };
  const stopRec = () => {
    recorder.current?.state === 'recording' && recorder.current.stop();
    recorder.current = null;
    setRec(null);
  };

  // ── 실시간 PTT (오프라인·미지원이면 위 녹음 전송으로 폴백) ──
  const ptt = tac.ptt;
  const pttTx = ptt.tx?.net_id === net.id;
  const floor = ptt.floors[net.id];
  const pttRx = !!floor && floor.speaker.user_id !== me.id;
  const pttSec = ptt.tx ? Math.max(0, Math.floor((tac.now - ptt.tx.startedAt) / 1000)) : 0;
  const onPttDown = (e: React.PointerEvent) => {
    e.preventDefault();
    if (net.athena) return;
    if (tac.link.online && ptt.supported) ptt.start(net.id); else startRec();
  };
  const onPttUp = () => {
    if (ptt.tx?.net_id === net.id || ptt.starting) ptt.stop();
    if (rec) stopRec();
  };

  const lockedNets = userNets.nets.filter(n => !n.joined);

  return (
    <Page eyebrow="COMMS" title="교신" sub={`· ${net.name}`} className="comms" onClose={onClose}>
      <section className="lg panel nets-panel">
        <Eyebrow right={<button type="button" className="btn btn-primary btn-sm" onClick={() => setForm({ mode: 'create' })}>+ 새 교신망</button>}>NETS · 교신망</Eyebrow>
        <div className="scroll">
          {[...base, ...joined].map(n => {
            const u = unread(n.id);
            const un = n.id.startsWith('net:') ? userNets.nets.find(x => `net:${x.id}` === n.id) : null;
            return (
              <div key={n.id} className="net-row">
                <button type="button" className={`net-btn ${sel === n.id ? 'on' : ''}`} onClick={() => { setSel(n.id); setShowMembers(false); }}>
                  <span>{n.name}</span>
                  <span className="muted small">{un ? `비밀망 · ${un.member_count}명${un.manage ? ' · 관리' : ''}` : n.scope === 'unit' ? '계통 한정' : '전체'}</span>
                  {u > 0 && <b className="badge-count">{u}</b>}
                </button>
                {un?.manage && <NetDelete name={un.name} onHold={() => remove(un)} />}
              </div>
            );
          })}
          {lockedNets.length > 0 && <div className="task-sep">참가하지 않은 망</div>}
          {lockedNets.map(n => (
            <div key={n.id} className="net-row">
              <button type="button" className="net-btn locked" onClick={() => setForm({ mode: 'join', net: n })}>
                <span>{n.name}</span>
                <span className="muted small">비밀번호로 참가 · {n.member_count}명{n.manage ? ' · 관리' : ''}</span>
              </button>
              {n.manage && <NetDelete name={n.name} onHold={() => remove(n)} />}
            </div>
          ))}
          {athenaNets.length > 0 && <div className="task-sep">ATHENA 통신방 (읽기)</div>}
          {athenaNets.map(n => (
            <button key={n.id} type="button" className={`net-btn ${sel === n.id ? 'on' : ''}`} onClick={() => { setSel(n.id); setShowMembers(false); }}>
              <span>{n.name}</span>
              <span className="muted small">ATHENA · 읽기 전용</span>
            </button>
          ))}
          {userNets.error && <div className="muted small">교신망 목록을 받지 못했습니다: {userNets.error}</div>}
        </div>
      </section>

      <section className="lg panel log-panel">
        {userNet && (
          <div className="net-head">
            <b>{userNet.name}</b>
            <span className="muted small">관리 {userNet.owner_callsign || userNet.owner_name || '-'} · {userNet.member_count}명</span>
            <span className="net-head-actions">
              <button type="button" className={`btn btn-sm ${showMembers ? 'btn-on' : ''}`} onClick={() => setShowMembers(s => !s)}>참여자</button>
              {userNet.owner_id !== me.id && <button type="button" className="btn btn-sm" onClick={() => leave(userNet)}>나가기</button>}
              {userNet.manage && (
                <HoldButton className="btn btn-sm btn-danger-action" ms={900} title="길게 눌러 망 삭제 (교신 기록도 지워집니다)" onHold={() => remove(userNet)}>
                  길게 눌러 삭제
                </HoldButton>
              )}
            </span>
          </div>
        )}
        {userNet && showMembers ? (
          <NetMembers net={userNet} onChanged={userNets.reload} />
        ) : (
          <div className="scroll msgs" ref={scroller}>
            {net.athena ? (hist.data?.history || []).map((m, i) => (
              <div key={m.id || i} className="msg">
                <div className="msg-head"><b>{m.user_name || '참여자'}</b><span className="mono muted">{shortTime(m.timestamp, tac.now)}</span></div>
                <div>{m.message_text || (m.file_name ? `파일: ${m.file_name}` : '')}</div>
              </div>
            )) : msgs.map(m => (
              <div key={m.id} className={`msg ${m.author_id === me.id ? 'mine' : ''} ${m.data.emergency ? 'emergency' : ''} ${m.pending ? 'pending' : ''}`}>
                <div className="msg-head">
                  <b>{m.callsign || m.author_name}</b><span className="mono muted">{hhmm(m.created_at)}{m.pending ? ' · 대기' : ''}</span>
                  {tac.canEdit(m) && <MsgDelete onHold={() => removeMsg(m)} />}
                </div>
                {m.data.text && <div className="msg-text">{m.data.text}</div>}
                {m.data.file && <VoiceClip url={m.data.file.url} mime={m.data.file.mime} />}
              </div>
            ))}
            {!net.athena && !msgs.length && <Empty title="교신 없음">이 망에 남은 교신이 없습니다.</Empty>}
            {net.athena && !hist.data?.history?.length && <Empty title={hist.error ? 'ATHENA 연결 안 됨' : '기록 없음'}>{hist.error}</Empty>}
          </div>
        )}
        {!net.athena && pttRx && (
          <div className="ptt-incoming">📻 <b>{floor.speaker.callsign || floor.speaker.display_name}</b>{floor.speaker.unit_name ? ` · ${floor.speaker.unit_name}` : ''} 송신 중 · {net.name}</div>
        )}
        {!net.athena && pttTx && <div className="ptt-incoming tx">● 송신 중 · {net.name} ({pttSec}s)</div>}
        {!net.athena && !(userNet && showMembers) && (
          <div className="composer">
            <button type="button" className={`ptt-mini ${pttTx || rec ? 'rec' : ''} ${pttRx ? 'rx' : ''}`} aria-label="누르고 말하기"
              onPointerDown={onPttDown} onPointerUp={onPttUp} onPointerLeave={onPttUp} onPointerCancel={onPttUp}
              onContextMenu={e => e.preventDefault()}>
              {rec ? `● ${Math.round((tac.now - rec.started) / 1000)}s` : pttTx ? `● ${pttSec}s` : pttRx ? 'RX' : 'PTT'}
            </button>
            <button type="button" className={`btn btn-sm ${ptt.record ? 'btn-on' : ''}`} title="무전을 교신 기록(WAV)으로 남깁니다"
              onClick={() => ptt.setRecord(!ptt.record)}>기록</button>
            <button type="button" className={`ptt-memo ${rec ? 'rec' : ''}`} title="녹음해서 음성메모 보내기 (1초 이상 누르세요)"
              onPointerDown={e => { e.preventDefault(); if (!rec) startRec(); }} onPointerUp={stopRec} onPointerCancel={stopRec}
              onPointerLeave={() => rec && stopRec()} onContextMenu={e => e.preventDefault()}>🎙</button>
            <form className="composer-form" onSubmit={e => { e.preventDefault(); send(); }}>
              <input className="fld-input" value={text} maxLength={500} onChange={e => setText(e.target.value)} placeholder={`${net.name}에 송신`} enterKeyHint="send" />
              <button type="button" className={`btn ${urgent ? 'btn-danger' : ''}`} onClick={() => setUrgent(u => !u)} title="긴급 표시">긴급</button>
              <button type="submit" className="btn btn-primary">송신</button>
            </form>
          </div>
        )}
      </section>

      {form && (
        <NetForm form={form} onClose={() => setForm(null)}
          onDone={async id => { setForm(null); await userNets.reload(); if (id) setSel(`net:${id}`); }} />
      )}
    </Page>
  );
}

/** 새 교신망 (이름·비밀번호 필수) / 비밀번호로 참가 */
function NetForm({ form, onClose, onDone }: {
  form: { mode: 'create' } | { mode: 'join'; net: UserNet }; onClose(): void; onDone(id?: string): void;
}) {
  const tac = useTac();
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const create = form.mode === 'create';
  const valid = create ? name.trim().length > 0 && pw.length >= 4 && pw === pw2 : pw.length > 0;
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      if (create) {
        const r = await api<{ id: string }>(tac.token, '/api/nets', { method: 'POST', body: JSON.stringify({ name: name.trim(), password: pw }) });
        tac.toast(`${name.trim()} 교신망을 만들었습니다`, 'ok');
        onDone(r.id);
      } else {
        await api(tac.token, `/api/nets/${form.net.id}/join`, { method: 'POST', body: JSON.stringify({ password: pw }) });
        tac.toast(`${form.net.name} 참가`, 'ok');
        onDone(form.net.id);
      }
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet eyebrow="COMMS" title={create ? '새 교신망' : `${form.net.name} 참가`} onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" disabled={!valid || busy} onClick={submit}>{create ? '만들기' : '참가'}</button>
      </>}>
      <form onSubmit={e => { e.preventDefault(); submit(); }} className="net-form">
        {create && (
          <Field label="망 이름">
            <input className="fld-input" value={name} maxLength={40} autoFocus placeholder="예: 수색팀 전술망" onChange={e => setName(e.target.value)} />
          </Field>
        )}
        <Field label="비밀번호" hint={create ? '4자 이상 · 참가할 때 필요합니다' : undefined}>
          <input className="fld-input" type="password" autoComplete={create ? 'new-password' : 'current-password'} value={pw}
            autoFocus={!create} onChange={e => setPw(e.target.value)} />
        </Field>
        {create && (
          <Field label="비밀번호 확인" hint={pw2 && pw !== pw2 ? '비밀번호가 다릅니다' : undefined}>
            <input className="fld-input" type="password" autoComplete="new-password" value={pw2} onChange={e => setPw2(e.target.value)} />
          </Field>
        )}
        <button type="submit" hidden />
      </form>
    </Sheet>
  );
}

/** 참여자: 망 관리자는 사용자 추가·내보내기 */
function NetMembers({ net, onChanged }: { net: UserNet; onChanged(): void }) {
  const tac = useTac();
  const [members, setMembers] = useState<NetMember[]>([]);
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [pick, setPick] = useState('');
  const load = useCallback(async () => {
    try {
      const r = await api<{ members: NetMember[] }>(tac.token, `/api/nets/${net.id}/members`);
      setMembers(r.members);
      if (net.manage) setTeam(await api<TeamMember[]>(tac.token, '/api/team/members'));
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
    }
  }, [tac, net.id, net.manage]);
  useEffect(() => { load(); }, [load]);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      tac.toast(ok, 'ok');
      await load();
      onChanged();
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
    }
  };
  const ids = new Set(members.map(m => m.id));
  const candidates = team.filter(t => !ids.has(t.id));

  return (
    <div className="scroll net-members">
      {net.manage && (
        <div className="nm-add">
          <select className="fld-input" value={pick} onChange={e => setPick(e.target.value)}>
            <option value="">추가할 사용자 선택</option>
            {candidates.map(t => <option key={t.id} value={t.id}>{t.callsign || t.display_name} · {t.username} · {t.unit_name}</option>)}
          </select>
          <button type="button" className="btn btn-primary btn-sm" disabled={!pick}
            onClick={() => act(() => api(tac.token, `/api/nets/${net.id}/members`, { method: 'POST', body: JSON.stringify({ user_id: pick }) }), '사용자 추가').then(() => setPick(''))}>
            사용자 추가
          </button>
        </div>
      )}
      <ul className="nm-list">
        {members.map(m => (
          <li key={m.id}>
            <span><b>{m.callsign || m.display_name}</b> <small className="muted">{m.username} · {tac.unitName(m.unit_id)}{m.id === net.owner_id ? ' · 망 관리자' : ''}</small></span>
            {net.manage && m.id !== net.owner_id && (
              <button type="button" className="btn btn-sm btn-danger-action"
                onClick={() => act(() => api(tac.token, `/api/nets/${net.id}/members/${m.id}`, { method: 'DELETE' }), `${m.callsign || m.display_name} 내보냄`)}>
                내보내기
              </button>
            )}
          </li>
        ))}
        {!members.length && <li className="muted">참여자 없음</li>}
      </ul>
    </div>
  );
}

/* ───────────── 요청·보고 (임무 화면의 한 탭) ───────────── */
/** 처리 대기 요청 수 (내가 처리할 것) */
export function useTodoRequests() {
  const tac = useTac();
  const me = tac.session.user;
  return Object.values(tac.objects).filter(o => o.kind === 'request' && o.author_id !== me.id && tac.canCommand(o.unit_id) && ['sent', 'ack'].includes(String(o.data.status))).length;
}

/**
 * 요청 목록과 접촉 보고 목록. 새 요청은 버튼 하나로 시트를 열고 종류는 시트에서 고른다
 * (지도·표적에서 연 요청은 그 위치·표적이 채워진다).
 */
export function ReportsPanels({ onOpen, onNewRequest }: { onOpen(id: string): void; onNewRequest(): void }) {
  const tac = useTac();
  const me = tac.session.user;
  const [filter, setFilter] = useState<'all' | 'mine' | 'todo'>('all');
  const fix = tac.geo.fix ? { lat: tac.geo.fix.lat, lon: tac.geo.fix.lon } : null;
  const reqs = useMemo(() => Object.values(tac.objects).filter(o => o.kind === 'request')
    .filter(o => filter === 'all' || (filter === 'mine' ? o.author_id === me.id : o.author_id !== me.id && tac.canCommand(o.unit_id) && ['sent', 'ack'].includes(String(o.data.status))))
    .sort((a, b) => {
      const open = (o: SharedObject) => (['done', 'cancelled', 'denied'].includes(String(o.data.status)) ? 1 : 0);
      return open(a) - open(b) || (a.data.priority === 'urgent' ? -1 : 0) - (b.data.priority === 'urgent' ? -1 : 0) || b.created_at.localeCompare(a.created_at);
    }), [tac.objects, filter, me.id, tac]);
  const contacts = useMemo(() => Object.values(tac.objects).filter(o => o.kind === 'contact')
    .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 40), [tac.objects]);
  const todo = useTodoRequests();

  return (
    <>
      <section className="lg panel">
        <Eyebrow right={<Seg<"all" | "mine" | "todo"> value={filter} onChange={setFilter} options={[{ v: 'all', label: '전체' }, { v: 'mine', label: '내 요청' }, { v: 'todo', label: `처리할 것${todo ? ` ${todo}` : ''}` }]} />}>REQUESTS</Eyebrow>
        <div className="new-req">
          <button type="button" className="btn btn-primary" onClick={onNewRequest}>+ 새 요청</button>
        </div>
        <div className="scroll">
          {reqs.map(o => {
            const st = REQ_STATE[String(o.data.status)] || { ko: String(o.data.status), tone: '' };
            const c = o.data.geom ? geomCenter(o.data.geom) : null;
            return (
              <button key={o.id} type="button" className={`req-card ${st.tone} ${o.data.priority === 'urgent' ? 'urgent' : ''}`} onClick={() => onOpen(o.id)}>
                <span className="rc-top"><b>{REQ_KO[o.data.type as keyof typeof REQ_KO] || '요청'}</b><span className={`req-state ${st.tone}`}>{st.ko}</span></span>
                <span className="rc-mid">{PRIORITY_KO[String(o.data.priority)] || ''} · {o.callsign || o.author_name} · {hhmm(o.created_at)}{o.pending ? ' · 전송 대기' : ''}</span>
                <span className="rc-bot mono">{c ? `${mgrs(c[1], c[0])} ${rangeText(c[1], c[0], fix)}` : ''}{o.data.log?.length ? ` · ${o.data.log[o.data.log.length - 1].by}` : ''}</span>
              </button>
            );
          })}
          {!reqs.length && <Empty title="요청 없음">지도를 길게 누르거나 표적 상세에서 요청하면 그 위치로 채워집니다. 상위 지휘자가 접수·승인합니다.</Empty>}
        </div>
      </section>

      <section className="lg panel">
        <Eyebrow right={<span className="muted mono">{contacts.length}</span>}>CONTACTS · 접촉 보고</Eyebrow>
        <div className="scroll">
          {contacts.map(o => {
            const c = o.data.geom ? geomCenter(o.data.geom) : null;
            const aff = String(o.data.affiliation || 'enemy');
            return (
              <button key={o.id} type="button" className="contact-card" style={{ ['--st' as string]: STATUS[aff]?.color }} onClick={() => onOpen(o.id)}>
                <SymbolGlyph symbol={String(o.data.symbol || 'land')} status={aff} echelon={o.data.echelon} size={30} />
                <span className="cc-main">
                  <b>{o.data.label || symbolDef(String(o.data.symbol))?.name || '접촉'}{o.data.count ? ` ×${o.data.count}` : ''}</b>
                  <small>{STATUS[aff]?.ko} · {String(o.data.activity || '')} · {o.callsign || o.author_name} {hhmm(o.created_at)}{o.data.file ? ' · 📷' : ''}</small>
                </span>
                <span className="cc-side mono">{c ? rangeText(c[1], c[0], fix) : ''}<small>확인 {o.data.acks?.length || 0}</small></span>
              </button>
            );
          })}
          {!contacts.length && <Empty title="접촉 보고 없음">지도를 길게 눌러 접촉 보고를 올리면 팀 전체 지도에 부호로 표시됩니다.</Empty>}
        </div>
      </section>
    </>
  );
}
