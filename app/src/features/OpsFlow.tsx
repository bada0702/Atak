import { OPS_STAGE, OPS_STEPS, TARGET_QUICK_OPS, kmText, type OpsBoardStats, type OpsItem, type OpsStepKey } from './opsFlow';
import { hhmm } from './sheets';
import type { ReactNode } from 'react';

export interface FlowCounts {
  contacts?: number;
  missions?: number;
  ops?: number;
  done?: number;
}

/**
 * 4단계 작전 흐름 막대 — ① 상황 → ② 임무 → ③ 요청·실행 → ④ 보고완료.
 * 모든 화면(지도 SITREP · 임무 허브 · 현황)이 같은 막대를 써서 작전이 한 줄로 이어지는 느낌을 준다.
 * 단계를 누르면 그 화면(또는 임무의 요청·보고 탭)으로 바로 넘어간다.
 */
export function OpsFlowBar({ active, counts = {}, onGo, compact = false }: {
  active?: OpsStepKey;
  counts?: FlowCounts;
  onGo?(key: OpsStepKey): void;
  compact?: boolean;
}) {
  const countOf = (k: OpsStepKey): ReactNode => {
    if (k === 'sitrep') return counts.contacts != null ? counts.contacts : null;
    if (k === 'mission') return counts.missions != null ? counts.missions : null;
    if (k === 'execute') return counts.ops != null ? counts.ops : null;
    return counts.done != null ? counts.done : null;
  };
  return (
    <nav className={`ops-flow-bar ${compact ? 'compact' : ''}`} aria-label="4단계 작전 흐름">
      {OPS_STEPS.map((s, i) => {
        const n = countOf(s.key);
        const on = active === s.key;
        return (
          <button key={s.key} type="button" className={`ops-flow-step ${on ? 'on' : ''}`} aria-current={on ? 'step' : undefined}
            disabled={!onGo} onClick={() => onGo?.(s.key)} title={`${s.no}단계 ${s.long}`}>
            <b className="ops-no">{s.no}</b>
            <span className="ops-ko">{compact ? s.short : s.ko}</span>
            {n != null ? <em className="ops-count mono">{n}</em> : null}
            {i < OPS_STEPS.length - 1 && <i className="ops-arrow" aria-hidden="true">›</i>}
          </button>
        );
      })}
    </nav>
  );
}

/** 요청 · CFF · 9-Line 공통 단계 배지 (대기 → 진행중 → 완료) */
export function OpsBadge({ stage }: { stage: keyof typeof OPS_STAGE }) {
  const st = OPS_STAGE[stage];
  return <span className={`ops-badge ${st.tone}`}>{st.ko}</span>;
}

/**
 * 요청·보고 통합 타임라인 — 일반 요청 · CFF 화력요청 · 9-Line 의무후송이 같은 행 모양과 단계 배지로 보인다.
 * 관련 임무·표적과 좌표로 1탭 이동(지도/임무), CFF 는 여기서 바로 다음 단계(진행중/완료)로 넘길 수 있다.
 */
export function OpsTimeline({ items, empty, onOpen, onMap, onTask, onAdvance, compact = false }: {
  items: OpsItem[];
  empty?: ReactNode;
  onOpen?(id: string): void;
  onMap?(item: OpsItem): void;
  onTask?(id: string): void;
  onAdvance?(item: OpsItem): void;
  compact?: boolean;
}) {
  if (!items.length) {
    return <p className="ops-empty muted td-empty">{empty || '요청·화력·후송 기록이 없습니다.'}</p>;
  }
  return (
    <ul className={`ops-timeline ${compact ? 'compact' : ''}`}>
      {items.map(it => (
        <li key={it.id} className={`ops-item ${it.tone} ${it.pending ? 'pending' : ''}`}>
          <div className="ops-item-main">
            <button type="button" className="ops-item-head" onClick={() => onOpen?.(it.id)}
              title="상세 보기 (접수·승인·완료 처리)">
              <span className={`ops-src ${it.source}`}>{it.source === 'cff' ? 'CFF' : it.source === 'medevac' ? '9L' : 'REQ'}</span>
              <b>{it.sourceKo}</b>
              {it.priority === 'urgent' && <span className="ops-urgent">긴급</span>}
              <span className="mono muted ops-time">{hhmm(it.at)}</span>
            </button>
            <span className="ops-item-sub">
              {it.title !== it.sourceKo && <span>{it.title}</span>}
              <span className="muted">{it.author}</span>
              {it.pending && <span className="muted"> · 전송 대기</span>}
            </span>
            {(it.missionTitle || it.targetName) && (
              <span className="ops-links">
                {it.missionTitle && it.missionId && (
                  <button type="button" className="ops-link" onClick={() => onTask?.(it.missionId!)}
                    title="이 임무 상세 열기">② 임무 · {it.missionTitle}</button>
                )}
                {it.targetName && <span className="ops-target muted">표적 · {it.targetName}</span>}
              </span>
            )}
          </div>
          <div className="ops-item-side">
            <OpsBadge stage={it.stage} />
            <div className="ops-item-btns">
              {it.lat != null && it.lon != null && onMap && (
                <button type="button" className="ops-mini" onClick={() => onMap(it)} title="지도에서 이 위치 보기">지도</button>
              )}
              {it.missionId && onTask && (
                <button type="button" className="ops-mini" onClick={() => onTask(it.missionId!)} title="관련 임무 상세 열기">임무</button>
              )}
              {it.canAdvance && onAdvance && it.stage !== 'done' && it.stage !== 'cancelled' && (
                <button type="button" className="ops-mini primary" onClick={() => onAdvance(it)}
                  title="다음 단계로">{it.stage === 'wait' ? '진행' : '완료'}</button>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * ④ 현황 화면 맨 위 4단계 작전 현황 보드:
 * 활성 접촉 → 진행 임무 → 미처리 요청/후송 → 가용 인원·장비. 카드를 누르면 해당 화면/지도 위치로 간다.
 */
export function OpsBoard({ stats, onGo, onShowTarget, onOpenTeam }: {
  stats: OpsBoardStats;
  onGo(key: OpsStepKey): void;
  onShowTarget?(id: string): void;
  onOpenTeam?(): void;
}) {
  const contacts = stats.activeContacts;
  const missionDone = stats.missions === 0;
  return (
    <section className="ops-board" aria-label="4단계 작전 현황 보드">
      <button type="button" className={`ops-card ${contacts ? 'hot' : ''}`} onClick={() => (stats.nearest && onShowTarget ? onShowTarget(stats.nearest.id) : onGo('sitrep'))}
        title={stats.nearest ? '최근접 접촉 표적 위치로 이동' : '상황도(SITREP)'}>
        <span className="ops-card-top"><b className="ops-no">1</b><span>활성 접촉</span><i className="ops-card-go">상황도 ›</i></span>
        <b className="ops-card-val mono">{contacts}</b>
        <span className="ops-card-sub">
          적·위험 {stats.enemies} · 미식별 {stats.unknowns}{stats.nearest ? ` · 최근접 ${stats.nearest.label} ${kmText(stats.nearest.km)}` : ''}
        </span>
      </button>
      <button type="button" className={`ops-card ${stats.missions ? 'live' : ''} ${missionDone ? 'calm' : ''}`} onClick={() => onGo('mission')} title="임무 허브 열기">
        <span className="ops-card-top"><b className="ops-no">2</b><span>진행 임무</span><i className="ops-card-go">임무 ›</i></span>
        <b className="ops-card-val mono">{stats.missions}</b>
        <span className="ops-card-sub">수행 중 {stats.executing} · 요청·보고 포함 4단계 추적</span>
      </button>
      <button type="button" className={`ops-card ${stats.pendingOps ? 'warn' : 'calm'}`} onClick={() => onGo('execute')} title="요청·보고 타임라인 열기">
        <span className="ops-card-top"><b className="ops-no">3</b><span>미처리 요청·후송</span><i className="ops-card-go">요청·보고 ›</i></span>
        <b className="ops-card-val mono">{stats.pendingOps}</b>
        <span className="ops-card-sub">9L 후송 {stats.pendingMedevac} · CFF {stats.pendingCff} · 완료 {stats.doneOps}</span>
      </button>
      <button type="button" className="ops-card" onClick={() => (onOpenTeam ? onOpenTeam() : onGo('report'))} title="팀 현황 보기">
        <span className="ops-card-top"><b className="ops-no">4</b><span>가용 인원·장비</span><i className="ops-card-go">현황 ›</i></span>
        <b className="ops-card-val mono">{stats.liveTeam}<small>/{stats.totalTeam}</small></b>
        <span className="ops-card-sub">
          위치 정상 {stats.liveTeam}/{stats.totalTeam} · 전투력 정상 {stats.readyOk}/{stats.readyUnits}제대{stats.total ? ` · 인원 ${stats.present}/${stats.total}` : ''}
        </span>
      </button>
    </section>
  );
}

/** ① SITREP 접촉 표적 카드·상세에서 바로 다음 단계로 넘어가는 빠른 액션 줄 */
export function QuickOpsRow({ onTask, onFire, onMedevac, onTrack, following, disabledTrack }: {
  onTask?(): void;
  onFire?(): void;
  onMedevac?(): void;
  onTrack?(): void;
  following?: boolean;
  disabledTrack?: boolean;
}) {
  const act: Record<string, (() => void) | undefined> = { task: onTask, fire: onFire, medevac: onMedevac, track: onTrack };
  return (
    <div className="quick-ops" role="group" aria-label="다음 단계 빠른 액션">
      {TARGET_QUICK_OPS.map(q => (
        <button key={q.key} type="button" className={`quick-op ${q.key} ${q.key === 'track' && following ? 'on' : ''}`}
          disabled={!act[q.key] || (q.key === 'track' && disabledTrack)} title={q.title} onClick={act[q.key]}>
          <b>{q.no}</b>
          <span>{q.key === 'track' && following ? '추적 중' : q.label}</span>
        </button>
      ))}
    </div>
  );
}
