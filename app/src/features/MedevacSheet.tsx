import { useEffect, useRef } from 'react';
import { useTac } from '../core/tactical';
import { mgrs } from '../geo';
import { Field, Sheet } from '../ui/Sheet';
import {
  EQUIPMENT, MARKING, NATIONALITY_OPTIONS, PRIORITY_KO, SECURITY, URGENCY,
  formatMedevacText, hlzMarkerData, medevacIssues, medevacPriority, medevacRequestData,
  patientTypeTotal, totalPatients, type CodeOption, type MedevacEquip, type MedevacMarking, type MedevacSecurity,
  type MedevacState, type MedevacUrgency,
} from './medevac';
import { fmtHlzSlope, fmtHlzSpread, HLZ_GRADE_COLOR, type HlzAssessment } from '../map/hlz';

export interface MedevacSheetProps {
  state: MedevacState;
  onChange(next: MedevacState): void;
  onClose(): void;
  /** 지도에서 픽업 지점을 찍게 한다 (App 이 시트를 닫고 pick 모드로 전환) */
  onRequestPick(): void;
  onFocus(pt: { lat: number; lon: number }): void;
  self: { lat: number; lon: number } | null;
  /** 픽업 지점의 HLZ 경사도 판정 (DEM) */
  hlz: HlzAssessment | null;
  hlzLoading: boolean;
  /** HLZ 탭을 열어 상세히 본다 */
  onOpenHlz(pt: { lat: number; lon: number }): void;
  /** 임무 화면에서 열었으면 그 임무에 연결한다 (요청·보고 타임라인·임무 허브에 함께 모인다) */
  mission?: { id: string; title: string; targetId?: string; targetName?: string } | null;
}

const clampCount = (v: number) => Math.max(0, Math.min(999, Math.round(Number(v) || 0)));
const num = (v: string) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** 코드 선택 버튼 묶음 (A 없음 / B 호이스트 …) */
function CodePicker<T extends string>({ options, value, onChange, tone }: {
  options: CodeOption<T>[]; value: T; onChange(v: T): void; tone?: 'danger';
}) {
  return (
    <div className="med-opts">
      {options.map(o => (
        <button key={o.code} type="button" className={`${value === o.code ? 'on' : ''} ${tone || ''}`} onClick={() => onChange(o.code)}>
          <b className="mono">{o.code}</b><span>{o.ko}</span>
        </button>
      ))}
    </div>
  );
}

/** 숫자 입력 −/+ (장갑 끼고도 누르기 쉽게) */
function CountStepper({ value, onChange, min = 0, max = 999, ariaLabel }: {
  value: number; onChange(v: number): void; min?: number; max?: number; ariaLabel: string;
}) {
  const step = (d: number) => onChange(clampCount(Math.max(min, Math.min(max, (Number(value) || 0) + d))));
  return (
    <div className="med-step">
      <button type="button" onClick={() => step(-1)} disabled={(value || 0) <= min} aria-label={`${ariaLabel} 줄이기`}>−</button>
      <input className="fld-input mono" type="number" inputMode="numeric" min={min} max={max} value={value}
        aria-label={ariaLabel} onChange={e => onChange(clampCount(Math.max(min, Math.min(max, num(e.target.value)))))} />
      <button type="button" onClick={() => step(1)} disabled={(value || 0) >= max} aria-label={`${ariaLabel} 늘리기`}>+</button>
    </div>
  );
}

/**
 * 9-Line MEDEVAC 의무후송 전문 시트.
 * 표준 1~9줄을 채우고 1탭으로 팀에 request(긴급/우선/통상) + HLZ 착륙지 marker 를 함께 올린다.
 */
export default function MedevacSheet({ state, onChange, onClose, onRequestPick, onFocus, self, hlz, hlzLoading, onOpenHlz, mission }: MedevacSheetProps) {
  const tac = useTac();
  const p = state.pickup;
  const patch = (x: Partial<MedevacState>) => onChange({ ...state, ...x });
  const toneRef = useRef<HTMLTextAreaElement | null>(null);
  const netLine = `${tac.ptt.netName || '전체망'} · ${tac.session.user.callsign || tac.session.user.display_name}`;

  // L2: 현재 선택 교신망으로 자동 채움 (사용자가 직접 고친 값은 덮지 않는다)
  useEffect(() => {
    if (!state.radio.trim()) patch({ radio: netLine });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const total = totalPatients(state);
  const types = patientTypeTotal(state);
  const issues = medevacIssues(state);
  const priority = medevacPriority(state);
  const m = p ? mgrs(p.lat, p.lon, 5) : '';
  const fullText = formatMedevacText(state, { mgrs: m });
  const hlzColor = hlz ? HLZ_GRADE_COLOR[hlz.grade] : '#94a3b8';

  const setUrgency = (code: MedevacUrgency, n: number) => patch({ urgency: { ...state.urgency, [code]: clampCount(n) } });

  const addRemark = (chip: string) => {
    const cur = state.remarks.trim();
    if (cur.includes(chip)) return;
    patch({ remarks: cur ? `${cur} · ${chip}` : chip });
  };

  const copyText = () => {
    navigator.clipboard?.writeText(fullText).then(() => tac.toast('9-Line 전문을 복사했습니다', 'ok'), () => tac.toast('복사할 수 없습니다', 'warn'));
  };

  const submit = () => {
    if (!p) { tac.toast('L1 픽업 지점을 먼저 지정하세요', 'warn'); return; }
    const data = medevacRequestData(state, { mgrs: m, ...(mission ? { mission: { id: mission.id, title: mission.title } } : {}) });
    if (!data) return;
    if (mission?.targetId) { data.target_id = mission.targetId; data.target_name = mission.targetName; }
    tac.put('request', data, { scope: 'all', label: data.label });
    const marker = hlzMarkerData(p, { mgrs: m, assessment: hlz });
    tac.put('marker', marker, { scope: 'all', label: marker.label });
    const shared = tac.link.online
      ? `9-Line MEDEVAC 전송 · ${PRIORITY_KO[priority]} · ${m} · HLZ 마커 생성`
      : `통신 두절 · 보낼 함에 저장 (9-Line MEDEVAC · HLZ 마커)`;
    tac.toast(shared, tac.link.online ? 'ok' : 'warn', 5000);
    onClose();
  };

  return (
    <Sheet wide eyebrow="9-LINE MEDEVAC · 의무후송" title="9-Line 의무후송" tone="danger" onClose={onClose}>
      {/* L1 픽업 지점 */}
      <div className="fs-pick-row">
        <div className="fs-pick-info">
          <small>L1 픽업 지점 (PICKUP)</small>
          <b className="mono">{p ? `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` : '미지정'}</b>
          {p && <em className="mono">MGRS {m}</em>}
        </div>
        <div className="fs-chips">
          {self && <button type="button" className="btn" onClick={() => patch({ pickup: self })}>내 위치</button>}
          <button type="button" className="btn" onClick={onRequestPick}>지도에서 지정</button>
          {p && <button type="button" className="btn" onClick={() => onFocus(p)}>지도로</button>}
        </div>
      </div>

      {/* HLZ 경사도 연계 */}
      <div className="med-hlz" style={{ ['--hlz' as string]: hlzColor }}>
        <div className="med-hlz-head">
          <span className="med-hlz-tag">HLZ 경사도</span>
          {!p ? <span className="fs-note">픽업 지점을 지정하면 반경 50m 경사를 자동 판정합니다.</span>
            : hlzLoading ? <span className="fs-note">DEM 고도 13점 샘플링 중…</span>
            : hlz ? (
              <>
                <b className="med-hlz-grade">{hlz.gradeKo}</b>
                <span className="mono">{fmtHlzSlope(hlz.slopeDeg)} · 편차 {fmtHlzSpread(hlz.spreadM)}</span>
              </>
            ) : <span className="fs-note">판정 대기 중…</span>}
          {p && hlz && (
            <button type="button" className="btn" onClick={() => onOpenHlz(p)}>HLZ 상세</button>
          )}
        </div>
        {p && hlz && (
          <div className="med-hlz-body">
            <span>평면 경사 <b className="mono">{fmtHlzSlope(hlz.planeSlopeDeg)}</b></span>
            <span>권장 진입 <b className="mono">{hlz.approachDeg == null ? '제약 없음' : `${String(Math.round(hlz.approachDeg) % 360).padStart(3, '0')}°`}</b></span>
            <span className="muted">{hlz.approachNote}</span>
            {hlz.message && <span className="fs-warn-txt">{hlz.message}</span>}
          </div>
        )}
      </div>

      {/* L2 무선 */}
      <Field label="L2 무선 주파수 / 호출부호 (RADIO)">
        <div className="med-inline">
          <input className="fld-input" value={state.radio} maxLength={80} placeholder="예: 전체망 · 123.45MHz · 독수리"
            onChange={e => patch({ radio: e.target.value })} />
          <button type="button" className="btn" onClick={() => patch({ radio: netLine })} title={`현재 교신망: ${tac.ptt.netName}`}>교신망 채움</button>
        </div>
      </Field>

      {/* L3 환자 수 / 긴급도 */}
      <Field label={`L3 환자 수 · 긴급도 (총 ${total}명)`} hint="A 긴급수술 · B 긴급 · C 우선 · D 일반 · E 편의">
        <div className="med-urg-grid">
          {URGENCY.map(u => (
            <div key={u.code} className={`med-urg ${state.urgency[u.code] > 0 ? 'on' : ''} ${u.code === 'A' || u.code === 'B' ? 'hot' : ''}`}>
              <div className="med-urg-lbl"><b className="mono">{u.code}</b><span>{u.ko}</span></div>
              <CountStepper value={state.urgency[u.code]} onChange={n => setUrgency(u.code, n)} ariaLabel={`L3 ${u.ko} 환자 수`} />
            </div>
          ))}
        </div>
      </Field>

      {/* L4 특수장비 */}
      <Field label="L4 필요 특수장비 (EQUIPMENT)">
        <CodePicker<MedevacEquip> options={EQUIPMENT} value={state.equipment} onChange={equipment => patch({ equipment })} />
      </Field>

      {/* L5 환자 유형 */}
      <Field label={`L5 환자 유형 (총 ${types}명)`} hint="L 들것 · A 도보 — L3 환자 수와 맞춰야 합니다">
        <div className="fld-row">
          <div className="med-type">
            <span><b className="mono">L</b> 들것</span>
            <CountStepper value={state.litter} onChange={n => patch({ litter: n })} ariaLabel="L5 들것 환자 수" />
          </div>
          <div className="med-type">
            <span><b className="mono">A</b> 도보</span>
            <CountStepper value={state.ambulatory} onChange={n => patch({ ambulatory: n })} ariaLabel="L5 도보 환자 수" />
          </div>
        </div>
        {total > 0 && types !== total && (
          <div className="fs-warn caution">⚠ L3 환자 수({total}명)와 L5 들것+도보({types}명)가 다릅니다.</div>
        )}
      </Field>

      {/* L6 보안 */}
      <Field label="L6 픽업지 보안 (SECURITY)">
        <CodePicker<MedevacSecurity> options={SECURITY} value={state.security} onChange={security => patch({ security })}
          tone={state.security === 'E' || state.security === 'X' ? 'danger' : undefined} />
      </Field>

      {/* L7 착륙지 표시 */}
      <Field label="L7 착륙지 표시 (MARKING)">
        <CodePicker<MedevacMarking> options={MARKING} value={state.marking} onChange={marking => patch({ marking })} />
      </Field>

      {/* L8 국적/신분 */}
      <Field label="L8 환자 국적 / 신분 (NATIONALITY)">
        <input className="fld-input" value={state.nationality} maxLength={60} list="med-nationality"
          onChange={e => patch({ nationality: e.target.value })} />
        <datalist id="med-nationality">{NATIONALITY_OPTIONS.map(o => <option key={o} value={o} />)}</datalist>
        <div className="fs-chips">
          {NATIONALITY_OPTIONS.map(o => (
            <button key={o} type="button" className={`chip ${state.nationality === o ? 'ok' : ''}`} onClick={() => patch({ nationality: o })}>{o}</button>
          ))}
        </div>
      </Field>

      {/* L9 NBC / 지형 */}
      <Field label="L9 NBC / 지형 특이사항 (REMARKS)" hint="NBC 오염·장애물·접근로·바람 등">
        <textarea ref={toneRef} className="fld-input" rows={2} value={state.remarks} maxLength={300}
          placeholder="예: NBC 없음, 고압선 북측, 해안 모래사장"
          onChange={e => patch({ remarks: e.target.value })} />
        <div className="fs-chips">
          {['NBC 없음', '고압선', '장애물', '해안·모래', '건물 밀집', '풍속 강함'].map(c => (
            <button key={c} type="button" className="chip" onClick={() => addRemark(c)}>+ {c}</button>
          ))}
        </div>
      </Field>

      {issues.length > 0 && (
        <div className="fs-warn-box caution" role="status">
          {issues.map((x, i) => <div key={i} className="fs-warn caution">⚠ {x}</div>)}
        </div>
      )}

      <div className="med-preview-wrap">
        <div className="med-preview-head">
          <span className="eyebrow">전문 미리보기 · {PRIORITY_KO[priority]} ({priority.toUpperCase()})</span>
          <button type="button" className="btn" onClick={copyText}>복사</button>
        </div>
        <pre className="med-preview mono">{fullText}</pre>
      </div>

      <div className="fs-btn-row">
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-danger" onClick={submit} disabled={!p}
          title="팀에 9-Line 요청(request)과 HLZ 착륙지 마커(marker)를 함께 전송">
          1탭 전송 · 9-Line + HLZ 마커
        </button>
      </div>
      <p className="fs-note">전송하면 공유 객체 <b>요청(request · medevac)</b>과 <b>HLZ 착륙지 마커(marker · lz)</b>가 함께 팀에 올라갑니다. 게이트웨이는 바뀌지 않습니다.</p>
    </Sheet>
  );
}
