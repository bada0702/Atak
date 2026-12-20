/**
 * 9-Line MEDEVAC(의무후송) 전문 — 표준 NATO/미군 9줄 형식, 입력 상태, 요청 객체·HLZ 마커 생성.
 *
 * 이 파일은 순수 계산만 담고 런타임 import 가 없다 (node --test 로 시험: app/tests/fieldKit.test.ts).
 * 타입만 hlz.ts 에서 가져온다(실행 시 지워짐).
 */
import type { HlzAssessment } from '../map/hlz';

export interface LatLon { lat: number; lon: number }

export type MedevacUrgency = 'A' | 'B' | 'C' | 'D' | 'E';
export type MedevacEquip = 'A' | 'B' | 'C' | 'D';
export type MedevacSecurity = 'N' | 'P' | 'E' | 'X';
export type MedevacMarking = 'A' | 'B' | 'C' | 'D';
export type MedevacPatientKind = 'L' | 'A';
export type MedevacPriority = 'urgent' | 'priority' | 'routine';

export interface CodeOption<T extends string> { code: T; ko: string; en: string }

/** L3 환자 수/긴급도 (A 긴급수술 … E 편의) */
export const URGENCY: CodeOption<MedevacUrgency>[] = [
  { code: 'A', ko: '긴급수술', en: 'URGENT SURGICAL' },
  { code: 'B', ko: '긴급', en: 'URGENT' },
  { code: 'C', ko: '우선', en: 'PRIORITY' },
  { code: 'D', ko: '일반', en: 'ROUTINE' },
  { code: 'E', ko: '편의', en: 'CONVENIENCE' },
];

/** L4 필요 특수장비 */
export const EQUIPMENT: CodeOption<MedevacEquip>[] = [
  { code: 'A', ko: '없음', en: 'NONE' },
  { code: 'B', ko: '호이스트', en: 'HOIST' },
  { code: 'C', ko: '구출장비', en: 'EXTRACTION' },
  { code: 'D', ko: '인공호흡기', en: 'VENTILATOR' },
];

/** L5 환자 유형 (들것 L / 도보 A) */
export const PATIENT_KINDS: CodeOption<MedevacPatientKind>[] = [
  { code: 'L', ko: '들것', en: 'LITTER' },
  { code: 'A', ko: '도보', en: 'AMBULATORY' },
];

/** L6 픽업지 보안 */
export const SECURITY: CodeOption<MedevacSecurity>[] = [
  { code: 'N', ko: '적 없음', en: 'NO ENEMY' },
  { code: 'P', ko: '적 가능', en: 'POSSIBLE ENEMY' },
  { code: 'E', ko: '적 교전 중', en: 'ENEMY ENGAGED' },
  { code: 'X', ko: '무장호위 필요', en: 'ARMED ESCORT REQUIRED' },
];

/** L7 착륙지 표시 방법 */
export const MARKING: CodeOption<MedevacMarking>[] = [
  { code: 'A', ko: '패널', en: 'PANEL' },
  { code: 'B', ko: '연막', en: 'SMOKE' },
  { code: 'C', ko: '신호탄', en: 'FLARE' },
  { code: 'D', ko: '없음', en: 'NONE' },
];

/** L8 환자 국적/신분 빠른 선택 (직접 입력도 가능) */
export const NATIONALITY_OPTIONS = ['아군 군인', '아군 민간인', '비아군 군인', '비아군 민간인', '포로'] as const;

export const PRIORITY_KO: Record<MedevacPriority, string> = { urgent: '긴급', priority: '우선', routine: '통상' };

export interface MedevacState {
  /** L1 픽업 좌표 (내 위치 또는 지도 지정점) */
  pickup: LatLon | null;
  /** L2 무선 주파수/호출부호 (현재 선택 교신망으로 자동 채움) */
  radio: string;
  /** L3 긴급도별 환자 수 */
  urgency: Record<MedevacUrgency, number>;
  /** L4 특수장비 */
  equipment: MedevacEquip;
  /** L5 들것 환자 수 */
  litter: number;
  /** L5 도보 환자 수 */
  ambulatory: number;
  /** L6 픽업지 보안 */
  security: MedevacSecurity;
  /** L7 착륙지 표시 */
  marking: MedevacMarking;
  /** L8 환자 국적/신분 */
  nationality: string;
  /** L9 NBC/지형 특이사항 */
  remarks: string;
}

export function makeMedevacState(opts: { pickup?: LatLon | null; radio?: string; urgency?: MedevacUrgency } = {}): MedevacState {
  const urgency: Record<MedevacUrgency, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  urgency[opts.urgency ?? 'B'] = 1;
  return {
    pickup: opts.pickup ?? null,
    radio: opts.radio ?? '',
    urgency,
    equipment: 'A',
    litter: 1,
    ambulatory: 0,
    security: 'N',
    marking: 'D',
    nationality: NATIONALITY_OPTIONS[0],
    remarks: '',
  };
}

export const totalPatients = (s: Pick<MedevacState, 'urgency'>): number =>
  URGENCY.reduce((n, u) => n + Math.max(0, Math.round(Number(s.urgency[u.code]) || 0)), 0);

export const patientTypeTotal = (s: Pick<MedevacState, 'litter' | 'ambulatory'>): number =>
  Math.max(0, Math.round(Number(s.litter) || 0)) + Math.max(0, Math.round(Number(s.ambulatory) || 0));

/** L3 우선순위: A·B가 하나라도 있으면 urgent, C가 있으면 priority, 나머지는 routine */
export function medevacPriority(s: Pick<MedevacState, 'urgency'>): MedevacPriority {
  if ((s.urgency.A || 0) > 0 || (s.urgency.B || 0) > 0) return 'urgent';
  if ((s.urgency.C || 0) > 0) return 'priority';
  return 'routine';
}

export interface MedevacFormatContext {
  /** L1 에 함께 표시할 MGRS (UI 에서 mgrs(lat, lon, 5) 로 채운다) */
  mgrs?: string;
  /** 임무 화면에서 연 9-Line 이면 그 임무에 연결한다 (② 임무 타임라인 허브) */
  mission?: { id: string; title: string };
}

export interface MedevacLines {
  line1: string;
  line2: string;
  line3: string;
  line4: string;
  line5: string;
  line6: string;
  line7: string;
  line8: string;
  line9: string;
}

const optKo = <T extends string>(list: CodeOption<T>[], code: T): string => list.find(x => x.code === code)?.ko || code;

/** 9줄 전문을 표준 약호와 한글 설명을 함께 만든다 */
export function formatMedevacLines(s: MedevacState, ctx: MedevacFormatContext = {}): MedevacLines {
  const p = s.pickup;
  const coord = p
    ? `${ctx.mgrs ? `MGRS ${ctx.mgrs} · ` : ''}WGS84 ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`
    : '미지정';
  const radio = s.radio.trim() || '미입력';
  const counts = URGENCY.map(u => `${u.code}-${Math.max(0, Math.round(Number(s.urgency[u.code]) || 0))}`).join(' ');
  const active = URGENCY.filter(u => (s.urgency[u.code] || 0) > 0)
    .map(u => `${u.ko} ${Math.max(0, Math.round(s.urgency[u.code]))}명`).join(' · ');
  const total = totalPatients(s);
  const line3 = `${counts}${active ? ` (${active})` : ''}${total === 0 ? ' — 환자 없음' : ''}`;
  const line5 = `L-${Math.max(0, Math.round(s.litter || 0))} A-${Math.max(0, Math.round(s.ambulatory || 0))} (들것 ${Math.max(0, Math.round(s.litter || 0))} · 도보 ${Math.max(0, Math.round(s.ambulatory || 0))})`;
  return {
    line1: coord,
    line2: radio,
    line3,
    line4: `${s.equipment} (${optKo(EQUIPMENT, s.equipment)})`,
    line5,
    line6: `${s.security} (${optKo(SECURITY, s.security)})`,
    line7: `${s.marking} (${optKo(MARKING, s.marking)})`,
    line8: s.nationality.trim() || '미입력',
    line9: s.remarks.trim() || '특이사항 없음',
  };
}

/** 무전으로 읽을 수 있는 9줄 전문 텍스트 */
export function formatMedevacText(s: MedevacState, ctx: MedevacFormatContext = {}): string {
  const l = formatMedevacLines(s, ctx);
  return [
    '9-LINE MEDEVAC',
    `1. 픽업: ${l.line1}`,
    `2. 무선: ${l.line2}`,
    `3. 환자: ${l.line3}`,
    `4. 장비: ${l.line4}`,
    `5. 유형: ${l.line5}`,
    `6. 보안: ${l.line6}`,
    `7. 표시: ${l.line7}`,
    `8. 국적/신분: ${l.line8}`,
    `9. NBC·지형: ${l.line9}`,
  ].join('\n');
}

/** 전송 전 확인이 필요한 빠진 항목·불일치 */
export function medevacIssues(s: MedevacState): string[] {
  const out: string[] = [];
  if (!s.pickup || !Number.isFinite(s.pickup.lat) || !Number.isFinite(s.pickup.lon)) out.push('L1 픽업 좌표가 지정되지 않았습니다');
  if (!s.radio.trim()) out.push('L2 무선 주파수/호출부호가 비어 있습니다');
  const total = totalPatients(s);
  if (total === 0) out.push('L3 환자 수가 0명입니다');
  const types = patientTypeTotal(s);
  if (total > 0 && types !== total) out.push(`L3 환자 수(${total})와 L5 들것+도보(${types})가 다릅니다`);
  return out;
}

export type MedevacRequestData = {
  geom: { type: 'Point'; coordinates: [number, number] };
  type: 'medevac';
  priority: MedevacPriority;
  fields: Record<string, string>;
  note: string;
  label: string;
  medevac: {
    urgency: Record<MedevacUrgency, number>;
    equipment: MedevacEquip;
    litter: number;
    ambulatory: number;
    security: MedevacSecurity;
    marking: MedevacMarking;
    nationality: string;
    remarks: string;
    radio: string;
    pickup: LatLon;
    mgrs?: string;
    line1: string;
  };
  mission_id?: string;
  mission_title?: string;
  target_id?: string;
  target_name?: string;
};

/** 기존 공유 객체(request) 스키마와 호환되는 9-Line 요청 데이터. 픽업지가 없으면 null */
export function medevacRequestData(s: MedevacState, ctx: MedevacFormatContext = {}): MedevacRequestData | null {
  const p = s.pickup;
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return null;
  const l = formatMedevacLines(s, ctx);
  const priority = medevacPriority(s);
  return {
    geom: { type: 'Point', coordinates: [p.lon, p.lat] },
    type: 'medevac',
    priority,
    fields: { l2: l.line2, l3: l.line3, l4: l.line4, l5: l.line5, l6: l.line6, l7: l.line7, l8: l.line8, l9: l.line9 },
    note: formatMedevacText(s, ctx),
    label: `의무후송 9-LINE · ${PRIORITY_KO[priority]}`,
    medevac: {
      urgency: { ...s.urgency }, equipment: s.equipment, litter: Math.max(0, Math.round(s.litter || 0)),
      ambulatory: Math.max(0, Math.round(s.ambulatory || 0)), security: s.security, marking: s.marking,
      nationality: s.nationality.trim(), remarks: s.remarks.trim(), radio: s.radio.trim(),
      pickup: { lat: p.lat, lon: p.lon }, ...(ctx.mgrs ? { mgrs: ctx.mgrs } : {}), line1: l.line1,
    },
    ...(ctx.mission ? { mission_id: ctx.mission.id, mission_title: ctx.mission.title } : {}),
  };
}

export type HlzMarkerData = {
  geom: { type: 'Point'; coordinates: [number, number] };
  icon: 'lz';
  color: string;
  label: string;
  note: string;
  hlz?: { grade: string; slopeDeg: number | null; spreadM: number | null; approachDeg: number | null };
};

export type HlzSummary = Pick<HlzAssessment, 'grade' | 'gradeKo' | 'slopeDeg' | 'spreadM' | 'approachDeg'> & { sampleCount?: number; validCount?: number; fallback?: boolean };

const HLZ_MARKER_COLOR: Record<string, string> = { good: '#2fd36b', caution: '#f5b94a', unsuitable: '#ff4040', unknown: '#94a3b8' };

/** 9-Line 전송 시 함께 자동 생성하는 HLZ 착륙지 마커(marker) 데이터 */
export function hlzMarkerData(pickup: LatLon, opts: { label?: string; mgrs?: string; assessment?: HlzSummary | null } = {}): HlzMarkerData {
  const a = opts.assessment || null;
  const grade = a?.grade || 'unknown';
  const color = HLZ_MARKER_COLOR[grade] || HLZ_MARKER_COLOR.unknown;
  const slope = a && a.slopeDeg != null ? a.slopeDeg : null;
  const approach = a && a.approachDeg != null ? String(Math.round(a.approachDeg) % 360).padStart(3, '0') : null;
  const label = (opts.label || `HLZ · ${a?.gradeKo || '경사도 미확인'}`).slice(0, 40);
  const detail = slope != null
    ? `HLZ 착륙지 · 최대경사 ${slope.toFixed(1)}° (${a?.gradeKo || ''}) · 고도편차 ${a?.spreadM != null ? `${a.spreadM.toFixed(1)}m` : '-'} · 진입 ${approach ? `${approach}°` : '제약 없음'}`
    : 'HLZ 착륙지 · 경사도 미확인';
  return {
    geom: { type: 'Point', coordinates: [pickup.lon, pickup.lat] },
    icon: 'lz',
    color,
    label,
    note: `${detail}${opts.mgrs ? ` · MGRS ${opts.mgrs}` : ''}`,
    ...(a ? { hlz: { grade, slopeDeg: a.slopeDeg, spreadM: a.spreadM, approachDeg: a.approachDeg } } : {}),
  };
}
