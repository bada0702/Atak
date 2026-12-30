import { useMemo, useState, type ReactNode } from 'react';
import {
  ORDER_STATE, shortTime, STAGE_KO, useGateway,
  type Environment, type EnvValues, type Incident, type Order,
} from '../athena';
import { activeSos, staleness, useTac } from '../core/tactical';
import { bearingDeg, distKm, mdhm, pad3, type GeoState } from '../geo';
import { contactMotion, isOwnShip, STATUS, statusOf, targetLabel, TYPE_KO, type LinkState, type SessionInfo, type SharedObject, type Target } from '../types';
import { geomCenter, hhmm, REQ_KO, REQ_STATE, type Draft } from '../features/sheets';
import { TargetStatus } from '../features/TargetStatus';
import { BDA_FRIENDLY, BDA_RESULT, BdaSheet, EQUIP_KO, ReadySheet, type BdaTarget } from '../features/CombatSheets';
import {
  DebriefSheet, OPEN_TASK, PLAN_TIMES, PlanSheet, TASK_OUTCOME, TASK_PRIORITY_KO, TASK_STAGES, TASK_STATE, TASK_TYPE_KO,
  TaskSheet, taskStage, TeamSheet, type TaskDebrief, type TaskPlan,
} from '../features/TaskSheet';
import { HoldButton } from '../ui/Sheet';
import { ReportsPanels, useTodoRequests } from './Shared';
import { OpsBoard, OpsFlowBar, OpsTimeline } from '../features/OpsFlow';
import {
  OPS_STAGE, OPS_STEPS, cffStage, collectOpsItems, nextOpsStage, opsBoardStats, opsCounts, taskProgress, withCffStage,
  type OpsItem, type OpsStepKey,
} from '../features/opsFlow';
import { Empty, Eyebrow } from '../ui/common';
import StatusBar from '../ui/StatusBar';

export interface PageProps {
  session: SessionInfo;
  targets: Target[];
  geo: GeoState;
  link: LinkState;
  now: number;
  /** at: 목록이 알던 마지막 위치 [lon, lat] — 표적이 사라져도 그 자리로 간다 */
  onShowTarget(id: string, at?: [number, number]): void;
  onClose?(): void;
}

/**
 * 다이얼 화면 공통 틀: 제목줄 · (탭 줄) · 본문.
 * 탭은 제목줄 안에 두지 않는다 — 제목줄은 GPS·통신 칩과 한 줄을 나눠 쓰므로 폰에서는 뒤쪽 탭이 잘린다.
 */
export function Page({ eyebrow, title, sub, tabs, onClose, children, className = '' }: {
  eyebrow: string; title: string; sub?: ReactNode; tabs?: ReactNode; onClose?: () => void; children: ReactNode; className?: string;
}) {
  return (
    <div className={`screen page ${className}`}>
      <StatusBar eyebrow={eyebrow} title={title} sub={sub} onClose={onClose} />
      {tabs ? <div className="page-tabbar">{tabs}</div> : null}
      <div className="page-body">{children}</div>
    </div>
  );
}

/** Page 제목줄 아래 탭 줄. badge 가 있으면 탭 이름 옆에 숫자로 표시한다. */
export function PageTabs<T extends string>({ items, value, onChange, className = '', label }: {
  items: readonly { k: NoInfer<T>; ko: string; badge?: ReactNode }[]; value: T; onChange(k: NoInfer<T>): void; className?: string; label?: string;
}) {
  return (
    <span className={`page-tabs ${className}`} role="tablist" aria-label={label}>
      {items.map(t => (
        <button key={t.k} type="button" role="tab" aria-selected={value === t.k} className={value === t.k ? 'on' : ''} onClick={() => onChange(t.k)}>
          {t.ko}{t.badge ? <b>{t.badge}</b> : null}
        </button>
      ))}
    </span>
  );
}

/** 내 제대 교신망에 짧은 보고를 올린다 (브리핑 확인·임무 진행 보고) */
function useUnitReport() {
  const tac = useTac();
  return (text: string, extra: Record<string, unknown> = {}) => {
    tac.put('msg', { channel: `unit:${tac.session.user.unit_id}`, text, ...extra }, { scope: 'unit', label: text.slice(0, 20) });
    tac.toast(tac.link.online ? '보고 전송' : '통신 두절 · 보낼 함에 저장', tac.link.online ? 'ok' : 'warn');
  };
}

function useEnv(p: PageProps): { env: EnvValues | null; error: string | null } {
  const { data, error } = useGateway<Environment>('/api/weather', p.session.token, p.link.profile, 60_000);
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

/* ───────────── 임무 (작전 브리핑 · 임무 · 요청·보고 통합) ───────────── */
type TaskTab = 'tasks' | 'reports';
type Sel = { k: 'task' | 'order'; id: string } | null;
const PRI_RANK: Record<string, number> = { urgent: 0, priority: 1, routine: 2 };

/** 받은 임무 중 아직 접수하지 않은 것 + 내가 검토·승인할 임무 + 처리할 요청 (다이얼 알림 수) */
export function useTaskBadge() {
  const tac = useTac();
  const todoReq = useTodoRequests();
  const me = tac.session.user;
  const todo = Object.values(tac.objects).filter(o => o.kind === 'task' && (
    (o.data.assignee_unit === me.unit_id && ['approved', 'assigned'].includes(String(o.data.status)) && o.author_id !== me.id)
    || (['review', 'plan'].includes(String(o.data.status)) && tac.canCommand(o.unit_id) && (o.author_id !== me.id || me.role === 'admin'))
  )).length;
  return todoReq + todo;
}

/** 진행 중인 ATHENA 사건 (옛 브리핑의 임무 개요). 확인하면 내 제대 교신망에 남는다 */
function IncidentCard({ p }: { p: PageProps }) {
  const inc = useGateway<{ incidents: Incident[] }>('/api/athena/incidents', p.session.token, p.link.profile);
  const incident = activeIncident(inc.data?.incidents);
  const tac = useTac();
  const report = useUnitReport();
  if (!incident) return null;
  const acks = new Set(Object.values(tac.objects)
    .filter(o => o.kind === 'msg' && o.data.tag === 'brief-ack' && o.data.ref === incident.id).map(o => o.author_id));
  const iAcked = acks.has(p.session.user.id);
  const last = incident.timeline[incident.timeline.length - 1];
  return (
    <div className="incident-card">
      <div className="ic-head">
        <span className="ic-tag">OPORD</span>
        <b>{incident.title}</b>
        <span className="muted">{STAGE_KO[incident.stage] || incident.stage} · {incident.priority}</span>
      </div>
      {incident.plan && <p className="ic-plan">{incident.plan}</p>}
      {last && <div className="ic-last"><span className="mono muted">{shortTime(last.at, p.now)}</span> {last.text}</div>}
      <div className="ic-foot">
        <span className="muted">확인 {acks.size}명</span>
        <button type="button" className={`btn ${iAcked ? 'btn-on' : 'btn-primary'}`} disabled={iAcked}
          onClick={() => report(`[브리핑 확인] ${incident.title}`, { tag: 'brief-ack', ref: incident.id })}>
          {iAcked ? '확인함' : '브리핑 확인'}
        </button>
      </div>
    </div>
  );
}

export interface MissionRequest {
  /** 임무 화면에서 연 요청이면 그 임무에 연결한다 */
  mission?: { id: string; title: string };
  target?: Target | null;
  initial?: 'isr';
}

export type TasksProps = PageProps & {
  focusId?: string | null;
  onOpen(id: string): void;
  onNewRequest(m?: MissionRequest): void;
  /** ② 임무 허브에서 바로 화력(CFF)·9-Line 후송 추가 */
  onNewFire?(m: MissionRequest): void;
  onNewMedevac?(m: MissionRequest): void;
  /** 연결된 요청·화력 마커를 지도에서 보기 */
  onMapObject?(id: string): void;
  /** 탭 제어 (다른 화면의 4단계 흐름 막대에서 요청·보고 탭으로 바로 오게) */
  tab?: TaskTab;
  onTab?(t: TaskTab): void;
  onGoStep?(k: OpsStepKey): void;
};

export function Tasks(p: TasksProps) {
  const tac = useTac();
  const [localTab, setLocalTab] = useState<TaskTab>('tasks');
  const tab = p.tab ?? localTab;
  const setTab = p.onTab ?? setLocalTab;
  const [sel, setSel] = useState<Sel>(p.focusId ? { k: 'task', id: p.focusId } : null);
  const [sheet, setSheet] = useState<{ edit: SharedObject | null } | null>(null);
  const todo = useTodoRequests();
  const flow = useMemo(() => opsCounts(tac.objects), [tac.objects]);
  const advanceOpsItem = (it: OpsItem) => {
    const o = tac.objects[it.id];
    if (!o || !it.canAdvance) return;
    const next = nextOpsStage(cffStage(o));
    if (!next) return;
    tac.put('marker', withCffStage(o, next), { id: o.id, scope: o.scope, label: `화력요청 ${OPS_STAGE[next].ko}` });
    tac.toast(`화력요청(CFF) ${OPS_STAGE[next].ko}`, 'ok');
  };
  const { data, error } = useGateway<{ orders: Order[] }>('/api/athena/orders', p.session.token, p.link.profile);
  const orders = useMemo(() => [...(data?.orders || [])].sort((a, b) =>
    (ORDER_STATE[a.status]?.rank ?? 5) - (ORDER_STATE[b.status]?.rank ?? 5) || b.created.localeCompare(a.created)), [data]);
  const tasks = useMemo(() => Object.values(tac.objects).filter(o => o.kind === 'task').sort((a, b) =>
    Number(OPEN_TASK(b)) - Number(OPEN_TASK(a))
    || (PRI_RANK[String(a.data.priority)] ?? 3) - (PRI_RANK[String(b.data.priority)] ?? 3)
    || b.created_at.localeCompare(a.created_at)), [tac.objects]);

  const cur: Sel = sel && (sel.k === 'task' ? tac.objects[sel.id] : orders.some(o => o.id === sel.id)) ? sel
    : tasks[0] ? { k: 'task', id: tasks[0].id } : orders[0] ? { k: 'order', id: orders[0].id } : null;

  const tabs = <PageTabs value={tab} onChange={setTab} items={[{ k: 'tasks', ko: '임무' }, { k: 'reports', ko: '요청·보고', badge: todo }]} />;

  return (
    <Page eyebrow="TASKING" title="임무" tabs={tabs} className={`tasks ${tab === 'reports' ? 'reports' : ''}`} onClose={p.onClose}>
      <div className="ops-flow-wrap">
        <OpsFlowBar active={tab === 'reports' ? 'execute' : 'mission'} onGo={p.onGoStep}
          counts={{ missions: flow.missions, ops: flow.pendingOps, done: flow.doneOps }} />
      </div>
      {tab === 'reports' ? (
        <ReportsPanels onOpen={p.onOpen} onNewRequest={() => p.onNewRequest()}
          onNewFire={p.onNewFire ? () => p.onNewFire!({}) : undefined}
          onNewMedevac={p.onNewMedevac ? () => p.onNewMedevac!({}) : undefined}
          onMap={it => p.onMapObject?.(it.id)}
          onTask={id => { setTab('tasks'); setSel({ k: 'task', id }); }}
          onAdvance={advanceOpsItem} />
      ) : (
        <>
          <section className="glass panel task-list">
            <IncidentCard p={p} />
            <Eyebrow right={<button type="button" className="btn btn-primary btn-sm" onClick={() => setSheet({ edit: null })}>+ 새 임무</button>}>TASK LIST</Eyebrow>
            <div className="scroll">
              {tasks.map(o => {
                const s = TASK_STATE[String(o.data.status)] || { ko: String(o.data.status), tone: 'off' };
                return (
                  <button type="button" key={o.id} className={`task ${s.tone} ${cur?.k === 'task' && cur.id === o.id ? 'on' : ''}`} onClick={() => setSel({ k: 'task', id: o.id })}>
                    <span className="task-top">
                      <span className="task-state">{s.ko}{o.data.mtype ? ` · ${TASK_TYPE_KO[String(o.data.mtype)] || ''}` : ''}</span>
                      {o.data.priority === 'urgent' && <span className="task-pri">긴급</span>}
                      <span className="mono muted">{hhmm(o.created_at)}{o.pending ? ' · 전송 대기' : ''}</span>
                    </span>
                    <span className="task-text">{String(o.data.title)}{o.data.assignee_name ? ` · ${String(o.data.assignee_name)}` : ''}</span>
                  </button>
                );
              })}
              {orders.length > 0 && <div className="task-sep">ATHENA 작전명령</div>}
              {orders.map(x => {
                const s = ORDER_STATE[x.status] || { ko: x.status, tone: 'off' };
                return (
                  <button type="button" key={x.id} className={`task ${s.tone} ${cur?.k === 'order' && cur.id === x.id ? 'on' : ''}`} onClick={() => setSel({ k: 'order', id: x.id })}>
                    <span className="task-top"><span className="task-state">{s.ko}</span><span className="mono muted">{shortTime(x.created, p.now)}</span></span>
                    <span className="task-text">{x.task}{x.target ? ` · ${x.target.tn || ''} ${x.target.name || ''}` : ''}</span>
                  </button>
                );
              })}
              {!tasks.length && !orders.length && (
                <Empty title="임무 없음">{error ? `ATHENA 명령을 받지 못했습니다 (${error.slice(0, 60)}). ` : ''}+ 새 임무로 등록하거나 상황도에서 표적을 골라 임무를 만들 수 있습니다.</Empty>
              )}
            </div>
          </section>

          <section className="glass panel task-detail">
            {cur?.k === 'task' && tac.objects[cur.id] ? (
              <TaskDetail key={cur.id} o={tac.objects[cur.id]} p={p} onEdit={o => setSheet({ edit: o })} onOpen={p.onOpen} onNewRequest={p.onNewRequest}
                onNewFire={p.onNewFire} onNewMedevac={p.onNewMedevac} onMapObject={p.onMapObject} />
            ) : cur?.k === 'order' ? (
              <OrderDetail o={orders.find(x => x.id === cur.id)!} p={p} />
            ) : <Empty title="선택한 임무 없음">+ 새 임무로 만들거나 ATHENA 명령이 하달되면 여기에 표시됩니다.</Empty>}
          </section>
        </>
      )}
      {sheet && <TaskSheet edit={sheet.edit} onClose={() => setSheet(null)} />}
    </Page>
  );
}

type Step = 'mission' | 'team' | 'plan' | 'result';
const STEPS: { v: Step; label: string }[] = [
  { v: 'mission', label: '임무' }, { v: 'team', label: '팀·지원' }, { v: 'plan', label: '계획' }, { v: 'result', label: '결과' },
];
const planTime = (v?: string) => (v ? `${v.slice(5, 10).replace('-', '/')} ${v.slice(11, 16)}` : '-');
const CANCELLABLE = ['draft', 'review', 'reviewed', 'plan', 'rejected', 'approved', 'assigned', 'accepted'];

/** 모바일에서 만든 임무: 임무 ID 하나로 등록 → 검토 → 편성·협조 → 계획 → 수행 → 결과 보고까지 이어진다 */
function TaskDetail({ o, p, onEdit, onOpen, onNewRequest, onNewFire, onNewMedevac, onMapObject }: {
  o: SharedObject; p: PageProps; onEdit(o: SharedObject): void; onOpen(id: string): void; onNewRequest(m: MissionRequest): void;
  onNewFire?(m: MissionRequest): void; onNewMedevac?(m: MissionRequest): void; onMapObject?(id: string): void;
}) {
  const tac = useTac();
  const me = p.session.user;
  const d = o.data;
  const status = String(d.status);
  const st = TASK_STATE[status] || { ko: status, tone: 'off' };
  const stage = taskStage(o);
  const [step, setStep] = useState<Step>(stage >= 8 ? 'result' : stage >= 6 ? 'plan' : stage >= 4 ? 'team' : 'mission');
  const [sheet, setSheet] = useState<'team' | 'plan' | 'debrief' | null>(null);
  const [note, setNote] = useState('');

  const canEdit = tac.canEdit(o);
  // 검토·승인은 상위 지휘자만 (자기 임무는 스스로 승인하지 못한다)
  const canApprove = tac.canCommand(o.unit_id) && (o.author_id !== me.id || me.role === 'admin');
  const canWork = canEdit || (!!d.assignee_unit && d.assignee_unit === me.unit_id);
  const target = d.target_id ? p.targets.find(t => t.id === d.target_id) || null : null;
  const onMap = !!d.target_id && (!!target || !!tac.objects[String(d.target_id)]);
  const log = (d.log || []) as { status: string; by: string; at: string; note?: string }[];
  const team = (d.team || []) as { name: string; role?: string }[];
  const plan = (d.plan || {}) as TaskPlan;
  const phases = (d.phases || []) as { name: string; at?: string; owner?: string }[];
  const debrief = d.debrief as TaskDebrief | undefined;
  const requests = Object.values(tac.objects).filter(x => x.kind === 'request' && x.data.mission_id === o.id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const hasPlan = PLAN_TIMES.some(t => plan[t.key]);
  const mission = { id: o.id, title: String(d.title) };
  // 4단계 작전 흐름: 1.상황 → 2.임무 → 3.요청/실행 → 4.보고완료
  const progress = taskProgress(o);
  const linkedOps = collectOpsItems(tac.objects, { missionId: o.id });

  const advanceLinked = (it: OpsItem) => {
    const src = tac.objects[it.id];
    if (!src || !it.canAdvance) return;
    const next = nextOpsStage(cffStage(src));
    if (!next) return;
    tac.put('marker', withCffStage(src, next), { id: src.id, scope: src.scope, label: `화력요청 ${OPS_STAGE[next].ko}` });
    tac.toast(`화력요청(CFF) ${OPS_STAGE[next].ko}`, 'ok');
  };

  const go = (next: string) => { tac.setStatus(o.id, next, note.trim()); setNote(''); };
  const wantsNote = (canApprove && ['review', 'plan'].includes(status)) || (canWork && status === 'active');

  return (
    <>
      <div className="td-head">
        <div>
          <div className="td-title">{String(d.title)}</div>
          <div className="td-sub">등록 {o.callsign || o.author_name} · {hhmm(o.created_at)} · {o.id.slice(0, 8)}{o.pending ? ' · 전송 대기' : ''}</div>
        </div>
        <span className={`badge ${st.tone}`}>{st.ko}</span>
      </div>
      <ol className="ops-steps" aria-label="4단계 작전 진행">
        {OPS_STEPS.map((s, i) => {
          const done = progress.done[i];
          const nowStep = !done && !progress.cancelled && progress.step === s.no;
          return (
            <li key={s.key} className={done ? 'done' : nowStep ? 'now' : ''} title={s.long}>
              <b>{s.no}</b><span>{s.ko}</span>
            </li>
          );
        })}
      </ol>
      <ol className="stage-bar" aria-label="작전 진행 단계">
        {TASK_STAGES.map((name, i) => (
          <li key={name} className={stage === 0 ? '' : i + 1 < stage ? 'done' : i + 1 === stage ? 'now' : ''}>{name}</li>
        ))}
      </ol>
      <span className="page-tabs step-tabs" role="tablist">
        {STEPS.map(x => (
          <button key={x.v} type="button" role="tab" aria-selected={step === x.v} className={step === x.v ? 'on' : ''} onClick={() => setStep(x.v)}>
            {x.label}{x.v === 'team' && requests.length ? <b>{requests.length}</b> : null}
          </button>
        ))}
      </span>

      <div className="scroll td-body">
        <div className="ops-hub-block">
          <div className="ops-hub-head">
            <span className="eyebrow">③ 연결된 요청 · 화력 · 후송 · 보고</span>
            {canWork && (
              <span className="ops-add-row">
                <button type="button" className="btn btn-sm" onClick={() => onNewRequest({ mission, target, initial: d.uav ? 'isr' : undefined })}>+ 요청</button>
                {onNewFire && <button type="button" className="btn btn-sm" onClick={() => onNewFire({ mission, target })}>+ 화력(CFF)</button>}
                {onNewMedevac && <button type="button" className="btn btn-sm btn-danger-action" onClick={() => onNewMedevac({ mission, target })}>+ 9L 후송</button>}
              </span>
            )}
          </div>
          <OpsTimeline items={linkedOps} compact
            onOpen={onOpen} onMap={it => onMapObject?.(it.id)} onAdvance={advanceLinked}
            empty="이 임무에 연결된 요청·화력·후송이 없습니다. 위 버튼으로 바로 추가하세요." />
          {(debrief || log.length > 0) && (
            <div className="ops-report-block">
              <span className="eyebrow">보고</span>
              {debrief && (
                <div className="ops-report-card">
                  <b>{TASK_OUTCOME[debrief.outcome]?.ko || debrief.outcome} · {String(debrief.summary)}</b>
                  <small className="muted">{debrief.by || ''}{debrief.at ? ` · ${hhmm(debrief.at)}` : ''}{debrief.notes ? ` — ${debrief.notes}` : ''}</small>
                </div>
              )}
              {!debrief && log.length > 0 && (
                <ul className="log">
                  {log.slice(-3).reverse().map((l, i) => (
                    <li key={i}><span className="mono muted">{hhmm(l.at)}</span><span className={`log-state ${TASK_STATE[l.status]?.tone || ''}`}>{TASK_STATE[l.status]?.ko || l.status}</span><span>{l.by}{l.note ? ` — ${l.note}` : ''}</span></li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
        {step === 'mission' && (
          <>
            <div className="cards3">
              <div className="mini"><small>임무 종류</small><b>{TASK_TYPE_KO[String(d.mtype)] || '-'}</b></div>
              <div className="mini"><small>담당</small><b>{String(d.assignee_name || '지정 안 함')}</b></div>
              <div className="mini"><small>우선순위</small><b>{TASK_PRIORITY_KO[String(d.priority)] || '-'}</b></div>
            </div>
            <dl className="kv">
              <dt>표적</dt><dd>{String(d.target_name || '-')}{target ? ` · ${statusOf(target).ko}` : d.target_id && !onMap ? ' · 지금 지도에 없음' : ''}</dd>
              {!!d.purpose && <><dt>목적</dt><dd>{String(d.purpose)}</dd></>}
              {!!d.desired && <><dt>요구 결과</dt><dd>{String(d.desired)}</dd></>}
              {!!d.note && <><dt>지시</dt><dd>{String(d.note)}</dd></>}
            </dl>
            <div className="td-row">
              {onMap && <button type="button" className="btn btn-sm" onClick={() => p.onShowTarget(String(d.target_id))}>표적 지도에 표시</button>}
              {canEdit && <button type="button" className="btn btn-sm" onClick={() => onEdit(o)}>임무 수정</button>}
            </div>
          </>
        )}

        {step === 'team' && (
          <>
            <Eyebrow right={canEdit && <button type="button" className="btn btn-sm" onClick={() => setSheet('team')}>편성 수정</button>}>FORCE</Eyebrow>
            {team.length ? (
              <ul className="td-list">{team.map((m, i) => <li key={i}><b>{m.name}</b><span className="muted">{m.role || ''}</span></li>)}</ul>
            ) : <p className="muted td-empty">등록된 수행 인원이 없습니다.</p>}
            <dl className="kv">
              {!!d.equipment && <><dt>장비</dt><dd>{String(d.equipment)}</dd></>}
              <dt>무인체계</dt><dd>{d.uav ? '지원 필요' : '불필요'}</dd>
              {!!d.coord && <><dt>협조</dt><dd>{String(d.coord)}</dd></>}
            </dl>
            <Eyebrow right={canWork && (
              <button type="button" className="btn btn-sm" onClick={() => onNewRequest({ mission, target, initial: d.uav ? 'isr' : undefined })}>
                {d.uav ? '+ 무인체계·지원 요청' : '+ 지원 요청'}
              </button>
            )}>COORDINATION</Eyebrow>
            {requests.length ? (
              <ul className="td-list">
                {requests.map(r => {
                  const rs = REQ_STATE[String(r.data.status)] || { ko: String(r.data.status), tone: '' };
                  return (
                    <li key={r.id}>
                      <button type="button" className="td-link" onClick={() => onOpen(r.id)}>
                        <b>{REQ_KO[r.data.type as keyof typeof REQ_KO] || '요청'}</b>
                        <span className="muted">{r.callsign || r.author_name} · {hhmm(r.created_at)}</span>
                      </button>
                      <span className={`req-state ${rs.tone}`}>{rs.ko}</span>
                    </li>
                  );
                })}
              </ul>
            ) : <p className="muted td-empty">이 임무로 올린 지원 요청이 없습니다.</p>}
          </>
        )}

        {step === 'plan' && (
          <>
            <Eyebrow right={canEdit && <button type="button" className="btn btn-sm" onClick={() => setSheet('plan')}>계획 수정</button>}>PLAN</Eyebrow>
            <div className="cards4">
              {PLAN_TIMES.map(t => <div className="mini" key={t.key}><small>{t.label}</small><b className="mono">{planTime(plan[t.key])}</b></div>)}
            </div>
            {phases.length > 0 && (
              <ul className="td-list">
                {phases.map((x, i) => <li key={i}><span className="mono muted">{x.at || '--:--'}</span><b>{x.name}</b><span className="muted">{x.owner || ''}</span></li>)}
              </ul>
            )}
            {!!d.plan_owner && <dl className="kv"><dt>계획 담당</dt><dd>{String(d.plan_owner)}</dd></dl>}
            <Eyebrow>진행 · 변경 이력</Eyebrow>
            {log.length ? (
              <ul className="log">
                {log.slice().reverse().map((l, i) => (
                  <li key={i}><span className="mono muted">{hhmm(l.at)}</span><span className={`log-state ${TASK_STATE[l.status]?.tone || ''}`}>{TASK_STATE[l.status]?.ko || l.status}</span><span>{l.by}{l.note ? ` — ${l.note}` : ''}</span></li>
                ))}
              </ul>
            ) : <p className="muted td-empty">아직 이력이 없습니다.</p>}
          </>
        )}

        {step === 'result' && (debrief ? (
          <>
            <div className="cards3">
              <div className="mini"><small>완료 여부</small><b>{TASK_OUTCOME[debrief.outcome]?.ko || debrief.outcome}</b></div>
              <div className="mini"><small>보고</small><b>{debrief.by || '-'}</b></div>
              <div className="mini"><small>시각</small><b className="mono">{debrief.at ? hhmm(debrief.at) : '-'}</b></div>
            </div>
            <dl className="kv">
              <dt>수행 결과</dt><dd>{debrief.summary}</dd>
              {!!debrief.notes && <><dt>특이사항</dt><dd>{debrief.notes}</dd></>}
              {!!debrief.target_update && <><dt>표적 갱신</dt><dd>{String(d.target_name || '')} — {debrief.target_update}</dd></>}
            </dl>
          </>
        ) : (
          <p className="muted td-empty">
            {['done', 'aborted', 'returned'].includes(status) ? '임무가 끝났습니다. 결과 보고를 제출하면 임무가 닫힙니다.' : '임무 종료 후 결과 보고를 작성합니다.'}
          </p>
        ))}
      </div>

      {wantsNote && (
        <input className="fld-input td-note-in" value={note} maxLength={200} onChange={e => setNote(e.target.value)}
          placeholder={status === 'active' ? '진행 상황·중단 사유 (선택)' : '검토 의견·반려 사유 (선택)'} />
      )}
      <div className="actions td-actions">
        {status === 'draft' && canEdit && <button type="button" className="btn btn-primary" onClick={() => go('review')}>검토 요청</button>}
        {status === 'review' && (canApprove
          ? <><button type="button" className="btn btn-primary" onClick={() => go('reviewed')}>검토 완료 (수행 가능)</button><button type="button" className="btn" onClick={() => go('rejected')}>반려</button></>
          : <span className="muted td-wait">상위 지휘자 검토 대기</span>)}
        {status === 'reviewed' && canEdit && (
          <>
            {!team.length && <button type="button" className="btn" onClick={() => setSheet('team')}>팀 편성</button>}
            {!hasPlan && <button type="button" className="btn" onClick={() => setSheet('plan')}>계획 등록</button>}
            <button type="button" className="btn btn-primary" disabled={!hasPlan} title={hasPlan ? undefined : '작전계획 시각을 먼저 등록하세요'} onClick={() => go('plan')}>계획 승인 요청</button>
          </>
        )}
        {status === 'plan' && (canApprove
          ? <><button type="button" className="btn btn-primary" onClick={() => go('approved')}>계획 승인</button><button type="button" className="btn" onClick={() => go('rejected')}>반려</button></>
          : <span className="muted td-wait">상위 지휘자 승인 대기</span>)}
        {status === 'rejected' && canEdit && (
          <>
            <button type="button" className="btn btn-primary" onClick={() => go('review')}>검토 재요청</button>
            {hasPlan && <button type="button" className="btn" onClick={() => go('plan')}>계획 승인 재요청</button>}
          </>
        )}
        {['approved', 'assigned'].includes(status) && canWork && <button type="button" className="btn" onClick={() => go('accepted')}>접수</button>}
        {['approved', 'assigned', 'accepted'].includes(status) && canWork && <button type="button" className="btn btn-primary" onClick={() => go('active')}>임무 개시</button>}
        {status === 'active' && canWork && (
          <>
            <button type="button" className="btn" disabled={!note.trim()} onClick={() => go('active')}>진행 보고</button>
            <button type="button" className="btn btn-primary" onClick={() => go('done')}>임무 종료</button>
            <button type="button" className="btn" onClick={() => go('aborted')}>중단</button>
          </>
        )}
        {['done', 'aborted'].includes(status) && canWork && <button type="button" className="btn" onClick={() => go('returned')}>복귀 확인</button>}
        {['done', 'aborted', 'returned'].includes(status) && canWork && <button type="button" className="btn btn-primary" onClick={() => setSheet('debrief')}>결과 보고</button>}
        {canEdit && CANCELLABLE.includes(status) && <button type="button" className="btn" onClick={() => go('cancelled')}>취소</button>}
        {canEdit && (
          <HoldButton className="btn btn-danger-action" ms={900} title="길게 눌러 삭제" onHold={() => { tac.del(o.id); tac.toast('임무 삭제', 'info'); }}>
            길게 눌러 삭제
          </HoldButton>
        )}
      </div>
      {sheet === 'team' && <TeamSheet o={o} onClose={() => setSheet(null)} />}
      {sheet === 'plan' && <PlanSheet o={o} onClose={() => setSheet(null)} />}
      {sheet === 'debrief' && <DebriefSheet o={o} onClose={() => setSheet(null)} />}
    </>
  );
}

/** ATHENA 작전명령 (읽기 전용 · 진행 보고만) */
function OrderDetail({ o, p }: { o: Order; p: PageProps }) {
  const report = useUnitReport();
  const st = ORDER_STATE[o.status] || { ko: o.status, tone: 'off' };
  const onMap = o.target && p.targets.some(t => t.id === o.target!.id);
  return (
    <>
      <div className="td-head">
        <div>
          <div className="td-title">{o.task}{o.target ? ` · ${o.target.name || o.target.tn}` : ''}</div>
          <div className="td-sub">ATHENA · 지시 {o.log[0]?.actor || 'ATHENA'} · {shortTime(o.created, p.now)} 하달 · {o.id}{o.incident_id ? ` · ${o.incident_id}` : ''}</div>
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
        {(['접수', '수행 중', '완료'] as const).map(k => (
          <button key={k} type="button" className={`btn ${k === '완료' ? 'btn-primary' : ''}`}
            onClick={() => report(`[임무 ${k}] ${o.task}${o.target ? ` · ${o.target.tn || o.target.name || ''}` : ''}`, { tag: 'task', ref: o.id })}>{k}</button>
        ))}
      </div>
    </>
  );
}

/* ───────────── 현황 (전투 현황판) ───────────── */
type FeedRow = { at: number; tone: 'bad' | 'warn' | 'info' | 'ok'; tag: string; text: string; id?: string; pos?: [number, number] };

/** onOpen: 접촉 보고 상세 시트(확인·고치기·삭제)를 연다. ATHENA 표적은 지도로 간다 (모바일에서 고칠 수 없음). */
/** 위협 표적을 누르면 표적 상황 페이지(현장 현황 업데이트·임무 부여)를 연다. 양식·임무 시트는 App 이 띄운다. */
export function Status(p: PageProps & {
  onEdit(d: Draft): void; onTask(targetId: string): void; onOpenTask(id: string): void; onRelocate(id: string): void;
  onGoStep?(k: OpsStepKey): void; onOpenTeam?(): void;
}) {
  const tac = useTac();
  const me = p.session.user;
  const ord = useGateway<{ orders: Order[] }>('/api/athena/orders', p.session.token, p.link.profile);
  const inc = useGateway<{ incidents: Incident[] }>('/api/athena/incidents', p.session.token, p.link.profile);
  const { env } = useEnv(p);
  const incident = activeIncident(inc.data?.incidents);
  const [sheet, setSheet] = useState<{ type: 'bda'; targetId?: string } | { type: 'ready' } | null>(null);
  const [focus, setFocus] = useState<string | null>(null);

  // 기준 위치: 내 GPS, 없으면 ATHENA 자함
  const own = p.targets.find(isOwnShip);
  const fix = p.geo.fix;
  const from = fix ? { lat: fix.lat, lon: fix.lon } : own ? { lat: own.latitude, lon: own.longitude } : null;
  const km = (lat: number, lon: number) => (from ? distKm(from.lat, from.lon, lat, lon) : null);
  const kmText = (d: number | null) => (d == null ? '-' : d < 1 ? `${Math.round(d * 1000)}m` : `${d.toFixed(d < 100 ? 1 : 0)}km`);

  // ── 위협: ATHENA 표적 + 지도에 만든 접촉 보고(적·미식별)를 합쳐 가까운 순으로 ──
  // 피아가 아군·중립이 아닌 것은 모두 위협으로 본다 (ATHENA 가 모르는 분류값을 보내도 빠지지 않게).
  const threats = useMemo(() => {
    const klass = (st: string) => (st === 'enemy' || st === 'danger' ? 'enemy' : 'unknown');
    const closingOn = (lat: number, lon: number, speed?: number, heading?: number) => {
      // 접근: 침로가 나를 향하고(±60°) 움직이고 있을 때
      if (!from || (speed ?? 0) <= 1 || heading == null) return false;
      return Math.abs(((bearingDeg(lat, lon, from.lat, from.lon) - heading + 540) % 360) - 180) <= 60;
    };
    const athena = p.targets.filter(t => !isOwnShip(t) && !['friendly', 'neutral'].includes(t.status || '')).map(t => {
      const tn = targetLabel(t);
      const title = t.name && t.name !== tn ? t.name : TYPE_KO[t.type || ''] || '표적';
      const st = statusOf(t);
      return {
        id: t.id, title, name: `${title} (${tn})`, klass: klass(t.status || ''), color: st.color, ko: st.ko, lat: t.latitude, lon: t.longitude,
        sub: `${tn} · ${st.ko} · ${Math.round(t.speed ?? 0)}kn${t.heading != null ? ` ${pad3(t.heading)}°` : ''}`,
        d: km(t.latitude, t.longitude), closing: closingOn(t.latitude, t.longitude, t.speed, t.heading),
        times: `등록 ${mdhm(t.first_seen)} · 갱신 ${mdhm(t.last_update)}`,
      };
    });
    const seen = new Set(athena.map(x => x.id));
    const contacts = Object.values(tac.objects)
      .filter(o => o.kind === 'contact' && o.data.geom?.type === 'Point' && !seen.has(o.id) && !['friendly', 'neutral'].includes(String(o.data.affiliation || 'enemy')))
      .map(o => {
        const [lon, lat] = o.data.geom!.coordinates as [number, number];
        const aff = String(o.data.affiliation || 'enemy');
        const st = STATUS[aff] || { color: '#94a3b8', ko: '미분류' };
        const title = String(o.data.label || '접촉 보고');
        const tn = o.data.tn ? String(o.data.tn) : 'TN 대기';
        const mv = contactMotion(o.data);
        return {
          id: o.id, title, name: `${title} (${tn})`, klass: klass(aff), color: st.color, ko: st.ko, lat, lon,
          sub: `${tn} · 접촉 보고 · ${st.ko}${mv ? ` · ${mv.text}` : ''} · ${o.callsign || o.author_name}`, d: km(lat, lon),
          closing: mv ? closingOn(lat, lon, mv.kn, mv.heading) : false,
          times: `등록 ${mdhm(o.created_at)}${o.updated_at && o.updated_at !== o.created_at ? ` · 갱신 ${mdhm(o.updated_at)}` : ''}`,
        };
      });
    return [...athena, ...contacts].sort((a, b) => (a.d ?? Infinity) - (b.d ?? Infinity));
  }, [p.targets, tac.objects, from?.lat, from?.lon]); // eslint-disable-line react-hooks/exhaustive-deps
  const enemies = threats.filter(x => x.klass === 'enemy').length;
  const unknowns = threats.length - enemies;
  const nearest = threats[0];

  // ── 아군: 위치 보고 상태 ──
  const pos = Object.values(tac.positions);
  const stale = (k: 'live' | 'late' | 'lost') => pos.filter(x => staleness(x.t, p.now) === k).length;
  const byUnit = useMemo(() => {
    const m = new Map<string, { live: number; late: number; lost: number }>();
    for (const x of pos) {
      const row = m.get(x.unit_id) || { live: 0, late: 0, lost: 0 };
      row[staleness(x.t, p.now)]++;
      m.set(x.unit_id, row);
    }
    return [...m.entries()].sort((a, b) => tac.unitName(a[0]).localeCompare(tac.unitName(b[0])));
  }, [tac.positions, Math.floor(p.now / 15_000)]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 비상 · 임무 · 요청 ──
  const objs = Object.values(tac.objects);
  const sos = objs.filter(activeSos);
  const tasks = objs.filter(o => o.kind === 'task' && OPEN_TASK(o))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const requests = objs.filter(o => o.kind === 'request' && ['sent', 'ack', 'approved'].includes(String(o.data.status)))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const waiting = requests.filter(o => ['sent', 'ack'].includes(String(o.data.status))).length;

  // ── 교전 결과 · 전투력 (현장에서 입력한 보고) ──
  const bdas = objs.filter(o => o.kind === 'bda').sort((a, b) => b.created_at.localeCompare(a.created_at));
  const kills = bdas.filter(o => ['destroyed', 'neutralized'].includes(String(o.data.result))).length;
  const losses = bdas.reduce((n, o) => n + (Number(o.data.casualties) || 0), 0);
  const bdaOf = (targetId: string) => bdas.find(o => o.data.target_id === targetId);
  const ready = new Map<string, SharedObject>();   // 제대마다 가장 최근 보고
  for (const o of objs.filter(x => x.kind === 'ready').sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    const u = String(o.data.unit_id || o.unit_id);
    if (!ready.has(u)) ready.set(u, o);
  }
  const bdaTargets: BdaTarget[] = threats.map(x => ({ id: x.id, lon: x.lon, lat: x.lat, label: `${x.name} · ${x.ko} · ${kmText(x.d)}` }));
  const unitRows = [...new Set([...byUnit.map(([id]) => id), ...ready.keys()])].sort((a, b) => tac.unitName(a).localeCompare(tac.unitName(b)));
  const level = (n: number) => (n <= 25 ? 'bad' : n <= 50 ? 'warn' : 'ok');
  const orders = (ord.data?.orders || []).filter(o => !['cancelled', 'done'].includes(o.status)).slice(0, 4);

  // ── 최근 상황: ATHENA 사건 기록 + 현장 보고를 시간순으로 ──
  const feed = useMemo(() => {
    const rows: FeedRow[] = [];
    for (const i of inc.data?.incidents || []) {
      for (const e of i.timeline) rows.push({ at: Date.parse(e.at), tone: e.kind === 'killchain' ? 'warn' : 'info', tag: 'ATHENA', text: e.text });
    }
    for (const o of objs) {
      const who = o.callsign || o.author_name;
      const at = Date.parse(o.created_at);
      if (o.kind === 'sos') rows.push({ at, tone: 'bad', tag: 'SOS', text: `${who} 비상${activeSos(o) ? '' : ' (해제)'}`, id: o.id });
      else if (o.kind === 'contact') rows.push({ at, tone: 'warn', tag: '접촉', text: `${o.data.tn ? `${o.data.tn} ` : ''}${o.data.label || '접촉 보고'} · ${who}`, id: o.id });
      else if (o.kind === 'request') rows.push({ at, tone: 'warn', tag: '요청', text: `${REQ_KO[o.data.type as keyof typeof REQ_KO] || '지원 요청'} · ${who} · ${REQ_STATE[String(o.data.status)]?.ko || ''}`, id: o.id });
      else if (o.kind === 'task') rows.push({ at, tone: 'info', tag: '임무', text: `${o.data.title || '임무'} · ${TASK_STATE[String(o.data.status)]?.ko || ''}`, id: o.id });
      else if (o.kind === 'bda') {
        const hit = o.data.friendly && o.data.friendly !== 'none' ? ` · 아군 피해 ${BDA_FRIENDLY[String(o.data.friendly)]}${Number(o.data.casualties) ? ` ${o.data.casualties}명` : ''}` : '';
        rows.push({ at, tone: hit ? 'bad' : 'ok', tag: '교전', text: `${o.data.target_name} ${BDA_RESULT[String(o.data.result)]?.ko || ''}${hit} · ${who}`, id: o.data.geom ? o.id : undefined });
      } else if (o.kind === 'ready') {
        const low = Math.min(Number(o.data.ammo), Number(o.data.fuel));
        rows.push({ at, tone: low <= 25 || o.data.equipment === 'down' ? 'bad' : low <= 50 || o.data.equipment === 'limited' ? 'warn' : 'info', tag: '전투력',
          text: `${o.data.unit_name} · 인원 ${o.data.present}/${o.data.total} · 탄약 ${o.data.ammo}% · 연료 ${o.data.fuel}% · ${who}` });
      }
    }
    // 위치를 함께 둔다 — 클릭 때 표적이 사라졌어도 그 자리로 이동해 표시한다
    for (const r of rows) { const g = r.id ? tac.objects[r.id]?.data.geom : undefined; if (g) r.pos = geomCenter(g); }
    return rows.filter(r => Number.isFinite(r.at)).sort((a, b) => b.at - a.at).slice(0, 16);
  }, [inc.data, tac.objects]); // eslint-disable-line react-hooks/exhaustive-deps

  const kpi = (label: string, value: ReactNode, tone = '', sub?: ReactNode) => (
    <div className={`sit-kpi ${tone}`}><small>{label}</small><b>{value}</b>{sub != null && <span>{sub}</span>}</div>
  );
  const linkTone = !p.link.online ? 'bad' : p.link.athena ? 'ok' : 'warn';
  // ④ 현황 → 4단계 작전 보드 (활성 접촉 → 진행 임무 → 미처리 요청·후송 → 가용 인원·장비)
  const board = opsBoardStats({
    targets: p.targets, objects: tac.objects, positions: pos,
    from: from ? { lat: from.lat, lon: from.lon } : null, now: p.now,
  });

  if (focus) {
    return (
      <Page eyebrow="TARGET" title="표적 상황" className="tgt-page" onClose={() => setFocus(null)}>
        <TargetStatus id={focus} targets={p.targets} onEdit={p.onEdit} onTask={p.onTask} onOpenTask={p.onOpenTask}
          onShowOnMap={p.onShowTarget} onRelocate={p.onRelocate} onBack={() => setFocus(null)} />
      </Page>
    );
  }

  return (
    <Page eyebrow="SITUATION" title="전투 현황" className="status"
      sub={incident ? `· ${incident.title} · ${STAGE_KO[incident.stage] || incident.stage} 단계` : (from ? `· 작전구역 · ${fix ? '내 위치' : '자함'} 가까운 순` : '· 작전구역 · 위치 없음')}
      onClose={p.onClose}>
      <OpsBoard stats={board} onGo={k => p.onGoStep?.(k)} onShowTarget={id => p.onShowTarget(id)} onOpenTeam={p.onOpenTeam} />
      <section className="sit-kpis">
        {kpi('적·위험', enemies, enemies ? 'bad' : '')}
        {kpi('미식별', unknowns, unknowns ? 'warn' : '')}
        {kpi('교전 전과', kills, kills ? 'ok' : '', losses ? `아군 피해 ${losses}명` : `보고 ${bdas.length}건`)}
        {kpi('최근접 위협', nearest ? kmText(nearest.d) : '-', nearest ? (nearest.closing ? 'bad' : 'warn') : '', nearest ? `${nearest.title}${nearest.closing ? ' · 접근' : ''}` : '없음')}
        {kpi('팀원 위치', `${stale('live')}/${pos.length}`, stale('lost') ? 'warn' : pos.length ? 'ok' : '', stale('lost') ? `두절 ${stale('lost')}` : stale('late') ? `지연 ${stale('late')}` : '정상')}
        {kpi('비상 SOS', sos.length, sos.length ? 'bad pulse' : '')}
        {kpi('대기 요청', waiting, waiting ? 'warn' : '', `임무 ${tasks.length}건 진행`)}
        {kpi('통신', p.link.online ? (p.link.athena ? 'ATHENA' : 'GW') : '두절', linkTone, tac.outbox.pending.length ? `보낼 함 ${tac.outbox.pending.length}` : p.link.profile === 'sat' ? 'MeshCore' : 'LTE')}
      </section>

      <section className="glass panel">
        <Eyebrow right={<button type="button" className="btn btn-primary btn-sm" onClick={() => setSheet({ type: 'bda' })}>+ 교전 결과</button>}>THREATS · 위협 표적 {threats.length}</Eyebrow>
        <div className="scroll">
          {threats.map(x => {
            const bda = bdaOf(x.id);
            return (
              <button key={x.id} type="button" className="sit-row" style={{ ['--st' as string]: x.color }} onClick={() => setFocus(x.id)}>
                <i className="sit-dot" />
                <span className="sit-main"><b>{x.title}</b><small>{x.sub}</small><small className="mono">{x.times}</small></span>
                {bda && <span className={`chip ${BDA_RESULT[String(bda.data.result)]?.tone || ''}`}>{BDA_RESULT[String(bda.data.result)]?.ko}</span>}
                {x.closing && <span className="chip warn">접근</span>}
                <span className="sit-range mono">{kmText(x.d)}</span>
              </button>
            );
          })}
          {!threats.length && <Empty title="위협 표적 없음">작전구역 안 ATHENA 표적과 접촉 보고에 적·미식별이 없습니다{p.link.athena === false ? ' (ATHENA 연결 끊김 — 표적이 갱신되지 않습니다)' : ''}</Empty>}
        </div>
      </section>

      <section className="glass panel">
        <Eyebrow right={<button type="button" className="btn btn-primary btn-sm" onClick={() => setSheet({ type: 'ready' })}>+ 전투력 보고</button>}>FRIENDLY · 아군</Eyebrow>
        <div className="scroll">
          {sos.map(o => (
            <button key={o.id} type="button" className="sit-row sos" onClick={() => p.onShowTarget(o.id)}>
              <i className="sit-dot" />
              <span className="sit-main"><b>{o.callsign || o.author_name} 비상</b><small>{tac.unitName(o.unit_id)} · {hhmm(o.created_at)} 발신</small></span>
              <span className="chip warn">SOS</span>
            </button>
          ))}
          {unitRows.map(unitId => {
            const c = byUnit.find(([id]) => id === unitId)?.[1];
            const r = ready.get(unitId)?.data;
            return (
              <div key={unitId} className="sit-row flat sit-unit">
                <span className="sit-main">
                  <b>{tac.unitName(unitId)}{unitId === me.unit_id && <em> 내 제대</em>}</b>
                  {r
                    ? <small>인원 {String(r.present)}/{String(r.total)} · 장비 <i className={EQUIP_KO[String(r.equipment)]?.tone}>{EQUIP_KO[String(r.equipment)]?.ko}</i> · {hhmm(ready.get(unitId)!.created_at)} 보고</small>
                    : <small>전투력 보고 없음</small>}
                </span>
                {r && (
                  <span className="sit-gauges">
                    <span className={`sit-gauge ${level(Number(r.ammo))}`} title={`탄약 ${r.ammo}%`}><small>탄약</small><i><b style={{ width: `${Number(r.ammo)}%` }} /></i><em className="mono">{String(r.ammo)}</em></span>
                    <span className={`sit-gauge ${level(Number(r.fuel))}`} title={`연료 ${r.fuel}%`}><small>연료</small><i><b style={{ width: `${Number(r.fuel)}%` }} /></i><em className="mono">{String(r.fuel)}</em></span>
                  </span>
                )}
                {c && <span className="sit-counts mono" title="위치 보고: 정상 · 지연 · 두절"><b className="ok">{c.live}</b><b className={c.late ? 'warn' : 'muted'}>{c.late}</b><b className={c.lost ? 'bad' : 'muted'}>{c.lost}</b></span>}
              </div>
            );
          })}
          {!unitRows.length && !sos.length && <Empty title="아군 보고 없음">팀원이 위치 공유를 켜거나 전투력 보고를 올리면 제대별 상태가 나옵니다</Empty>}

          <div className="task-sep">임무·요청</div>
          {tasks.slice(0, 5).map(o => (
            <button key={o.id} type="button" className="sit-row" disabled={!o.data.target_id && !o.data.geom}
              onClick={() => p.onShowTarget(String(o.data.target_id || o.id))}>
              <span className="sit-main"><b>{String(o.data.title || '임무')}</b><small>{String(o.data.assignee_name || '담당 미지정')}{o.data.target_name ? ` · ${o.data.target_name}` : ''}</small></span>
              <span className={`badge ${TASK_STATE[String(o.data.status)]?.tone || ''}`}>{TASK_STATE[String(o.data.status)]?.ko || String(o.data.status)}</span>
            </button>
          ))}
          {requests.slice(0, 4).map(o => (
            <button key={o.id} type="button" className="sit-row" disabled={!o.data.geom} onClick={() => p.onShowTarget(o.id)}>
              <span className="sit-main"><b>{REQ_KO[o.data.type as keyof typeof REQ_KO] || '지원 요청'}</b><small>{o.callsign || o.author_name} · {hhmm(o.created_at)}</small></span>
              <span className={`badge ${REQ_STATE[String(o.data.status)]?.tone || ''}`}>{REQ_STATE[String(o.data.status)]?.ko || String(o.data.status)}</span>
            </button>
          ))}
          {orders.map(o => (
            <div key={o.id} className="sit-row flat">
              <span className="sit-main"><b>{o.task}</b><small>ATHENA 명령 · {o.assignee?.name || o.assignee?.tn || '미배정'}</small></span>
              <span className={`badge ${ORDER_STATE[o.status]?.tone || ''}`}>{ORDER_STATE[o.status]?.ko || o.status}</span>
            </div>
          ))}
          {!tasks.length && !requests.length && !orders.length && <p className="small muted pad">진행 중인 임무·요청이 없습니다</p>}
        </div>
      </section>

      <section className="glass panel">
        <Eyebrow right={<span className="muted">최근 순</span>}>LOG · 최근 상황</Eyebrow>
        <div className="scroll">
          {feed.map((r, i) => (
            <button key={i} type="button" className={`sit-feed ${r.tone}`} disabled={!r.id} onClick={() => r.id && p.onShowTarget(r.id, r.pos)}>
              <span className="mono muted">{shortTime(new Date(r.at).toISOString(), p.now)}</span>
              <span className="sit-tag">{r.tag}</span>
              <span className="sit-text">{r.text}</span>
            </button>
          ))}
          {!feed.length && <Empty title="기록 없음">접촉 보고·요청·비상과 ATHENA 사건 기록이 여기에 쌓입니다</Empty>}
        </div>
        <div className="sit-wx mono">
          <span className="wx-tag">WX</span>
          {env?.live
            ? <>파고 <b className={(env.hs ?? 0) >= 2 ? 'warn' : ''}>{env.hs?.toFixed(1)}m</b> · 풍 {env.wind_cardinal} {Math.round(env.wind_kts ?? 0)}kn{(env.visibility_km ?? -1) >= 0 ? ` · 시정 ${(env.visibility_km! / 1.852).toFixed(0)}NM` : ''}</>
            : <span className="muted">기상 수신 불가</span>}
        </div>
      </section>

      {sheet?.type === 'bda' && <BdaSheet targets={bdaTargets} initialId={sheet.targetId} onClose={() => setSheet(null)} />}
      {sheet?.type === 'ready' && <ReadySheet onClose={() => setSheet(null)} />}
    </Page>
  );
}
