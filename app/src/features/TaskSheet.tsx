import { useMemo, useState } from 'react';
import { useTac } from '../core/tactical';
import { isOwnShip, statusOf, targetLabel, TYPE_KO, type SharedObject } from '../types';
import { distKm } from './missions';
import { madeTargetName } from './sheets';
import { Field, Seg, Sheet } from '../ui/Sheet';

/**
 * 임무. 공유 객체(task) 하나가 임무 ID 가 되어 표적 지정부터 결과 보고까지 이어진다. ATHENA 작전명령과는 별개다.
 * 등록 → 검토 요청 → 검토 완료 → 계획 승인 요청 → 승인 → 접수 → 수행 중 → 종료 → 복귀 → 결과 보고.
 * 단계(status)·이력(log)·결과 보고(debrief)는 서버가 관리하고, 여기 시트들은 내용(임무·팀·계획)만 고친다.
 */
export const TASK_STATE: Record<string, { ko: string; tone: string }> = {
  draft: { ko: '등록', tone: '' },
  review: { ko: '검토 요청', tone: 'next' },
  reviewed: { ko: '검토 완료', tone: 'next' },
  plan: { ko: '승인 요청', tone: 'next' },
  approved: { ko: '승인', tone: 'live' },
  rejected: { ko: '반려', tone: 'order' },
  assigned: { ko: '하달', tone: 'next' },
  accepted: { ko: '접수', tone: 'next' },
  active: { ko: '수행 중', tone: 'live' },
  done: { ko: '종료', tone: 'done' },
  aborted: { ko: '중단', tone: 'order' },
  returned: { ko: '복귀', tone: 'done' },
  reported: { ko: '결과 보고', tone: 'done' },
  cancelled: { ko: '취소', tone: 'off' },
  edit: { ko: '변경', tone: '' },
};
export const TASK_PRIORITY_KO: Record<string, string> = { urgent: '긴급', priority: '우선', routine: '통상' };
// 서버 store.TASK_TYPES 와 같은 순서·값을 유지한다
export const TASK_TYPE_KO: Record<string, string> = {
  recon: '정찰', surveil: '감시', track: '추적', block: '차단', strike: '공격', defend: '방어', board: '나포·검문', other: '기타',
};
export const TASK_OUTCOME: Record<string, { ko: string; tone: string }> = {
  success: { ko: '완료', tone: 'done' }, partial: { ko: '부분 완료', tone: 'next' }, fail: { ko: '미완료', tone: 'order' },
};
/** 결과 보고까지 끝났거나 취소된 임무가 아니면 진행 중 */
export const OPEN_TASK = (o: SharedObject) => !['reported', 'cancelled'].includes(String(o.data.status));

export const TASK_STAGES = ['표적', '임무', '검토', '편성', '협조', '계획', '수행', '결과'];
/** 전체 8단계 중 지금 단계 (1~8). 끝났으면 9, 취소는 0 */
export function taskStage(o: SharedObject): number {
  const s = String(o.data.status);
  if (s === 'cancelled') return 0;
  if (s === 'reported') return 9;
  if (s === 'draft') return 2;
  if (s === 'review' || s === 'rejected') return 3;
  if (s === 'reviewed') return o.data.team ? 6 : 4;
  return 7;
}

type Row = Record<string, string>;
export interface TaskPlan { depart?: string; start?: string; end?: string; rtb?: string }
export interface TaskDebrief { outcome: string; summary: string; notes?: string; target_update?: string; by?: string; at?: string }

/** 내용만 고친다: 단계·이력·결과 보고는 서버 것이 유지된다 */
function patchTask(tac: ReturnType<typeof useTac>, o: SharedObject, patch: SharedObject['data'], what: string) {
  const { status: _s, log: _l, debrief: _d, ...rest } = o.data;
  tac.put('task', { ...rest, ...patch }, { id: o.id, scope: o.scope, label: `임무 ${what} · ${String(o.data.title).slice(0, 16)}` });
  tac.toast(tac.link.online ? `${what} 저장` : '통신 두절 · 보낼 함에 저장', tac.link.online ? 'ok' : 'warn');
}

/** 이름이 있는 줄 목록 편집 (팀원 · 계획 단계) */
function Rows({ rows, cols, max, add, onChange }: {
  rows: Row[]; cols: { key: string; placeholder: string; type?: string }[]; max: number; add: string; onChange(rows: Row[]): void;
}) {
  return (
    <div className="rows-edit">
      {rows.map((r, i) => (
        <div className="rows-line" key={i}>
          {cols.map(c => (
            <input key={c.key} className="fld-input" type={c.type || 'text'} value={r[c.key] || ''} placeholder={c.placeholder} maxLength={40}
              onChange={e => onChange(rows.map((x, j) => (j === i ? { ...x, [c.key]: e.target.value } : x)))} />
          ))}
          <button type="button" className="btn btn-sm" aria-label="줄 삭제" onClick={() => onChange(rows.filter((_, j) => j !== i))}>✕</button>
        </div>
      ))}
      {rows.length < max && <button type="button" className="btn btn-sm" onClick={() => onChange([...rows, {}])}>{add}</button>}
    </div>
  );
}
const named = (rows: Row[]) => rows.filter(r => (r.name || '').trim());

/** 임무 등록·수정 (2단계: 임무 부여). initialTargetId 는 상황도에서 고른 표적 */
export function TaskSheet({ edit, initialTargetId, onClose, onSaved }: {
  edit?: SharedObject | null; initialTargetId?: string; onClose(): void; onSaved?(id: string): void;
}) {
  const tac = useTac();
  const d = edit?.data || {};
  const [mtype, setMtype] = useState(String(d.mtype || 'recon'));
  const [purpose, setPurpose] = useState(String(d.purpose || ''));
  const [desired, setDesired] = useState(String(d.desired || ''));
  const [title, setTitle] = useState(String(d.title || ''));
  const [note, setNote] = useState(String(d.note || ''));
  const [assignee, setAssignee] = useState(String(d.assignee_unit || ''));
  const [targetId, setTargetId] = useState(String(d.target_id || initialTargetId || ''));
  const [priority, setPriority] = useState<'urgent' | 'priority' | 'routine'>((d.priority as 'urgent') || 'priority');
  const [scope, setScope] = useState<'all' | 'unit'>(edit?.scope || 'unit');

  // 임무를 줄 수 있는 제대: 내 제대와 그 아래 (관리자는 전체)
  const units = useMemo(() => {
    const all = tac.units?.all || [...(tac.units?.chain || []), ...(tac.units?.children || [])];
    return all.filter(u => tac.session.user.role === 'admin' || u.id === tac.session.user.unit_id || tac.canCommand(u.id));
  }, [tac]);
  // 관련 표적 후보: ATHENA 표적 + 지도에 만든 접촉 보고·마커 (ATHENA 가 꺼져 있어도 지도에 만든 것은 고를 수 있다)
  // 가까운 것부터: 기준은 내 GPS, 없으면 ATHENA 자함. 목록에는 이름(TN) · 피아 · 거리를 보인다
  const fix = tac.geo.fix;
  const refLat = fix?.lat, refLon = fix?.lon;
  const targets = useMemo(() => {
    const own = Object.values(tac.targets).find(isOwnShip);
    const from = refLat != null && refLon != null ? { lat: refLat, lon: refLon } : own ? { lat: own.latitude, lon: own.longitude } : null;
    const far = (lat: number, lon: number) => (from ? distKm(from.lat, from.lon, lat, lon) : null);
    const athena = Object.values(tac.targets).filter(t => !isOwnShip(t)).map(t => {
      const tn = targetLabel(t);
      const title = t.name && t.name !== tn ? t.name : TYPE_KO[t.type || ''] || '표적';
      return { id: t.id, label: `${tn} · ${title}`, tag: statusOf(t).ko, lon: t.longitude, lat: t.latitude, km: far(t.latitude, t.longitude) };
    });
    const seen = new Set(athena.map(t => t.id));
    const made = Object.values(tac.objects)
      .filter(o => (o.kind === 'contact' || o.kind === 'marker') && o.data.geom?.type === 'Point' && !seen.has(o.id))
      .map(o => {
        const [lon, lat] = o.data.geom!.coordinates as [number, number];
        const kind = o.kind === 'contact' ? '접촉 보고' : '마커';
        return { id: o.id, label: `${o.data.tn ? String(o.data.tn) : 'TN 대기'} · ${madeTargetName(o)}`, tag: kind, lon, lat, km: far(lat, lon) };
      });
    return [...athena, ...made].sort((a, b) => (a.km ?? Infinity) - (b.km ?? Infinity) || a.label.localeCompare(b.label));
  }, [tac.targets, tac.objects, refLat, refLon]);
  const range = (km: number | null) => (km == null ? '' : km < 1 ? ` · ${Math.round(km * 1000)}m` : ` · ${km.toFixed(km < 100 ? 1 : 0)}km`);

  const target = targets.find(t => t.id === targetId);
  // 고치는 중인 임무의 표적이 지금은 목록에 없어도(범위 밖·삭제) 기존 연결을 지우지 않는다
  const keepOld = !target && !!targetId && targetId === String(d.target_id || '');
  const valid = title.trim().length > 0;

  const save = () => {
    if (!valid) return;
    const { status: _s, log: _l, debrief: _d, ...rest } = d;
    const id = tac.put('task', {
      ...rest,
      title: title.trim(),
      mtype,
      purpose: purpose.trim() || undefined,
      desired: desired.trim() || undefined,
      note: note.trim() || undefined,
      assignee_unit: assignee || undefined,
      assignee_name: assignee ? tac.unitName(assignee) : undefined,
      priority,
      target_id: target?.id ?? (keepOld ? String(d.target_id) : undefined),
      target_name: target ? target.label : keepOld ? (d.target_name as string | undefined) : undefined,
      ...(target ? { geom: { type: 'Point', coordinates: [target.lon, target.lat] } } : keepOld && d.geom ? { geom: d.geom } : {}),
      label: title.trim().slice(0, 20),
    }, { id: edit?.id, scope, label: `임무 ${edit ? '수정' : '등록'} · ${title.trim().slice(0, 16)}` });
    tac.toast(tac.link.online ? `임무 ${edit ? '수정' : '등록'}` : '통신 두절 · 보낼 함에 저장', tac.link.online ? 'ok' : 'warn');
    onClose();
    onSaved?.(id);
  };

  return (
    <Sheet eyebrow="TASKING" title={edit ? '임무 수정' : '새 임무'} onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" disabled={!valid} onClick={save}>{edit ? '저장' : '등록'}</button>
      </>}>
      <Field label="임무 종류">
        <div className="chips-pick">{Object.entries(TASK_TYPE_KO).map(([v, label]) => (
          <button key={v} type="button" className={mtype === v ? 'on' : ''} onClick={() => setMtype(v)}>{label}</button>
        ))}</div>
      </Field>
      <Field label="임무">
        <input className="fld-input" value={title} maxLength={80} autoFocus={!edit} placeholder="예: 초계선 ALPHA 감시"
          onChange={e => setTitle(e.target.value)} />
      </Field>
      <Field label="임무 목적">
        <textarea className="fld-input" rows={2} value={purpose} maxLength={400} placeholder="왜 하는가" onChange={e => setPurpose(e.target.value)} />
      </Field>
      <Field label="요구 결과">
        <textarea className="fld-input" rows={2} value={desired} maxLength={400} placeholder="무엇을 얻어야 끝나는가" onChange={e => setDesired(e.target.value)} />
      </Field>
      <Field label="담당 제대">
        <select className="fld-input" value={assignee} onChange={e => setAssignee(e.target.value)}>
          <option value="">지정 안 함</option>
          {units.map(u => <option key={u.id} value={u.id}>{u.name}{u.callsign ? ` (${u.callsign})` : ''}</option>)}
        </select>
      </Field>
      <Field label="관련 표적">
        <select className="fld-input" value={targetId} onChange={e => setTargetId(e.target.value)}>
          <option value="">없음</option>
          {keepOld && <option value={targetId}>{String(d.target_name || targetId)} (지금 지도에 없음)</option>}
          {targets.map(t => <option key={t.id} value={t.id}>{t.label} · {t.tag}{range(t.km)}</option>)}
        </select>
        {targets.length > 0 && <span className="fld-hint">{fix ? '내 위치' : '자함'}에서 가까운 순서</span>}
        {targets.length === 0 && <span className="fld-hint">지도에 표적이 없습니다. 지도를 길게 눌러 접촉 보고나 마커를 만들면 여기에 나옵니다.</span>}
      </Field>
      <Field label="우선순위">
        <Seg<'urgent' | 'priority' | 'routine'> value={priority} onChange={setPriority}
          options={[{ v: 'urgent', label: '긴급' }, { v: 'priority', label: '우선' }, { v: 'routine', label: '통상' }]} />
      </Field>
      <Field label="공유 범위" hint="내 계통만: 상위·하위 제대만 봅니다">
        <Seg<'all' | 'unit'> value={scope} onChange={setScope} options={[{ v: 'unit', label: '내 계통만' }, { v: 'all', label: '전체' }]} />
      </Field>
      <Field label="지시 내용">
        <textarea className="fld-input" rows={3} value={note} maxLength={400} placeholder="수행 방법, 시한, 보고 요령"
          onChange={e => setNote(e.target.value)} />
      </Field>
    </Sheet>
  );
}

/** 팀 편성 및 자원 (4단계) */
export function TeamSheet({ o, onClose }: { o: SharedObject; onClose(): void }) {
  const tac = useTac();
  const d = o.data;
  const [team, setTeam] = useState<Row[]>((d.team as Row[] | undefined) || []);
  const [equipment, setEquipment] = useState(String(d.equipment || ''));
  const [uav, setUav] = useState<'y' | 'n'>(d.uav ? 'y' : 'n');
  const [coord, setCoord] = useState(String(d.coord || ''));
  const save = () => {
    patchTask(tac, o, { team: named(team), equipment: equipment.trim() || undefined, uav: uav === 'y', coord: coord.trim() || undefined }, '팀 편성');
    onClose();
  };
  return (
    <Sheet eyebrow="FORCE & RESOURCE" title="팀 편성 및 자원" onClose={onClose} wide
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" onClick={save}>저장</button>
      </>}>
      <Field label="수행 인원">
        <Rows rows={team} max={20} add="+ 팀원" onChange={setTeam}
          cols={[{ key: 'name', placeholder: '이름·호출부호' }, { key: 'role', placeholder: '역할 (예: 조장, 관측)' }]} />
      </Field>
      <Field label="장비">
        <textarea className="fld-input" rows={2} value={equipment} maxLength={400} placeholder="휴대·추가 장비" onChange={e => setEquipment(e.target.value)} />
      </Field>
      <Field label="무인체계 지원" hint="필요로 두면 임무 화면에서 바로 정찰 자산을 요청할 수 있습니다">
        <Seg<'y' | 'n'> value={uav} onChange={setUav} options={[{ v: 'n', label: '불필요' }, { v: 'y', label: '필요' }]} />
      </Field>
      <Field label="협조사항">
        <textarea className="fld-input" rows={2} value={coord} maxLength={400} placeholder="타 부서·부대와 맞출 것" onChange={e => setCoord(e.target.value)} />
      </Field>
    </Sheet>
  );
}

export const PLAN_TIMES: { key: keyof TaskPlan; label: string }[] = [
  { key: 'depart', label: '출발' }, { key: 'start', label: '임무 개시' }, { key: 'end', label: '임무 종료' }, { key: 'rtb', label: '복귀' },
];

/** 작전계획 등록 (6단계) */
export function PlanSheet({ o, onClose }: { o: SharedObject; onClose(): void }) {
  const tac = useTac();
  const d = o.data;
  const [plan, setPlan] = useState<TaskPlan>((d.plan as TaskPlan | undefined) || {});
  const [phases, setPhases] = useState<Row[]>((d.phases as Row[] | undefined) || []);
  const [owner, setOwner] = useState(String(d.plan_owner || ''));
  const save = () => {
    patchTask(tac, o, { plan, phases: named(phases), plan_owner: owner.trim() || undefined }, '작전계획');
    onClose();
  };
  return (
    <Sheet eyebrow="PLAN" title="작전계획" onClose={onClose} wide
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" onClick={save}>저장</button>
      </>}>
      <div className="fld-grid">
        {PLAN_TIMES.map(t => (
          <Field key={t.key} label={`${t.label} 예정`}>
            <input className="fld-input" type="datetime-local" value={plan[t.key] || ''}
              onChange={e => setPlan(s => ({ ...s, [t.key]: e.target.value }))} />
          </Field>
        ))}
      </div>
      <Field label="주요 단계">
        <Rows rows={phases} max={12} add="+ 단계" onChange={setPhases}
          cols={[{ key: 'at', placeholder: '시각', type: 'time' }, { key: 'name', placeholder: '단계 (예: 감시 구역 진입)' }, { key: 'owner', placeholder: '담당' }]} />
      </Field>
      <Field label="계획 담당자">
        <input className="fld-input" value={owner} maxLength={40} placeholder="이름·호출부호" onChange={e => setOwner(e.target.value)} />
      </Field>
    </Sheet>
  );
}

/** 임무 결과 보고 (8단계). 제출하면 임무가 '결과 보고' 단계로 닫힌다 */
export function DebriefSheet({ o, onClose }: { o: SharedObject; onClose(): void }) {
  const tac = useTac();
  const [outcome, setOutcome] = useState('success');
  const [summary, setSummary] = useState('');
  const [notes, setNotes] = useState('');
  const [targetUpdate, setTargetUpdate] = useState('');
  const submit = () => {
    if (!summary.trim()) return;
    tac.setStatus(o.id, 'reported', '', {
      debrief: { outcome, summary: summary.trim(), notes: notes.trim() || undefined, target_update: targetUpdate.trim() || undefined },
    });
    tac.toast(tac.link.online ? '임무 결과 보고 제출' : '통신 두절 · 보낼 함에 저장', tac.link.online ? 'ok' : 'warn');
    onClose();
  };
  return (
    <Sheet eyebrow="DEBRIEF" title="임무 결과 보고" onClose={onClose} wide
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" disabled={!summary.trim()} onClick={submit}>제출</button>
      </>}>
      <Field label="임무 완료 여부">
        <Seg value={outcome} onChange={setOutcome} options={Object.entries(TASK_OUTCOME).map(([v, r]) => ({ v, label: r.ko }))} />
      </Field>
      <Field label="수행 결과">
        <textarea className="fld-input" rows={3} value={summary} maxLength={600} placeholder="무엇을 했고 요구 결과를 얼마나 얻었는가" onChange={e => setSummary(e.target.value)} />
      </Field>
      <Field label="특이사항">
        <textarea className="fld-input" rows={2} value={notes} maxLength={600} onChange={e => setNotes(e.target.value)} />
      </Field>
      {o.data.target_name ? (
        <Field label={`표적 정보 갱신 · ${String(o.data.target_name)}`} hint="임무 이력에 남습니다. ATHENA 표적은 바꾸지 않습니다">
          <textarea className="fld-input" rows={2} value={targetUpdate} maxLength={400} placeholder="식별·위치·상태 변화" onChange={e => setTargetUpdate(e.target.value)} />
        </Field>
      ) : null}
    </Sheet>
  );
}
