import { useMemo } from 'react';
import { useTac } from '../core/tactical';
import { mgrs } from '../geo';
import { isOwnShip, statusOf, targetLabel } from '../types';
import { Field, Sheet } from '../ui/Sheet';
import {
  GEOFENCE_COLOR, GEOFENCE_MODE_KO, bloodhoundText, distanceM, shapeFromAreaObject,
  type BloodhoundInfo, type GeofenceMode, type GeofenceRule, type LocalGeofenceRule,
} from './fieldTools';
import {
  HLZ_GRADE_COLOR, fmtHlzSlope, fmtHlzSpread, type HlzAssessment,
} from '../map/hlz';

export type FieldKitTab = 'hlz' | 'bloodhound' | 'geofence';
export interface BloodhoundTarget { kind: 'target' | 'pos'; id: string }

export interface FieldKitSheetProps {
  tab: FieldKitTab;
  onTab(tab: FieldKitTab): void;
  onClose(): void;
  self: { lat: number; lon: number } | null;
  // HLZ
  hlzPoint: { lat: number; lon: number } | null;
  onHlzPoint(pt: { lat: number; lon: number } | null): void;
  hlz: HlzAssessment | null;
  hlzLoading: boolean;
  onRequestPick(): void;
  onFocus(pt: { lat: number; lon: number }): void;
  onShareHlz(pt: { lat: number; lon: number }, a: HlzAssessment | null): void;
  onMedevac(pickup: { lat: number; lon: number } | null): void;
  // Bloodhound
  bloodhound: BloodhoundTarget | null;
  bloodhoundName: string;
  bloodhoundInfo: BloodhoundInfo | null;
  onBloodhound(kind: 'target' | 'pos' | null, id?: string): void;
  // Geofence
  localRules: Record<string, LocalGeofenceRule>;
  rules: GeofenceRule[];
  onGeofenceMode(id: string, mode: GeofenceMode | null): void;
  onGeofenceSound(id: string, sound: boolean): void;
  focusAreaId?: string | null;
}

const padDeg = (deg: number | null): string => (deg == null ? '제약 없음' : `${String(Math.round(deg) % 360).padStart(3, '0')}°`);

export default function FieldKitSheet(p: FieldKitSheetProps) {
  const tac = useTac();
  const hlzPoint = p.hlzPoint;
  const hm = hlzPoint ? mgrs(hlzPoint.lat, hlzPoint.lon, 5) : '';

  // 경계로 쓸 수 있는 구역(area) 목록
  const areas = useMemo(() => {
    const out: { id: string; label: string; shapeKind: 'circle' | 'polygon'; sizeText: string }[] = [];
    for (const o of Object.values(tac.objects)) {
      const shape = shapeFromAreaObject({ id: o.id, kind: o.kind, data: o.data as Record<string, unknown> });
      if (!shape) continue;
      const label = typeof o.data.label === 'string' && o.data.label.trim() ? o.data.label.trim() : (shape.kind === 'circle' ? `반경 ${Math.round(shape.radiusM)}m 구역` : '구역');
      out.push({
        id: o.id, label, shapeKind: shape.kind,
        sizeText: shape.kind === 'circle' ? `원형 · 반경 ${Math.round(shape.radiusM)}m` : `다각형 · 점 ${shape.ring.length}개`,
      });
    }
    return out;
  }, [tac.objects]);

  const ruleById = useMemo(() => new Map(p.rules.map(r => [r.id, r])), [p.rules]);

  // Bloodhound 후보: 적·표적(비아함) + 팀원 위치, 내 위치에서 가까운 순
  const candidates = useMemo(() => {
    const list: { key: string; kind: 'target' | 'pos'; id: string; label: string; sub: string; distM: number }[] = [];
    for (const t of Object.values(tac.targets)) {
      if (isOwnShip(t)) continue;
      const st = statusOf(t);
      list.push({
        key: `target:${t.id}`, kind: 'target', id: t.id, label: targetLabel(t),
        sub: `${st.ko}${t.speed != null ? ` · ${Math.round(t.speed)}kn` : ''}`,
        distM: p.self ? distanceM(p.self, { lat: t.latitude, lon: t.longitude }) : 0,
      });
    }
    for (const pos of Object.values(tac.positions)) {
      list.push({
        key: `pos:${pos.user_id}`, kind: 'pos', id: pos.user_id, label: pos.callsign || pos.display_name,
        sub: `팀원${pos.speed != null && pos.speed > 0.3 ? ` · ${(pos.speed * 1.94384).toFixed(1)}kn` : ''}`,
        distM: p.self ? distanceM(p.self, { lat: pos.lat, lon: pos.lon }) : 0,
      });
    }
    list.sort((a, b) => a.distM - b.distM);
    return list.slice(0, 40);
  }, [tac.targets, tac.positions, p.self]);

  const active = p.bloodhound;
  const info = p.bloodhoundInfo;
  const fmtCandDist = (m: number) => (m < 1000 ? `${Math.round(m)}m` : `${(m / 1000).toFixed(1)}km`);

  return (
    <Sheet wide eyebrow="FIELD KIT · 야전 도구" title="야전키트 · HLZ·추적·경계" onClose={p.onClose}>
      <div className="fk-head">
        <div className="fk-tabs" role="tablist" aria-label="야전 도구">
          <button type="button" role="tab" aria-selected={p.tab === 'hlz'} className={p.tab === 'hlz' ? 'on' : ''} onClick={() => p.onTab('hlz')}>HLZ 경사도</button>
          <button type="button" role="tab" aria-selected={p.tab === 'bloodhound'} className={p.tab === 'bloodhound' ? 'on' : ''} onClick={() => p.onTab('bloodhound')}>Bloodhound 추적</button>
          <button type="button" role="tab" aria-selected={p.tab === 'geofence'} className={p.tab === 'geofence' ? 'on' : ''} onClick={() => p.onTab('geofence')}>Geofence 경계</button>
        </div>
        <button type="button" className="btn med-quick" onClick={() => p.onMedevac(p.hlzPoint || p.self)}>9-Line 의무후송</button>
      </div>

      {/* ── 1. HLZ 경사도 ── */}
      {p.tab === 'hlz' && (
        <>
          <div className="fs-pick-row">
            <div className="fs-pick-info">
              <small>HLZ 후보 지점 (반경 50m)</small>
              <b className="mono">{hlzPoint ? `${hlzPoint.lat.toFixed(5)}, ${hlzPoint.lon.toFixed(5)}` : '미지정'}</b>
              {hlzPoint && <em className="mono">MGRS {hm}</em>}
            </div>
            <div className="fs-chips">
              {p.self && <button type="button" className="btn" onClick={() => p.onHlzPoint(p.self)}>내 위치</button>}
              <button type="button" className="btn" onClick={p.onRequestPick}>지도에서 지정</button>
              {hlzPoint && <button type="button" className="btn" onClick={() => p.onFocus(hlzPoint)}>지도로</button>}
            </div>
          </div>

          {!hlzPoint ? (
            <div className="fs-note">지점을 지정하면 반경 50m 안 13개 지점의 DEM 고도를 읽어 최대 경사도·고도 편차·권장 진입 방향을 판정합니다. (양호 ≤7° · 주의 7~15° · 착륙 불가 &gt;15°)</div>
          ) : p.hlzLoading ? (
            <div className="fs-card"><div className="fs-note">DEM 고도 13점 샘플링 중…</div></div>
          ) : !p.hlz ? (
            <div className="fs-card"><div className="fs-note">판정 대기 중…</div></div>
          ) : (() => {
            const a = p.hlz;
            const color = HLZ_GRADE_COLOR[a.grade];
            return (
              <>
                <div className="hlz-card" style={{ ['--hlz' as string]: color }}>
                  <div className="hlz-grade-row">
                    <span className="hlz-dot" />
                    <b className="hlz-grade">{a.gradeKo}</b>
                    <span className="hlz-slope mono">최대 경사 {fmtHlzSlope(a.slopeDeg)}</span>
                  </div>
                  <div className="fs-grid">
                    <div className="fs-kv"><small>최대 경사도</small><b className="mono">{fmtHlzSlope(a.slopeDeg)}</b></div>
                    <div className="fs-kv"><small>평면 경사도</small><b className="mono">{fmtHlzSlope(a.planeSlopeDeg)}</b></div>
                    <div className="fs-kv"><small>고도 편차</small><b className="mono">{fmtHlzSpread(a.spreadM)}</b></div>
                    <div className="fs-kv"><small>고도 범위</small><b className="mono">{a.minElevM == null || a.maxElevM == null ? '—' : `${Math.round(a.minElevM)} ~ ${Math.round(a.maxElevM)}m`}</b></div>
                    <div className="fs-kv"><small>권장 진입 방향</small><b className="mono">{padDeg(a.approachDeg)} <span className="fs-note">(오르막)</span></b></div>
                    <div className="fs-kv"><small>DEM 표본</small><b className="mono">{a.validCount}/{a.sampleCount}</b></div>
                  </div>
                  <div className="fs-note">{a.approachNote}</div>
                  {a.message && <div className="fs-warn caution">⚠ {a.message}</div>}
                  {a.fallback && a.validCount > 0 && (
                    <div className="fs-note">일부 고도가 빠져 참고용 판정입니다. 통신·오프라인 지도(DEM)를 확인하세요.</div>
                  )}
                </div>
                <div className="fs-btn-row">
                  <button type="button" className="btn" onClick={() => p.onShareHlz(hlzPoint, a)}>HLZ 마커로 팀 공유</button>
                  <button type="button" className="btn btn-danger" onClick={() => p.onMedevac(hlzPoint)}>9-Line 후송 작성</button>
                </div>
              </>
            );
          })()}
          <p className="fs-note">고도 자료는 게이트웨이 /tiles/dem(Terrarium, 30m)의 los.ts DEM 샘플러를 재사용합니다. 식생·건물·장애물은 반영하지 않습니다.</p>
        </>
      )}

      {/* ── 2. Bloodhound 추적 ── */}
      {p.tab === 'bloodhound' && (
        <>
          {active && info ? (
            <div className="fs-card bh-card">
              <div className="bh-head">
                <span className="bh-tag">BLOODHOUND</span>
                <b>{p.bloodhoundName}</b>
                <button type="button" className="btn" onClick={() => p.onBloodhound(null)}>추적 끄기</button>
              </div>
              <div className="fs-big mono">{info.bearingText}</div>
              <div className="fs-grid">
                <div className="fs-kv"><small>방위</small><b className="mono">{info.bearingText}</b></div>
                <div className="fs-kv"><small>거리</small><b className="mono">{info.distanceText}</b></div>
                <div className="fs-kv"><small>접근 속도</small><b className={`mono ${info.closingMps > 0.05 ? 'fs-ok' : info.closingMps < -0.05 ? 'fs-warn-txt' : ''}`}>{info.closingMps > 0 ? '+' : ''}{info.closingKn.toFixed(1)}kn ({info.closingMps.toFixed(1)}m/s)</b></div>
                <div className="fs-kv"><small>ETA</small><b className={`mono ${info.etaS != null ? 'fs-ok' : ''}`}>{info.etaS != null ? info.etaText : info.closingMps < -0.05 ? '멀어지는 중' : '접근 없음'}</b></div>
              </div>
              <div className="fs-note">{bloodhoundText(p.bloodhoundName, info)}</div>
            </div>
          ) : (
            <div className="fs-note">아래에서 아군 팀원(PLI)이나 표적을 고르면 내 위치(자함/GPS)와 대상 사이에 점선 추적선과 방위·Mil·거리·접근속도 기반 ETA 배지가 지도에 상시 표시됩니다.</div>
          )}

          {!p.self && <div className="fs-warn-box caution"><div className="fs-warn caution">⚠ 내 위치(GPS 또는 자함)가 없어 추적선을 계산할 수 없습니다.</div></div>}

          <Field label={`추적 대상 (${candidates.length})`} hint="내 위치에서 가까운 순 · 위치가 갱신되면 방위·거리·ETA 자동 재계산">
            <div className="bh-list">
              {candidates.map(c => {
                const on = active?.kind === c.kind && active.id === c.id;
                return (
                  <button key={c.key} type="button" className={`bh-row ${on ? 'on' : ''}`} onClick={() => p.onBloodhound(on ? null : c.kind, c.id)}>
                    <span className="bh-row-main"><b>{c.label}</b><small>{c.sub}</small></span>
                    <span className="bh-row-dist mono">{fmtCandDist(c.distM)}</span>
                    <span className={`chip ${on ? 'ok' : ''}`}>{on ? '추적 중' : '추적'}</span>
                  </button>
                );
              })}
              {!candidates.length && <span className="fs-note">표적이나 팀원 위치가 아직 없습니다.</span>}
            </div>
          </Field>
          <p className="fs-note">추적선은 내 위치와 대상을 잇는 점선이며, 방위(° / NATO 6400 Mil)·거리(m/km/NM)·접근속도·ETA 를 표시합니다. 접근속도 = 대상과 내 이동을 합친 거리 감소율입니다.</p>
        </>
      )}

      {/* ── 3. Geofence 경계 ── */}
      {p.tab === 'geofence' && (
        <>
          <p className="fs-note">지도 구역(area · 원형/다각형)에 <b>적/표적 진입 감시</b> 또는 <b>아군 이탈 감시</b> 규칙을 설정합니다. 실시간 표적·팀원 좌표가 경계를 넘을 때 상단 경보 배너·알림음·토스트가 발생하며, 중복 경보를 막기 위해 <b>상태가 바뀔 때만 1회</b> 울립니다.</p>
          <Field label={`감시 구역 (${areas.length})`} hint="구역을 누른 상태에서 지도 원형 메뉴의 '경계 감시'로도 설정할 수 있습니다">
            <div className="gf-list">
              {areas.map(a => {
                const local = p.localRules[a.id];
                const sharedRaw = tac.objects[a.id]?.data.geofenceMode;
                const sharedMode: GeofenceMode | null = sharedRaw === 'enemy-enter' || sharedRaw === 'friendly-exit' ? sharedRaw : null;
                const rule = ruleById.get(a.id);
                // 로컬 규칙(끔=null 포함)이 구역 data 보다 우선한다 — buildGeofenceRules 와 같은 규칙
                let mode: GeofenceMode | null;
                if (local && 'mode' in local) mode = local.mode === 'enemy-enter' || local.mode === 'friendly-exit' ? local.mode : null;
                else if (rule) mode = rule.mode;
                else mode = sharedMode;
                const sound = rule ? rule.sound : (local && typeof local.sound === 'boolean' ? local.sound : true);
                return (
                  <div key={a.id} className={`gf-row ${p.focusAreaId === a.id ? 'focus' : ''} ${mode ? 'on' : ''}`} style={{ ['--gf' as string]: mode ? GEOFENCE_COLOR[mode] : '#94a3b8' }}>
                    <div className="gf-row-head">
                      <i className="gf-dot" />
                      <b>{a.label}</b>
                      <span className="mono muted">{a.sizeText}</span>
                    </div>
                    <div className="gf-modes">
                      <button type="button" className={!mode ? 'on' : ''} onClick={() => p.onGeofenceMode(a.id, null)}>끔</button>
                      <button type="button" className={`${mode === 'enemy-enter' ? 'on' : ''} hot`} onClick={() => p.onGeofenceMode(a.id, 'enemy-enter')}>{GEOFENCE_MODE_KO['enemy-enter']}</button>
                      <button type="button" className={mode === 'friendly-exit' ? 'on' : ''} onClick={() => p.onGeofenceMode(a.id, 'friendly-exit')}>{GEOFENCE_MODE_KO['friendly-exit']}</button>
                    </div>
                    <div className="gf-sound">
                      <button type="button" className={`btn btn-sm ${sound ? 'btn-on' : ''}`} onClick={() => p.onGeofenceSound(a.id, !sound)} aria-pressed={sound}>
                        {sound ? '🔔 알림음 켬' : '🔕 알림음 끔'}
                      </button>
                    </div>
                  </div>
                );
              })}
              {!areas.length && <span className="fs-note">지도에 원형·다각형 구역(area)을 먼저 그리세요.</span>}
            </div>
          </Field>
          {p.rules.length > 0 && (
            <div className="fs-card">
              <div className="eyebrow">활성 감시 규칙 {p.rules.length}개</div>
              {p.rules.map(r => (
                <div key={r.id} className="fs-zone-row">
                  <i className="fs-dot" style={{ background: GEOFENCE_COLOR[r.mode] }} />
                  <b>{r.mode === 'enemy-enter' ? '진입' : '이탈'}</b>
                  <span>{r.label}</span>
                  <em className="mono">{r.sound ? '🔔' : '🔕'}</em>
                </div>
              ))}
            </div>
          )}
          <p className="fs-note">대상 분류: 적/표적 = 적·미식별·위험 표적과 접촉 보고, 아군 = 내 위치·팀원 위치·자함. 규칙은 이 단말에 저장됩니다.</p>
        </>
      )}
    </Sheet>
  );
}
