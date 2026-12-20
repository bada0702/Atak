import { useTac } from '../core/tactical';
import { circlePolygon } from '../map/measure';
import { mgrs } from '../geo';
import { Field, Seg, Sheet } from '../ui/Sheet';
import {
  FS_COLORS, WEAPONS, coordText, fmtDist, fmtTof, padBearing, padMil, weaponById, zonesFromObjects,
  type FireMode, type FirePickField, type FirePicture, type FireState, type FireTab, type TargetPoint, type ZoneType,
} from './fireSupport';
import { LOS_SEGMENTS, profileNormalized, type LosProfile } from '../map/los';

export interface FireSupportSheetProps {
  state: FireState;
  onChange(next: FireState): void;
  onClose(): void;
  /** 지도에서 지점을 찍게 한다 (App 이 시트를 닫고 pick 모드로 전환) */
  onRequestPick(field: FirePickField): void;
  onFocus(pt: { lat: number; lon: number }): void;
  picture: FirePicture;
  los: LosProfile | null;
  losLoading: boolean;
  self: { lat: number; lon: number } | null;
  /** 임무 화면에서 열었으면 화력요청(CFF)을 그 임무에 연결한다 (② 임무 타임라인 허브) */
  mission?: { id: string; title: string; targetId?: string; targetName?: string } | null;
}

const num = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const signed = (v: number, unit = 'm') => `${v > 0 ? '+' : ''}${Math.round(v)}${unit}`;
const objCountText = (n: number) => `${n}개`;

/** 지점 지정 줄: 현재 좌표·MGRS 와 지도 지정 버튼 */
function PointBox({ label, p, extra, onPick, onSelf, onFocus }: {
  label: string;
  p: { lat: number; lon: number } | null;
  extra?: string;
  onPick(): void;
  onSelf?: () => void;
  onFocus?: () => void;
}) {
  return (
    <div className="fs-pick-row">
      <div className="fs-pick-info">
        <small>{label}</small>
        <b className="mono">{p ? coordText(p) : '미지정'}</b>
        {p && <em className="mono">MGRS {mgrs(p.lat, p.lon, 5)}</em>}
        {extra && <span className="fs-note">{extra}</span>}
      </div>
      <div className="fs-chips">
        {onSelf && <button type="button" className="btn" onClick={onSelf}>내 위치</button>}
        <button type="button" className="btn" onClick={onPick}>지도에서 지정</button>
        {p && onFocus && <button type="button" className="btn" onClick={onFocus}>지도로</button>}
      </div>
    </div>
  );
}

/** 지형 고도 단면도: 가시 구간 초록 · 차폐 구간 빨강, 관측자→표적 시선 노란 점선 */
function LosChart({ profile, observerHeightM, targetHeightM }: { profile: LosProfile; observerHeightM: number; targetHeightM: number }) {
  const W = 360, H = 150, padL = 34, padR = 8, padT = 14, padB = 22;
  const iw = W - padL - padR, ih = H - padT - padB;
  const norm = profileNormalized(profile);
  const n = norm.length;
  const last = Math.max(0, n - 1);
  const chartMin = Math.min(profile.minElevM, profile.observerElevM, profile.targetElevM);
  const chartMax = Math.max(profile.maxElevM, profile.observerElevM + observerHeightM, profile.targetElevM + targetHeightM, chartMin + 1);
  const span = chartMax - chartMin;
  const x = (i: number) => padL + norm[Math.max(0, Math.min(last, i))].x * iw;
  const y = (m: number) => padT + ih - ((m - chartMin) / span) * ih;
  const terrainPath = `M${x(0).toFixed(1)} ${(padT + ih).toFixed(1)} ${profile.samples.map((s, i) => `L${x(i).toFixed(1)} ${y(s.elevM).toFixed(1)}`).join(' ')} L${x(last).toFixed(1)} ${(padT + ih).toFixed(1)} Z`;
  const eyeY = y(profile.observerElevM + observerHeightM);
  const topY = y(profile.targetElevM + targetHeightM);
  const visibleSegs = profile.segments.filter(s => s.visible).length;
  return (
    <>
      <svg className="fs-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`지형 고도 단면도 — 가시 ${visibleSegs}/${profile.segments.length} 구간, 표적 ${profile.visible ? '가시' : '차폐'}`}>
        <rect x={padL} y={padT} width={iw} height={ih} fill="rgba(8,13,20,0.38)" stroke="rgba(255,255,255,0.12)" />
        {[0, 0.5, 1].map(f => (
          <line key={f} x1={padL} x2={padL + iw} y1={padT + ih * f} y2={padT + ih * f} stroke="rgba(255,255,255,0.08)" strokeDasharray="2 3" />
        ))}
        <path d={terrainPath} fill="rgba(148,163,184,0.22)" />
        {profile.segments.map((seg, i) => (
          <line key={i} x1={x(i)} y1={y(profile.samples[i].elevM)} x2={x(i + 1)} y2={y(profile.samples[i + 1].elevM)}
            stroke={seg.visible ? FS_COLORS.visible : FS_COLORS.occluded} strokeWidth={2.2} strokeLinecap="round" />
        ))}
        <line x1={x(0)} y1={eyeY} x2={x(last)} y2={topY} stroke={FS_COLORS.guide} strokeWidth={1.6} strokeDasharray="4 3" />
        <circle cx={x(0)} cy={eyeY} r={3.2} fill={FS_COLORS.origin} stroke="#04070b" strokeWidth={1} />
        <circle cx={x(last)} cy={topY} r={3.2} fill={profile.visible ? FS_COLORS.visible : FS_COLORS.occluded} stroke="#04070b" strokeWidth={1} />
        {profile.ridge && (
          <g>
            <circle cx={x(profile.ridge.index)} cy={y(profile.ridge.elevM)} r={3.4} fill={FS_COLORS.occluded} stroke="#fff" strokeWidth={1} />
            <text x={x(profile.ridge.index)} y={Math.max(padT + 8, y(profile.ridge.elevM) - 6)} textAnchor="middle" fontSize="9" fill="#ff9a9a">
              능선 {Math.round(profile.ridge.elevM)}m
            </text>
          </g>
        )}
        <text x={3} y={padT + 8} fontSize="9" fill="#94a3b8" className="mono">{Math.round(chartMax)}m</text>
        <text x={3} y={padT + ih} fontSize="9" fill="#94a3b8" className="mono">{Math.round(chartMin)}m</text>
        <text x={padL} y={H - 6} fontSize="9" fill="#94a3b8" className="mono">0</text>
        <text x={padL + iw} y={H - 6} fontSize="9" textAnchor="end" fill="#94a3b8" className="mono">{(profile.totalM / 1000).toFixed(2)}km</text>
        <text x={padL + 3} y={padT - 3} fontSize="9" fill={FS_COLORS.origin}>관측자</text>
        <text x={padL + iw - 3} y={padT - 3} fontSize="9" textAnchor="end" fill={profile.visible ? FS_COLORS.visible : FS_COLORS.occluded}>
          {profile.visible ? '표적 · 가시' : '표적 · 차폐'}
        </text>
      </svg>
      <div className="fs-legend">
        <span><i className="fs-line-ok" />가시 구간 {visibleSegs}/{profile.segments.length}</span>
        <span><i className="fs-line-bad" />능선 차폐 {profile.segments.length - visibleSegs}</span>
        <span><i className="fs-line-los" />관측선</span>
      </div>
    </>
  );
}

/**
 * 육상 전투 화력지원 도구 시트.
 * - CFF(탄착 계산) · 수정사격(Shift) · 미사일 유도(IP/Waypoint/Lead) · LOS(가시선) · NFA/RFA 통제구역
 * 계산은 App 의 computeFirePicture 가 하고, 이 시트는 표시·입력·팀 공유를 맡는다.
 */
export default function FireSupportSheet({ state, onChange, onClose, onRequestPick, onFocus, picture, los, losLoading, self, mission }: FireSupportSheetProps) {
  const tac = useTac();
  const patch = (p: Partial<FireState>) => onChange({ ...state, ...p });
  const danger = picture.warnings.some(w => w.level === 'danger');
  const toastShared = (msg: string) => tac.toast(tac.link.online ? msg : `통신 두절 · 보낼 함에 저장 (${msg})`, tac.link.online ? 'ok' : 'warn');

  // ── 팀 공유 (기존 공유 객체 스키마와 호환: marker=Point, line=LineString, area=Polygon) ──

  const shareCff = () => {
    const sol = picture.solution;
    const t = state.target;
    if (!sol || !t) return;
    const m = mgrs(t.lat, t.lon, 5);
    const targetId = t.targetId || mission?.targetId;
    const targetName = t.label || mission?.targetName;
    tac.put('marker', {
      geom: { type: 'Point', coordinates: [t.lon, t.lat] as [number, number] },
      icon: 'obj', color: FS_COLORS.target,
      label: `화력요청 CFF · ${sol.weapon.short} · ${padBearing(sol.bearingDeg)}°`.slice(0, 40),
      note: `CFF ${sol.weapon.ko} · BRG ${padBearing(sol.bearingDeg)}° / ${padMil(sol.mil)}mil · RNG ${Math.round(sol.rangeM)}m · Δh ${sol.deltaH == null ? '-' : signed(sol.deltaH)} · 고각 ${sol.angleDeg == null ? '-' : `${sol.angleDeg.toFixed(1)}°`} · TOF ${sol.tofS == null ? '-' : `${sol.tofS.toFixed(1)}s`} · DC ${Math.round(sol.dangerCloseM)}m`,
      ...(targetId ? { target_id: targetId } : {}),
      ...(targetName ? { target_name: targetName } : {}),
      ...(mission ? { mission_id: mission.id, mission_title: mission.title } : {}),
      fs: {
        kind: 'cff', opsStage: 'wait', weapon: sol.weapon.id, bearingDeg: Math.round(sol.bearingDeg * 10) / 10, mil: sol.mil,
        rangeM: Math.round(sol.rangeM), deltaH: sol.deltaH, angleDeg: sol.angleDeg, tofS: sol.tofS,
        dangerCloseM: sol.dangerCloseM, fireMode: sol.fireMode, origin: state.origin,
        target: { lat: t.lat, lon: t.lon }, mgrs: m,
      },
    }, { scope: 'all', label: `화력요청 · ${sol.weapon.short}` });
    toastShared(`화력요청(CFF) 공유 · ${padBearing(sol.bearingDeg)}° / ${padMil(sol.mil)}mil`);
  };

  const shareShift = () => {
    const sh = picture.shift;
    const known = state.target;
    if (!sh || !known) return;
    const m = mgrs(sh.impact.lat, sh.impact.lon, 5);
    tac.put('marker', {
      geom: { type: 'Point', coordinates: [sh.impact.lon, sh.impact.lat] as [number, number] },
      icon: 'obj', color: FS_COLORS.danger,
      label: `수정 탄착 · ${padBearing(sh.bearingFromOriginDeg ?? 0)}° · ${m.slice(-9)}`.slice(0, 40),
      note: `수정사격 · 기준 ${coordText(known)} · 좌우 ${signed(state.shift.rightM)} / 원근 ${signed(state.shift.addM)} / 상하 ${signed(state.shift.upM)} → 새 탄착 ${coordText(sh.impact)} (${m})${sh.bearingFromOriginDeg != null ? ` · BRG ${padBearing(sh.bearingFromOriginDeg)}° / ${padMil(sh.milFromOrigin ?? 0)}mil · ${fmtDist(sh.rangeFromOriginM ?? 0)}` : ''}`,
      fs: {
        kind: 'shift', known: { lat: known.lat, lon: known.lon }, shift: state.shift, impact: sh.impact, mgrs: m,
        baseAzimuthDeg: sh.baseAzimuthDeg, bearingFromOriginDeg: sh.bearingFromOriginDeg, milFromOrigin: sh.milFromOrigin,
        rangeFromOriginM: sh.rangeFromOriginM, rangeChangeM: sh.rangeChangeM,
        ...(picture.shiftSolution ? { weapon: picture.shiftSolution.weapon.id, angleDeg: picture.shiftSolution.angleDeg, tofS: picture.shiftSolution.tofS } : {}),
      },
    }, { scope: 'all', label: '수정 탄착 · 팀 공유' });
    toastShared(`수정 탄착 공유 · ${m}`);
  };

  const shareGuide = () => {
    const g = picture.guidance;
    const launch = state.guide.launch || state.origin;
    const tgt = state.guide.target || state.target;
    if (!g || !launch || !tgt) return;
    const m = mgrs(g.lead.lat, g.lead.lon, 5);
    tac.put('line', {
      geom: { type: 'LineString', coordinates: g.path.map(p => [p.lon, p.lat] as [number, number]) },
      icon: 'fire', color: FS_COLORS.guide,
      label: `유도경로 ${g.targetMoving ? '→ 리드' : '→ 표적'} · FAH ${padBearing(g.fahDeg)}°`.slice(0, 40),
      note: `유도 경로 ${g.legs.length}구간 · ${fmtDist(g.totalM)} · T+${fmtTof(g.totalTofS)} · FAH ${padBearing(g.fahDeg)}° / ${padMil(g.fahMil)}mil · ${g.targetMoving ? `리드 포인트 ${coordText(g.lead)} (${m}) · 표적 이동 ${Math.round(g.leadMovedM)}m` : `표적 ${coordText(g.lead)} (${m})`}`,
      fs: {
        kind: 'guidance', launch, waypoints: state.guide.waypoints, path: g.path.map(p => [p.lon, p.lat] as [number, number]),
        lead: g.lead, target: { lat: tgt.lat, lon: tgt.lon }, fahDeg: g.fahDeg, fahMil: g.fahMil,
        totalM: g.totalM, totalTofS: g.totalTofS, targetMoving: g.targetMoving, leadMovedM: g.leadMovedM,
        missileSpeedMps: state.guide.missileSpeedMps, mgrs: m,
      },
    }, { scope: 'all', label: '유도 경로 · FAH' });
    toastShared(`유도 경로 공유 · FAH ${padBearing(g.fahDeg)}° / ${padMil(g.fahMil)}mil`);
  };

  const registerZone = () => {
    const c = state.zone.center;
    const r = Math.round(state.zone.radiusM);
    if (!c) { tac.toast('구역 중심을 지정하세요', 'warn'); return; }
    if (!(r >= 10)) { tac.toast('반경을 10m 이상 입력하세요', 'warn'); return; }
    const type: ZoneType = state.zone.type;
    const m = mgrs(c.lat, c.lon, 5);
    const label = (state.zone.label.trim() || `${type.toUpperCase()} ${mgrs(c.lat, c.lon, 4)}`).slice(0, 40);
    tac.put('area', {
      geom: { type: 'Polygon', coordinates: [circlePolygon([c.lon, c.lat], r, 72)] },
      circle: { c: [c.lon, c.lat], r },
      icon: type, fsZone: type, color: type === 'nfa' ? FS_COLORS.nfa : FS_COLORS.rfa, label,
      note: `${type === 'nfa' ? '사격금지구역(NFA)' : '화력제한구역(RFA)'} · 반경 ${r}m · MGRS ${m}`,
    }, { scope: 'all', label: `${type === 'nfa' ? 'NFA 사격금지' : 'RFA 화력제한'} · ${label}` });
    // 등록한 구역은 공유 객체(area)로 지도에 그려지므로 미리보기 점은 비운다
    onChange({ ...state, zone: { ...state.zone, label: '', center: null } });
    toastShared(`${type.toUpperCase()} 구역 등록 · ${label}`);
  };

  // ── 유도 표적 입력 ──
  const gt: TargetPoint | null = state.guide.target || state.target;
  const patchGuideTarget = (p: Partial<TargetPoint>) => {
    const base: TargetPoint = state.guide.target || state.target || { lat: 0, lon: 0 };
    onChange({ ...state, guide: { ...state.guide, target: { ...base, ...p } } });
  };

  const registered = zonesFromObjects(Object.values(tac.objects).map(o => ({ id: o.id, kind: o.kind, data: o.data as Record<string, unknown> })));

  return (
    <Sheet wide eyebrow="FIRE SUPPORT · CFF" title="화력·유도" tone={danger ? 'danger' : undefined} onClose={onClose}>
      <Seg<FireTab>
        value={state.tab}
        onChange={tab => patch({ tab })}
        options={[
          { v: 'cff', label: 'CFF' },
          { v: 'shift', label: '수정사격' },
          { v: 'guide', label: '유도' },
          { v: 'los', label: 'LOS' },
          { v: 'zone', label: '통제' },
        ]}
      />

      {picture.warnings.length > 0 && (
        <div className={`fs-warn-box ${danger ? 'danger' : 'caution'}`} role="alert">
          {picture.warnings.map((w, i) => <div key={i} className={`fs-warn ${w.level}`}>⚠ {w.text}</div>)}
        </div>
      )}

      {/* ── 1. 화력요청(CFF) · 탄착 계산 ── */}
      {state.tab === 'cff' && (() => {
        const sol = picture.solution;
        return (
          <>
            <PointBox label="발사점 (원점)" p={state.origin}
              onPick={() => onRequestPick('origin')}
              onSelf={self ? () => patch({ origin: self }) : undefined}
              onFocus={state.origin ? () => onFocus(state.origin!) : undefined} />
            <PointBox label="표적 (탄착점)" p={state.target} extra={state.target?.label}
              onPick={() => onRequestPick('target')}
              onFocus={state.target ? () => onFocus(state.target!) : undefined} />

            <Field label="무기 제원">
              <select className="fld-input" value={state.weaponId}
                onChange={e => { const nw = weaponById(e.target.value); patch({ weaponId: nw.id, dangerCloseM: nw.dangerCloseM }); }}>
                {WEAPONS.map(x => <option key={x.id} value={x.id}>{x.ko} · 최대 {fmtDist(x.maxRangeM)} · DC {x.dangerCloseM}m</option>)}
              </select>
            </Field>

            <div className="fld-row">
              <Field label="발사각">
                <Seg<FireMode> value={state.fireMode} onChange={fireMode => patch({ fireMode })}
                  options={[{ v: 'low', label: '저각' }, { v: 'high', label: '고각' }]} />
              </Field>
              <Field label="Danger Close 반경 (m)" hint="박격포 300m · 야포 600m">
                <input className="fld-input" type="number" inputMode="numeric" min={50} max={5000}
                  value={state.dangerCloseM}
                  onChange={e => patch({ dangerCloseM: Math.max(0, Math.round(num(e.target.value))) })} />
              </Field>
            </div>
            <div className="fs-chips">
              <button type="button" className={`chip ${state.dangerCloseM === 300 ? 'ok' : ''}`} onClick={() => patch({ dangerCloseM: 300 })}>300m · 박격포</button>
              <button type="button" className={`chip ${state.dangerCloseM === 600 ? 'ok' : ''}`} onClick={() => patch({ dangerCloseM: 600 })}>600m · 야포</button>
            </div>

            {sol ? (
              <div className="fs-card">
                <div className="fs-big mono">{padBearing(sol.bearingDeg)}° <span className="fs-mil">/ {padMil(sol.mil)} mil</span></div>
                <div className="fs-grid">
                  <div className="fs-kv"><small>방위각</small><b className="mono">{padBearing(sol.bearingDeg)}° · {padMil(sol.mil)} mil</b></div>
                  <div className="fs-kv"><small>수평 거리</small><b className="mono">{sol.rangeKm.toFixed(2)} km ({Math.round(sol.rangeM).toLocaleString()} m)</b></div>
                  <div className="fs-kv"><small>고저차 Δh</small><b className="mono">{sol.deltaH == null ? '— (DEM 없음)' : `${signed(sol.deltaH)}`}</b></div>
                  <div className="fs-kv"><small>고각</small><b className="mono">{sol.angleDeg == null ? '—' : `${sol.angleDeg.toFixed(1)}°`}</b></div>
                  <div className="fs-kv"><small>비행시간 (TOF)</small><b className="mono">{sol.tofS == null ? '—' : fmtTof(sol.tofS)}</b></div>
                  <div className="fs-kv"><small>유효사거리</small><b className={sol.inRange ? 'fs-ok' : 'fs-bad'}>{sol.inRange ? '유효' : sol.valid ? '사거리 밖' : '탄도 불가'}</b></div>
                </div>
                <div className="fs-note">
                  저각 {sol.lowAngleDeg == null ? '—' : `${sol.lowAngleDeg.toFixed(1)}°`} / {sol.lowTofS == null ? '—' : `${sol.lowTofS.toFixed(1)}초`}
                  {' · '}고각 {sol.highAngleDeg == null ? '—' : `${sol.highAngleDeg.toFixed(1)}°`} / {sol.highTofS == null ? '—' : `${sol.highTofS.toFixed(1)}초`}
                  {' · '}위험반경 {Math.round(sol.dangerCloseM)}m · {sol.weapon.ko}
                </div>
              </div>
            ) : <div className="fs-note">발사점과 표적을 지정하면 방위각·거리·TOF·Danger Close 를 계산합니다.</div>}

            <div className="fs-btn-row">
              <button type="button" className="btn" onClick={() => patch({ tab: 'shift' })} disabled={!state.target}>수정사격으로</button>
              <button type="button" className="btn btn-primary" onClick={shareCff} disabled={!sol || !state.target}>팀에 공유</button>
            </div>
            <p className="fs-note">간이 진공 탄도(유효탄속) 기준입니다. 실제 사격제원표로 검증 후 사용하세요.</p>
          </>
        );
      })()}

      {/* ── 2. 수정사격 (Shift from Known Point) ── */}
      {state.tab === 'shift' && (() => {
        const sh = picture.shift;
        const shSol = picture.shiftSolution;
        return (
          <>
            <PointBox label="발사점 (원점 · 발사선 방위 기준)" p={state.origin}
              onPick={() => onRequestPick('origin')}
              onSelf={self ? () => patch({ origin: self }) : undefined}
              onFocus={state.origin ? () => onFocus(state.origin!) : undefined} />
            <PointBox label="기준 탄착점 (마지막 관측 탄착)" p={state.target} extra={state.target?.label}
              onPick={() => onRequestPick('target')}
              onFocus={state.target ? () => onFocus(state.target!) : undefined} />

            <div className="fs-grid-3">
              <Field label="좌(−) / 우(+) m" hint="발사선 기준">
                <input className="fld-input" type="number" inputMode="numeric" step={10} value={state.shift.rightM}
                  onChange={e => patch({ shift: { ...state.shift, rightM: num(e.target.value) } })} />
              </Field>
              <Field label="근(−) / 원(+) m" hint="원 = 더 멀리">
                <input className="fld-input" type="number" inputMode="numeric" step={10} value={state.shift.addM}
                  onChange={e => patch({ shift: { ...state.shift, addM: num(e.target.value) } })} />
              </Field>
              <Field label="하(−) / 상(+) m" hint="고도 보정">
                <input className="fld-input" type="number" inputMode="numeric" step={5} value={state.shift.upM}
                  onChange={e => patch({ shift: { ...state.shift, upM: num(e.target.value) } })} />
              </Field>
            </div>

            {sh && state.target ? (
              <div className="fs-card">
                <div className="fs-big mono">{padBearing(sh.bearingFromOriginDeg ?? sh.baseAzimuthDeg)}° <span className="fs-mil">/ {padMil(sh.milFromOrigin ?? 0)} mil</span></div>
                <div className="fs-grid">
                  <div className="fs-kv"><small>발사선 방위각</small><b className="mono">{padBearing(sh.baseAzimuthDeg)}° · {padMil(Math.round(sh.baseAzimuthDeg * 6400 / 360))} mil</b></div>
                  <div className="fs-kv"><small>수평 이동</small><b className="mono">{state.shift.rightM !== 0 ? `우 ${signed(state.shift.rightM)}` : ''}{state.shift.rightM !== 0 && state.shift.addM !== 0 ? ' · ' : ''}{state.shift.addM !== 0 ? `원 ${signed(state.shift.addM)}` : ''}{state.shift.rightM === 0 && state.shift.addM === 0 ? '0m' : ` (합 ${Math.round(sh.offsetM)}m)`}</b></div>
                  <div className="fs-kv"><small>새 탄착 (WGS84)</small><b className="mono">{coordText(sh.impact)}</b></div>
                  <div className="fs-kv"><small>새 탄착 MGRS</small><b className="mono">{mgrs(sh.impact.lat, sh.impact.lon, 5)}</b></div>
                  {sh.rangeFromOriginM != null ? (
                    <div className="fs-kv"><small>원점 기준 거리</small><b className="mono">{fmtDist(sh.rangeFromOriginM)} ({sh.rangeChangeM != null ? signed(sh.rangeChangeM) : '—'})</b></div>
                  ) : <div className="fs-kv"><small>원점 기준</small><b className="fs-warn-txt">원점 미지정 — 북 기준</b></div>}
                  <div className="fs-kv"><small>상하 보정</small><b className="mono">{signed(sh.upM)}</b></div>
                  {shSol && (
                    <>
                      <div className="fs-kv"><small>새 고각</small><b className="mono">{shSol.angleDeg == null ? '—' : `${shSol.angleDeg.toFixed(1)}°`}</b></div>
                      <div className="fs-kv"><small>새 TOF</small><b className="mono">{shSol.tofS == null ? '—' : fmtTof(shSol.tofS)}</b></div>
                    </>
                  )}
                </div>
              </div>
            ) : <div className="fs-note">기준 탄착점을 지정하면 수정사격 좌표를 계산합니다.</div>}

            <div className="fs-btn-row">
              <button type="button" className="btn" onClick={() => patch({ tab: 'cff' })}>CFF로 돌아가기</button>
              <button type="button" className="btn btn-primary" onClick={shareShift} disabled={!picture.shift || !state.target}>새 탄착 공유</button>
            </div>
            <p className="fs-note">우/원/상 보정값은 마지막 관측 탄착에서 새 탄착까지의 이동량입니다. 발사선 방위각은 원점→기준 탄착 기준입니다.</p>
          </>
        );
      })()}

      {/* ── 3. 미사일 · 유도무기 (IP / Waypoint / Lead Point) ── */}
      {state.tab === 'guide' && (() => {
        const g = picture.guidance;
        const launch = state.guide.launch || state.origin;
        const legKo = (i: number, total: number): string => {
          const from = i === 0 ? '발사점' : `IP${i}`;
          const to = i === total - 1 ? (g?.targetMoving ? '리드' : '표적') : `IP${i + 1}`;
          return `${from} → ${to}`;
        };
        return (
          <>
            <PointBox label="발사점" p={launch}
              onPick={() => onRequestPick('launch')}
              onSelf={self ? () => onChange({ ...state, guide: { ...state.guide, launch: self } }) : undefined}
              onFocus={launch ? () => onFocus(launch) : undefined} />
            <PointBox label="표적" p={gt} extra={gt?.label}
              onPick={() => onRequestPick('guide-target')}
              onFocus={gt ? () => onFocus(gt) : undefined} />

            <div className="fld-row">
              <Field label="표적 속도 (kn)" hint="0 이면 고정 표적">
                <input className="fld-input" type="number" inputMode="decimal" min={0} max={999} value={gt?.speedKn ?? 0}
                  onChange={e => patchGuideTarget({ speedKn: Math.max(0, num(e.target.value)) })} />
              </Field>
              <Field label="표적 침로 (°)" hint="진북 0°, 시계방향">
                <input className="fld-input" type="number" inputMode="numeric" min={0} max={359} value={gt?.headingDeg ?? 0}
                  onChange={e => patchGuideTarget({ headingDeg: ((Math.round(num(e.target.value)) % 360) + 360) % 360 })} />
              </Field>
            </div>
            <Field label="유도탄 속도 (m/s)" hint="예: 250 (아음속) · 600 (초음속)">
              <input className="fld-input" type="number" inputMode="numeric" min={20} max={3000} value={state.guide.missileSpeedMps}
                onChange={e => onChange({ ...state, guide: { ...state.guide, missileSpeedMps: Math.max(1, num(e.target.value)) } })} />
            </Field>

            <Field label={`경유점 (IP / Waypoint) · ${objCountText(state.guide.waypoints.length)}`} hint="발사점 → 경유점 → 표적(또는 리드 포인트) 순서">
              <div className="fs-wp-list">
                {state.guide.waypoints.map((w, i) => (
                  <div key={i} className="fs-wp">
                    <span className="mono">IP{i + 1} · {coordText(w)} · {mgrs(w.lat, w.lon, 4)}</span>
                    <button type="button" className="btn" aria-label={`IP${i + 1} 삭제`}
                      onClick={() => onChange({ ...state, guide: { ...state.guide, waypoints: state.guide.waypoints.filter((_, j) => j !== i) } })}>✕</button>
                  </div>
                ))}
                {!state.guide.waypoints.length && <span className="fs-note">경유점 없이 발사점 → 표적 직선 유도입니다.</span>}
              </div>
              <div className="fs-chips">
                <button type="button" className="btn" onClick={() => onRequestPick('guide-wp')}>+ 경유점 추가 (지도)</button>
                {state.guide.waypoints.length > 0 && (
                  <button type="button" className="btn" onClick={() => onChange({ ...state, guide: { ...state.guide, waypoints: [] } })}>비우기</button>
                )}
              </div>
            </Field>

            {g ? (
              <div className="fs-card">
                <div className="fs-big mono">FAH {padBearing(g.fahDeg)}° <span className="fs-mil">/ {padMil(g.fahMil)} mil</span></div>
                <div className="fs-grid">
                  <div className="fs-kv"><small>총 거리</small><b className="mono">{fmtDist(g.totalM)}</b></div>
                  <div className="fs-kv"><small>총 비행시간</small><b className="mono">T+{fmtTof(g.totalTofS)}</b></div>
                </div>
                <div className="fs-legs">
                  {g.legs.map((leg, i) => (
                    <div key={i} className="fs-leg">
                      <b>{legKo(i, g.legs.length)}</b>
                      <span className="mono">{padBearing(leg.bearingDeg)}° · {padMil(leg.mil)} mil · {fmtDist(leg.distanceM)} · Δ{fmtTof(leg.tofS)} · T+{leg.cumulativeS.toFixed(1)}s</span>
                    </div>
                  ))}
                </div>
                {g.targetMoving ? (
                  <div className="fs-lead">
                    <div className="fs-kv"><small>리드 포인트 (예상 요격지점)</small><b className="mono">{coordText(g.lead)}</b></div>
                    <div className="fs-note">MGRS {mgrs(g.lead.lat, g.lead.lon, 5)} · 표적 이동 {Math.round(g.leadMovedM)}m · 도달 T+{fmtTof(g.leadTimeS)}</div>
                    {!g.converged && <div className="fs-warn caution">⚠ 리드 포인트 계산이 수렴하지 않았습니다 — 표적 속도·침로를 확인하세요.</div>}
                  </div>
                ) : (
                  <div className="fs-note">고정 표적 — 경로 종점이 표적입니다. (표적 속도를 입력하면 리드 포인트를 계산합니다.)</div>
                )}
              </div>
            ) : <div className="fs-note">발사점과 표적을 지정하면 구간별 방위각·거리·예상 비행시간과 종말 진입 방위각(FAH)을 계산합니다.</div>}

            <div className="fs-btn-row">
              <button type="button" className="btn" onClick={() => g && onFocus(g.lead)} disabled={!g}>지도로 이동</button>
              <button type="button" className="btn btn-primary" onClick={shareGuide} disabled={!g}>유도경로 공유</button>
            </div>
          </>
        );
      })()}

      {/* ── 4. DEM 기반 지형 가시선(LOS) ── */}
      {state.tab === 'los' && (() => {
        const from = state.los.from;
        const to = state.los.to;
        return (
          <>
            <PointBox label="관측자" p={from}
              onPick={() => onRequestPick('los-from')}
              onSelf={self ? () => onChange({ ...state, los: { ...state.los, from: self } }) : undefined}
              onFocus={from ? () => onFocus(from) : undefined} />
            <PointBox label="표적" p={to}
              onPick={() => onRequestPick('los-to')}
              onFocus={to ? () => onFocus(to) : undefined} />
            <div className="fld-row">
              <Field label="관측자 높이 (m)" hint="눈높이 기본 1.7m">
                <input className="fld-input" type="number" inputMode="decimal" min={0} max={500} value={state.los.observerHeightM}
                  onChange={e => onChange({ ...state, los: { ...state.los, observerHeightM: Math.max(0, num(e.target.value)) } })} />
              </Field>
              <Field label="표적 높이 (m)" hint="차량·건물 높이">
                <input className="fld-input" type="number" inputMode="decimal" min={0} max={500} value={state.los.targetHeightM}
                  onChange={e => onChange({ ...state, los: { ...state.los, targetHeightM: Math.max(0, num(e.target.value)) } })} />
              </Field>
            </div>

            {!from || !to ? (
              <div className="fs-note">관측자와 표적을 지정하면 DEM 고도 타일로 {LOS_SEGMENTS}구간 가시선을 분석합니다.</div>
            ) : losLoading ? (
              <div className="fs-card"><div className="fs-note">DEM 고도 샘플링 중… ({LOS_SEGMENTS}구간)</div></div>
            ) : !los ? (
              <div className="fs-card"><div className="fs-note">고도 자료를 읽지 못했습니다. 잠시 후 다시 시도하세요.</div></div>
            ) : (
              <>
                {los.fallback && (
                  <div className="fs-warn-box caution" role="status">
                    <div className="fs-warn caution">⚠ DEM 자료를 불러오지 못해 평탄 지형(0m) 기준으로 계산했습니다(참고용).</div>
                  </div>
                )}
                <div className="fs-card">
                  <div className="fs-grid">
                    <div className="fs-kv"><small>판정</small>
                      <b className={los.visible ? 'fs-ok' : 'fs-bad'}>{los.visible ? '가시 (VISIBLE)' : '차폐 (OCCLUDED)'}</b>
                    </div>
                    <div className="fs-kv"><small>능선 차폐</small>
                      <b className={los.segments.some(s => !s.visible) ? 'fs-bad' : 'fs-ok'}>
                        {los.segments.some(s => !s.visible) ? `${los.segments.filter(s => !s.visible).length}/${los.segments.length} 구간` : '없음'}
                      </b>
                    </div>
                    <div className="fs-kv"><small>거리</small><b className="mono">{fmtDist(los.totalM)}</b></div>
                    <div className="fs-kv"><small>고도</small><b className="mono">{Math.round(los.minElevM)} ~ {Math.round(los.maxElevM)} m</b></div>
                  </div>
                  {los.ridge && (
                    <div className="fs-note">
                      최고 능선 {fmtDist(los.ridge.distM)} 지점 · 고도 {Math.round(los.ridge.elevM)}m · 표적 시선 대비 {los.ridge.blockedM >= 0 ? `+${Math.round(los.ridge.blockedM)}m (차폐)` : `${Math.round(los.ridge.blockedM)}m (여유)`}
                    </div>
                  )}
                  <LosChart profile={los} observerHeightM={state.los.observerHeightM} targetHeightM={state.los.targetHeightM} />
                  {los.fallback && <div className="fs-note">DEM 미로드 — 평탄 지형 기준의 참고용 단면도입니다.</div>}
                </div>
                <div className="fs-btn-row">
                  <button type="button" className="btn" onClick={() => onFocus({ lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2 })}>지도로 이동</button>
                </div>
              </>
            )}
            <p className="fs-note">고도 타일은 게이트웨이 /tiles/dem (Terrarium, 30m)이며 대기 굴절 4/3 을 적용합니다. 지형·건물 반사와 식생은 반영하지 않습니다.</p>
          </>
        );
      })()}

      {/* ── 5. 화력지원협조선 (NFA / RFA) ── */}
      {state.tab === 'zone' && (
        <>
          <p className="fs-note">사격금지구역(NFA) · 화력제한구역(RFA)을 팀 공유 구역(area)으로 등록합니다. CFF·수정사격 탄착점과 유도 경로가 겹치면 시트와 지도에 즉시 경고가 표시됩니다.</p>
          <Field label="구역 종류">
            <Seg<ZoneType> value={state.zone.type} onChange={type => patch({ zone: { ...state.zone, type } })}
              options={[{ v: 'nfa', label: 'NFA 사격금지', tone: 'danger' }, { v: 'rfa', label: 'RFA 화력제한' }]} />
          </Field>
          <PointBox label="구역 중심" p={state.zone.center}
            onPick={() => onRequestPick('zone-center')}
            onSelf={self ? () => patch({ zone: { ...state.zone, center: self } }) : undefined}
            onFocus={state.zone.center ? () => onFocus(state.zone.center!) : undefined} />
          <div className="fld-row">
            <Field label="반경 (m)">
              <input className="fld-input" type="number" inputMode="numeric" min={10} max={50000} value={state.zone.radiusM}
                onChange={e => patch({ zone: { ...state.zone, radiusM: Math.max(0, Math.round(num(e.target.value))) } })} />
            </Field>
            <Field label="이름 (선택)" hint="비우면 자동 이름">
              <input className="fld-input" value={state.zone.label} maxLength={40} placeholder={state.zone.type === 'nfa' ? '예: 기지 사격금지' : '예: 항구 화력제한'}
                onChange={e => patch({ zone: { ...state.zone, label: e.target.value } })} />
            </Field>
          </div>
          <div className="fs-btn-row">
            <button type="button" className="btn btn-primary" onClick={registerZone} disabled={!state.zone.center}>
              {state.zone.type === 'nfa' ? 'NFA 구역 등록' : 'RFA 구역 등록'}
            </button>
          </div>

          <Field label={`등록된 통제구역 (${registered.length})`}>
            <div className="fs-list">
              {registered.map(z => (
                <div key={z.id} className="fs-zone-row">
                  <i className="fs-dot" style={{ background: z.type === 'nfa' ? FS_COLORS.nfa : FS_COLORS.rfa }} />
                  <b>{z.type === 'nfa' ? 'NFA' : 'RFA'}</b>
                  <span>{z.label}</span>
                  <em className="mono">{z.kind === 'circle' ? `반경 ${fmtDist(z.radiusM ?? 0)}` : '다각형'}</em>
                </div>
              ))}
              {!registered.length && <span className="fs-note">등록된 통제구역이 없습니다.</span>}
            </div>
          </Field>
          <p className="fs-note">기존 구역 그리기에서 아이콘을 사격금지(nfa)·화력제한(rfa)으로 고른 구역도 함께 인식합니다.</p>
        </>
      )}
    </Sheet>
  );
}
