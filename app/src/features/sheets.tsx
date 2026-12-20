import { Fragment, useMemo, useRef, useState } from 'react';
import { useFileUrl } from '../core/api';
import { optimizeImageFile } from '../core/media';
import { useTac } from '../core/tactical';
import { bearingDeg, distanceNm, distKm, fmtNm, mgrs, pad3 } from '../geo';
import { ECHELONS, LAND_IDS } from '../map/land';
import { AREA_KINDS, LINE_KINDS, MARKERS, areaKind, lineKind, markerSvg } from '../map/marks';
import type { LngLat } from '../map/MapView';
import { svgUri, symbolDef } from '../map/ntds';
import { DIRECTIONS, isOwnShip, MOVING_ACTIVITY, SPEED_UNIT_KO, STATUS, statusOf, targetLabel, TYPE_KO, type Geom, type SharedObject, type Target } from '../types';
import { Field, Seg, Sheet } from '../ui/Sheet';
import { AffiliationSeg, EchelonSelect, SymbolGlyph, SymbolPicker } from './SymbolPicker';
import { OPS_STAGE, cffStage, isCffMarker, nextOpsStage, withCffStage } from './opsFlow';

export type DraftKind = 'marker' | 'contact' | 'line' | 'area';
export interface Draft { kind: DraftKind; geom: Geom; id?: string; data?: SharedObject['data']; scope?: 'all' | 'unit' }

const KIND_TITLE: Record<DraftKind, string> = { marker: '마커', contact: '접촉 보고 (SALUTE)', line: '선', area: '구역' };
export const ACTIVITY = ['이동', '정지', '방어', '공격', '정찰', '집결', '철수', '불명'];

export const geomCenter = (g: Geom): LngLat => g.type === 'Point' ? g.coordinates
  : g.type === 'LineString' ? g.coordinates[0] : g.coordinates[0][0];

function where(g: Geom) {
  const [lon, lat] = geomCenter(g);
  return `MGRS ${mgrs(lat, lon, 5)}`;
}

/**
 * 단말이 지도에 만든 표적(접촉 보고·마커)의 이름: 피아 + 부호(보병·전차·대전차 …) + 규모, 마커는 종류.
 * 직접 붙인 이름(label)이 있으면 뒤에 붙인다. TN 은 서버가 매기며(M0001…) 앞에 따로 보인다.
 */
/** 표적에 걸린 공유 객체인가: target_id 로 이어졌거나, 표적 0.8km 안의 접촉 보고 */
export function isTargetReport(o: SharedObject, t: Target): boolean {
  if (o.data?.target_id === t.id) return true;
  const g = o.data?.geom;
  return o.kind === 'contact' && g?.type === 'Point' && distKm(g.coordinates[1], g.coordinates[0], t.latitude, t.longitude) <= 0.8;
}

export function madeTargetName(o: SharedObject): string {
  const d = o.data;
  const kind = o.kind === 'contact'
    ? [STATUS[String(d.affiliation)]?.ko, symbolDef(String(d.symbol || ''))?.name || '접촉',
      d.echelon ? ECHELONS.find(e => e.id === d.echelon)?.ko : ''].filter(Boolean).join(' ')
    : MARKERS.find(m => m.id === d.icon)?.ko || '마커';
  const label = String(d.label || '').trim();
  return label && label !== kind ? `${kind} · ${label}` : kind;
}

function ScopeSeg({ value, onChange }: { value: 'all' | 'unit'; onChange(v: 'all' | 'unit'): void }) {
  return <Seg value={value} onChange={onChange} options={[{ v: 'all', label: '전체 공유' }, { v: 'unit', label: '내 계통만' }]} />;
}

/** 마커·접촉 보고·선·구역 만들기와 고치기 */
export function ObjectSheet({ draft, onClose }: { draft: Draft; onClose(): void }) {
  const tac = useTac();
  const d = draft.data || {};
  const [label, setLabel] = useState(String(d.label || ''));
  const [note, setNote] = useState(String(d.note || ''));
  const [icon, setIcon] = useState(String(d.icon || (draft.kind === 'marker' ? 'rp' : draft.kind === 'line' ? 'phase' : 'obj')));
  const [scope, setScope] = useState<'all' | 'unit'>(draft.scope || 'all');
  const [opacity, setOpacity] = useState(Math.round((Number(d.opacity) || 1) * 100));
  // 접촉 보고
  const [aff, setAff] = useState(String(d.affiliation || 'enemy'));
  const [symbol, setSymbol] = useState(String(d.symbol || 'inf'));
  const [echelon, setEchelon] = useState(String(d.echelon || ''));
  const [count, setCount] = useState(d.count ? String(d.count) : '');
  // 이동·공격 중일 때: 이동 방향(8방위)·속도. 단위 기본값은 지상 부호면 km/h, 아니면(해상) 노트
  const [heading, setHeading] = useState<number | null>(d.heading != null ? Number(d.heading) : null);
  const [speed, setSpeed] = useState(d.speed ? String(d.speed) : '');
  const [speedUnit, setSpeedUnit] = useState(String(d.speed_unit || (LAND_IDS.has(String(d.symbol || 'inf')) ? 'kmh' : 'kn')));
  const [activity, setActivity] = useState(String(d.activity || '이동'));
  const [equipment, setEquipment] = useState(String(d.equipment || ''));
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const preview = useFileUrl(tac.token, file ? null : d.file?.url);
  const localPreview = file ? URL.createObjectURL(file) : null;

  const handleFileChange = async (selected: File | null) => {
    if (!selected) {
      setFile(null);
      return;
    }
    if (selected.type.startsWith('image/')) {
      try {
        const optimized = await optimizeImageFile(selected);
        setFile(optimized);
      } catch {
        setFile(selected);
      }
    } else {
      setFile(selected);
    }
  };

  const submit = () => {
    const data: SharedObject['data'] = { geom: draft.geom, label: label.trim() || undefined, note: note.trim() || undefined,
      opacity: opacity < 100 ? opacity / 100 : undefined };
    if (draft.kind === 'contact') {
      Object.assign(data, {
        affiliation: aff, symbol, echelon: LAND_IDS.has(symbol) && echelon ? echelon : undefined,
        count: count ? Math.max(1, Math.min(9999, Number(count) || 1)) : undefined, activity, equipment: equipment.trim() || undefined,
        observed_at: d.observed_at || new Date().toISOString(),
        // 이동 중이 아니면 방향·속도를 지운다 (정지한 표적에 낡은 속도벡터가 남지 않게)
        ...(MOVING_ACTIVITY.includes(activity) && heading != null && Number(speed) > 0
          ? { heading, speed: Number(speed), speed_unit: speedUnit } : { heading: undefined, speed: undefined, speed_unit: undefined }),
        file: file ? undefined : d.file,
        // ATHENA 표적에 연결된 현장 보고는 고쳐도 연결을 잃지 않게 그대로 둔다
        target_id: d.target_id, target_name: d.target_name, track: d.track,
      });
    } else {
      data.icon = icon;
      if (d.circle) data.circle = d.circle; // 원형 구역: 중심·반경 (면적·반경 라벨)
    }
    tac.put(draft.kind, data, {
      id: draft.id, scope,
      file: file ? { blob: file, name: file.name || `photo${file.type.includes('video') ? '.mp4' : '.jpg'}` } : undefined,
    });
    tac.toast(tac.link.online ? `${KIND_TITLE[draft.kind].split(' ')[0]} 공유` : '통신 두절 · 보낼 함에 저장, 연결되면 보냅니다', tac.link.online ? 'ok' : 'warn');
    onClose();
  };

  return (
    <Sheet eyebrow={draft.id ? '고치기' : '팀 공유'} title={KIND_TITLE[draft.kind]} onClose={onClose}
      footer={<><button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" onClick={submit}>{draft.id ? '저장' : '공유'}</button></>}>
      <div className="where mono">{where(draft.geom)}{draft.geom.type !== 'Point' && ` · 점 ${draft.geom.type === 'LineString' ? draft.geom.coordinates.length : draft.geom.coordinates[0].length - 1}개`}</div>

      {draft.kind === 'contact' && (
        <>
          <Field label="피아 (S·U)"><AffiliationSeg value={aff} onChange={setAff} /></Field>
          <Field label="부호 · 부대 (U)"><SymbolPicker value={symbol} status={aff} echelon={echelon} onChange={setSymbol} /></Field>
          <div className="fld-row">
            {LAND_IDS.has(symbol) && <Field label="규모 (제대)"><EchelonSelect value={echelon} onChange={setEchelon} /></Field>}
            <Field label="인원·수량"><input className="fld-input mono" inputMode="numeric" value={count} onChange={e => setCount(e.target.value.replace(/\D/g, ''))} placeholder="예: 12" /></Field>
          </div>
          <Field label="활동 (A)">
            <div className="chips-pick">{ACTIVITY.map(a => <button key={a} type="button" className={activity === a ? 'on' : ''} onClick={() => setActivity(a)}>{a}</button>)}</div>
          </Field>
          {MOVING_ACTIVITY.includes(activity) && (
            <>
              <Field label="이동 방향" hint="표적이 향하는 쪽 · 다시 누르면 해제">
                <div className="chips-pick dir-pick">{DIRECTIONS.map(x => (
                  <button key={x.deg} type="button" className={heading === x.deg ? 'on' : ''} onClick={() => setHeading(heading === x.deg ? null : x.deg)}>
                    <span className="dir-arrow" style={{ transform: `rotate(${x.deg}deg)` }}>↑</span>{x.ko}
                  </button>
                ))}</div>
              </Field>
              <Field label="속도">
                <div className="speed-row">
                  <input className="fld-input mono" inputMode="decimal" value={speed} placeholder="예: 5"
                    onChange={e => setSpeed(e.target.value.replace(/[^\d.]/g, ''))} />
                  <Seg value={speedUnit} onChange={setSpeedUnit} options={Object.entries(SPEED_UNIT_KO).map(([v, label]) => ({ v, label }))} />
                </div>
              </Field>
            </>
          )}
          <Field label="장비 (E)"><input className="fld-input" value={equipment} onChange={e => setEquipment(e.target.value)} placeholder="예: 소화기, RPG-7, 고무보트 2척" /></Field>
          <Field label="사진·동영상">
            <input ref={fileInput} type="file" accept="image/*,video/*" capture="environment" hidden
              onChange={e => handleFileChange(e.target.files?.[0] || null)} />
            <div className="attach">
              {(localPreview || preview) && (file?.type.startsWith('video') || d.file?.mime?.startsWith('video')
                ? <video src={localPreview || preview || undefined} controls playsInline />
                : <img src={localPreview || preview || undefined} alt="첨부 사진" />)}
              <button type="button" className="btn" onClick={() => fileInput.current?.click()}>{file || d.file ? '다시 찍기' : '촬영·선택'}</button>
            </div>
          </Field>
        </>
      )}

      {draft.kind === 'marker' && (
        <Field label="종류">
          <div className="icon-grid">
            {MARKERS.map(m => (
              <button key={m.id} type="button" className={icon === m.id ? 'on' : ''} onClick={() => setIcon(m.id)}>
                <img src={svgUri(markerSvg(m.id, 64))} width={30} height={30} alt="" /><span>{m.ko}</span>
              </button>
            ))}
          </div>
        </Field>
      )}
      {draft.kind === 'line' && (
        <Field label="종류">
          <div className="chips-pick">{LINE_KINDS.map(k => <button key={k.id} type="button" className={icon === k.id ? 'on' : ''} style={{ ['--c' as string]: k.color }} onClick={() => setIcon(k.id)}><i />{k.ko}</button>)}</div>
        </Field>
      )}
      {draft.kind === 'area' && (
        <Field label="종류">
          <div className="chips-pick">{AREA_KINDS.map(k => <button key={k.id} type="button" className={icon === k.id ? 'on' : ''} style={{ ['--c' as string]: k.color }} onClick={() => setIcon(k.id)}><i />{k.ko}</button>)}</div>
        </Field>
      )}

      <Field label="이름"><input className="fld-input" value={label} maxLength={24} onChange={e => setLabel(e.target.value)}
        placeholder={draft.kind === 'contact' ? '예: 적 소총분대' : draft.kind === 'line' ? '예: PL 독수리' : draft.kind === 'area' ? '예: 목표 A' : '예: 집결지 1'} /></Field>
      <Field label="메모"><textarea className="fld-input" rows={2} value={note} maxLength={400} onChange={e => setNote(e.target.value)} /></Field>
      <Field label={`투명도 · 불투명 ${opacity}%`} hint="지도에서 표적·도형이 비쳐 보이는 정도 (모든 단말에 같게 보입니다)">
        <input type="range" className="fld-range" min={10} max={100} step={5} value={opacity} onChange={e => setOpacity(Number(e.target.value))} />
      </Field>
      <Field label="공유 범위" hint="내 계통만: 상위·하위 제대만 보고 형제 제대는 못 봅니다"><ScopeSeg value={scope} onChange={setScope} /></Field>
    </Sheet>
  );
}

/* ───────── 지원·후송 요청 ───────── */

type ReqType = 'medevac' | 'qrf' | 'isr' | 'fires' | 'cas' | 'resupply';
export const REQ_KO: Record<ReqType, string> = {
  medevac: '의무후송 (9-Line)', qrf: '병력 증원', isr: '정찰·감시', fires: '화력 지원', cas: '근접항공지원', resupply: '재보급',
};
const PRIORITY = [
  { v: 'urgent', label: '긴급' }, { v: 'priority', label: '우선' }, { v: 'routine', label: '통상' },
] as const;
export const PRIORITY_KO: Record<string, string> = { urgent: '긴급', priority: '우선', routine: '통상' };

/* 수단(기체·포대 이름)은 부대마다 달라 목록을 지어내지 않고 적게 한다 */
interface FieldDef { key: string; label: string; options?: string[]; placeholder?: string }
const REQ_FIELDS: Record<ReqType, FieldDef[]> = {
  medevac: [
    { key: 'l2', label: 'L2 주파수·호출부호', placeholder: '예: 전술망 / 독수리' },
    { key: 'l3', label: 'L3 환자 수·우선순위', placeholder: '예: 긴급 1, 우선 2' },
    { key: 'l4', label: 'L4 특수장비', options: ['없음', '호이스트', '들것 추출장비', '인공호흡기'] },
    { key: 'l5', label: 'L5 들것·보행 환자', placeholder: '예: 들것 1, 보행 2' },
    { key: 'l6', label: 'L6 픽업지 보안', options: ['적 없음', '적 가능성', '적 있음 (주의 접근)', '적 있음 (무장 호송 필요)'] },
    { key: 'l7', label: 'L7 지점 표시', options: ['패널', '연막', '섬광', '없음', '기타'] },
    { key: 'l8', label: 'L8 환자 신분', options: ['아군 군인', '아군 민간인', '비아군 군인', '비아군 민간인', '포로'] },
    { key: 'l9', label: 'L9 지형·장애물', placeholder: '예: 해안 모래사장, 북쪽 전선 있음' },
  ],
  qrf: [
    { key: 'size', label: '규모', options: ['1개 분대', '1개 소대', '1개 중대'] },
    { key: 'task', label: '임무', options: ['교전 증원', '수색', '경계', '구출'] },
    { key: 'method', label: '투입', options: ['차량', '헬기', '고속정', '도보'] },
  ],
  isr: [
    { key: 'asset', label: '요청 수단', placeholder: '예: 무인기, 해상초계기 (비우면 상급 부대 판단)' },
    { key: 'task', label: '임무 형태', options: ['표적 식별·추적', '구역 감시', '지점 정찰', '피해평가 (BDA)'] },
    { key: 'duration', label: '감시 시간', options: ['30분', '1시간', '2시간', '임무 종료 시까지'] },
  ],
  fires: [
    { key: 'asset', label: '요청 수단', placeholder: '예: 함포, 해안포 (비우면 상급 부대 판단)' },
    { key: 'effect', label: '효과', options: ['제압', '무력화', '파괴', '조명', '연막'] },
    { key: 'danger', label: '아군 근접', options: ['안전 (5km 이상)', '경계 (2~5km)', '근접 위험 (1km 이내)'] },
  ],
  cas: [
    { key: 'asset', label: '요청 수단', placeholder: '비우면 상급 부대 판단' },
    { key: 'target', label: '표적 묘사', placeholder: '예: 적 고속정 2척, 해안 거점' },
    { key: 'mark', label: '표적 지시', options: ['GPS 좌표', '레이저', '적외선(IR)', '연막'] },
  ],
  resupply: [
    { key: 'class', label: '품목', options: ['탄약', '식수·식량', '의무물자', '배터리·통신', '연료'] },
    { key: 'qty', label: '수량', placeholder: '예: 5.56mm 2,000발' },
    { key: 'method', label: '방법', options: ['차량', '공중투하', '헬기', '해상'] },
  ],
};

type Where = 'target' | 'point' | 'me';

/**
 * 지원·후송 요청. 공유 객체(request)로 올라가 상위 지휘자가 접수·승인한다.
 * 위치는 표적 · 지정 지점(지도를 길게 누른 곳) · 내 위치 중 하나.
 */
/**
 * 표적 고르기 목록: TN 만이 아니라 어떤 표적인지(이름·함형, 피아·종류·속력)와 기준 위치(내 GPS, 없으면 자함)에서의 거리·방위.
 * 드롭다운은 글자 한 줄뿐이라 정보를 담기 어려워 카드 목록으로 그린다.
 */
function TargetPick({ targets, selected, onPick, from, fromLabel }: {
  targets: Target[]; selected: string; onPick(id: string): void; from: LngLat | null; fromLabel: string;
}) {
  const dist = (t: Target) => {
    if (!from) return '';
    const km = distKm(from[1], from[0], t.latitude, t.longitude);
    const brg = pad3(bearingDeg(from[1], from[0], t.latitude, t.longitude));
    return `${km < 1 ? `${Math.round(km * 1000)}m` : `${km.toFixed(km < 10 ? 1 : 0)}km`} ${brg}°`;
  };
  return (
    <div className="tgt-pick" role="listbox" aria-label="요청할 표적">
      {from && <div className="tgt-pick-head muted small">거리·방위는 {fromLabel} 기준</div>}
      {targets.map(t => {
        const st = statusOf(t);
        const name = t.name && t.name !== t.tn ? t.name : '';
        const cls = t.ship_class && !name.includes(t.ship_class) ? t.ship_class : '';
        const facts = [st.ko, TYPE_KO[t.type || ''] || '', t.speed != null && t.speed > 0.5 ? `${Math.round(t.speed)}kn` : '정지'].filter(Boolean).join(' · ');
        return (
          <button key={t.id} type="button" role="option" aria-selected={selected === t.id}
            className={`tgt-row ${selected === t.id ? 'on' : ''}`} onClick={() => onPick(t.id)}>
            <i className="tgt-dot" style={{ background: st.color }} />
            <span className="tgt-main">
              <span className="tgt-title"><b className="mono">{targetLabel(t)}</b>{name && <span>{name}</span>}{cls && <em>{cls}</em>}</span>
              <small>{facts}</small>
            </span>
            <span className="tgt-dist mono">{dist(t)}</span>
          </button>
        );
      })}
    </div>
  );
}

export function RequestSheet({ at, target, initial = 'isr', mission, onClose }: {
  at: LngLat | null;
  target?: Target | null;
  initial?: ReqType;
  /** 이 임무의 협조·지원 요청으로 올린다 (임무 화면에 요청·승인 상태가 모인다) */
  mission?: { id: string; title: string };
  onClose(): void;
}) {
  const tac = useTac();
  const [type, setType] = useState<ReqType>(initial);

  const ownShip = Object.values(tac.targets).find(isOwnShip);
  const myRef: LngLat | null = tac.geo.fix ? [tac.geo.fix.lon, tac.geo.fix.lat]
    : ownShip ? [ownShip.longitude, ownShip.latitude] : null;

  const targets = useMemo(() => {
    const list = Object.values(tac.targets).filter(t => !isOwnShip(t));
    const prio = (s?: string) => (s === 'enemy' ? 0 : s === 'unidentified' ? 1 : 2);
    return list.sort((a, b) => prio(a.status) - prio(b.status)
      || (myRef ? distKm(myRef[1], myRef[0], a.latitude, a.longitude) - distKm(myRef[1], myRef[0], b.latitude, b.longitude) : 0));
  }, [tac.targets, myRef]);

  const [where, setWhere] = useState<Where>(target ? 'target' : at ? 'point' : 'me');
  const [targetId, setTargetId] = useState<string>(target?.id || targets[0]?.id || '');
  const tgt = where === 'target' ? targets.find(t => t.id === targetId) || target || null : null;
  const loc: LngLat | null = where === 'target' ? (tgt ? [tgt.longitude, tgt.latitude] : null) : where === 'point' ? at : myRef;

  const [priority, setPriority] = useState<string>(initial === 'medevac' ? 'urgent' : 'priority');
  const [fields, setFields] = useState<Record<string, string>>({ l2: tac.session.user.callsign || '' });
  const [note, setNote] = useState('');

  const range = loc && myRef ? `${distKm(myRef[1], myRef[0], loc[1], loc[0]).toFixed(1)}km · ${Math.round(bearingDeg(myRef[1], myRef[0], loc[1], loc[0]))}°` : '';

  const submit = () => {
    if (!loc) return;
    const filled: Record<string, string> = {};
    for (const f of REQ_FIELDS[type]) {
      const v = (fields[f.key] ?? f.options?.[0] ?? '').trim();
      if (v) filled[f.key] = v;
    }
    tac.put('request', {
      geom: { type: 'Point', coordinates: loc },
      type,
      priority,
      fields: filled,
      note: note.trim() || undefined,
      label: `${REQ_KO[type].split(' ')[0]} · ${PRIORITY_KO[priority]}`,
      target_id: tgt?.id,
      target_name: tgt ? targetLabel(tgt) : undefined,
      mission_id: mission?.id,
      mission_title: mission?.title,
    }, { label: REQ_KO[type] });
    tac.toast(tac.link.online ? `${REQ_KO[type]} 요청 전송` : '통신 두절 · 보낼 함에 저장', tac.link.online ? 'ok' : 'warn');
    onClose();
  };

  const whereOptions: { v: Where; label: string }[] = [
    ...(targets.length || target ? [{ v: 'target' as Where, label: '표적' }] : []),
    ...(at ? [{ v: 'point' as Where, label: '지정 지점' }] : []),
    ...(myRef ? [{ v: 'me' as Where, label: tac.geo.fix ? '내 위치' : '자함' }] : []),
  ];

  return (
    <Sheet eyebrow={mission ? `임무 지원 요청 · ${mission.title.slice(0, 20)}` : '요청'} title={REQ_KO[type]} tone={type === 'medevac' ? 'danger' : undefined} onClose={onClose} wide
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className={`btn ${type === 'medevac' ? 'btn-danger' : 'btn-primary'}`} disabled={!loc} onClick={submit}>요청 전송</button>
      </>}>
      <div className="chips-pick">
        {(Object.keys(REQ_KO) as ReqType[]).map(k => (
          <button key={k} type="button" className={type === k ? 'on' : ''} onClick={() => setType(k)}>{REQ_KO[k].split(' ')[0]}</button>
        ))}
      </div>

      <Field label={type === 'medevac' ? 'L1 픽업 지점' : '위치'}>
        {whereOptions.length > 1 && <Seg<Where> value={where} onChange={setWhere} options={whereOptions} />}
        {where === 'target' && (
          <TargetPick targets={targets} selected={tgt?.id || ''} onPick={setTargetId} from={myRef} fromLabel={tac.geo.fix ? '내 위치' : '자함'} />
        )}
        <div className="where mono">
          {loc ? `MGRS ${mgrs(loc[1], loc[0], 5)}${range ? ` · ${range}` : ''}` : '위치 없음 — 지도를 길게 눌러 그 지점에서 요청하세요'}
        </div>
      </Field>

      <Field label="우선순위">
        <Seg value={priority} onChange={setPriority}
          options={PRIORITY.map(p => ({ v: p.v, label: p.label, tone: p.v === 'urgent' ? 'danger' : '' }))} />
      </Field>

      <div className="fld-grid">
        {REQ_FIELDS[type].map(f => (
          <Field key={f.key} label={f.label}>
            {f.options ? (
              <select className="fld-input" value={fields[f.key] ?? f.options[0]} onChange={e => setFields(s => ({ ...s, [f.key]: e.target.value }))}>
                {f.options.map(o => <option key={o}>{o}</option>)}
              </select>
            ) : (
              <input className="fld-input" value={fields[f.key] ?? ''} placeholder={f.placeholder}
                onChange={e => setFields(s => ({ ...s, [f.key]: e.target.value }))} />
            )}
          </Field>
        ))}
      </div>

      <Field label="추가 사항">
        <textarea className="fld-input" rows={2} value={note} placeholder="특이사항 또는 추가 지침" maxLength={400}
          onChange={e => setNote(e.target.value)} />
      </Field>
    </Sheet>
  );
}

/* ───────── 객체 상세 ───────── */

export const REQ_STATE: Record<string, { ko: string; tone: string }> = {
  sent: { ko: '전송됨', tone: 'order' }, ack: { ko: '접수', tone: 'next' }, approved: { ko: '승인', tone: 'live' },
  denied: { ko: '거부', tone: 'off' }, done: { ko: '완료', tone: 'done' }, cancelled: { ko: '취소', tone: 'off' },
};

function fieldLabel(type: string, key: string) {
  return REQ_FIELDS[type as ReqType]?.find(f => f.key === key)?.label || key;
}

export function hhmm(iso?: string) {
  if (!iso) return '--';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
}

export function ObjectDetail({ id, onClose, onEdit, onGuide, onFocus, onTask }: {
  id: string; onClose(): void; onEdit(d: Draft): void; onGuide(id: string): void; onFocus(id: string): void;
  /** 이 표적(접촉 보고·마커)으로 임무 등록 */
  onTask?(id: string): void;
}) {
  const tac = useTac();
  const o = tac.objects[id];
  const fileUrl = useFileUrl(tac.token, o?.data.file?.url);
  if (!o) return null;
  const d = o.data;
  const mine = o.author_id === tac.session.user.id;
  const editable = tac.canEdit(o) && ['marker', 'contact', 'line', 'area'].includes(o.kind);
  const acked = d.acks?.some(a => a.user_id === tac.session.user.id);
  const fix = tac.geo.fix;
  const c = d.geom ? geomCenter(d.geom) : null;
  const dist = fix && c ? distanceNm(fix.lat, fix.lon, c[1], c[0]) : null;
  const st = REQ_STATE[String(d.status)] || null;
  const commander = tac.canCommand(o.unit_id) && (!mine || tac.session.user.role === 'admin');
  const title = o.kind === 'contact'
    ? `${STATUS[String(d.affiliation)]?.ko || ''} ${symbolDef(String(d.symbol))?.name || '접촉'}${d.echelon ? ` ${ECHELONS.find(e => e.id === d.echelon)?.ko || ''}` : ''}`
    : o.kind === 'request' ? REQ_KO[d.type as ReqType] || '요청'
      : o.kind === 'sos' ? `비상 · ${o.callsign || o.author_name}`
        : o.kind === 'marker' ? (d.label || MARKERS.find(m => m.id === d.icon)?.ko || '마커')
          : o.kind === 'line' ? (d.label || lineKind(String(d.icon)).ko) : (d.label || areaKind(String(d.icon)).ko);

  const handleDelete = () => {
    if (window.confirm('이 표적(객체)을 삭제하시겠습니까?')) {
      tac.del(id);
      tac.toast('표적이 삭제되었습니다', 'ok');
      onClose();
    }
  };

  return (
    <Sheet eyebrow={`${o.callsign || o.author_name} · ${hhmm(o.created_at)}${o.data.relay ? ` · ${o.data.relay.name} 중계` : ''}${o.pending ? ' · 전송 대기' : ''}`}
      title={<span className="obj-title">{o.kind === 'contact' && <SymbolGlyph symbol={String(d.symbol)} status={String(d.affiliation)} echelon={d.echelon} size={28} />}{title}</span>}
      tone={o.kind === 'sos' || (o.kind === 'request' && d.type === 'medevac') ? 'danger' : undefined}
      onClose={onClose}>
      <div className="where mono">
        {c ? `MGRS ${mgrs(c[1], c[0], 5)}` : ''}{dist != null ? ` · ${fmtNm(dist)}` : ''}
        {o.scope === 'unit' && <span className="chip">계통 한정</span>}
      </div>
      {(o.kind === 'contact' || o.kind === 'marker') && (
        <div className="mono"><b>TN {d.tn ? String(d.tn) : '부여 대기'}</b> · {madeTargetName(o)}</div>
      )}
      {st && <div className={`req-state ${st.tone}`}>{st.ko}{d.priority ? ` · ${PRIORITY_KO[String(d.priority)]}` : ''}</div>}
      {isCffMarker(o) && (() => {
        const stage = cffStage(o);
        const s = OPS_STAGE[stage];
        const next = nextOpsStage(stage);
        return (
          <div className="ops-detail-row">
            <span className="ops-label">요청 단계</span>
            <span className={`ops-badge ${s.tone}`}>{s.ko}</span>
            {tac.canEdit(o) && next && (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => {
                tac.put('marker', withCffStage(o, next), { id, scope: o.scope, label: `화력요청 ${OPS_STAGE[next].ko}` });
                tac.toast(`화력요청(CFF) ${OPS_STAGE[next].ko}`, 'ok');
              }}>다음 단계 · {OPS_STAGE[next].ko}</button>
            )}
          </div>
        );
      })()}
      {!!d.mission_title && <div className="muted">임무 · {String(d.mission_title)}</div>}

      {o.kind === 'contact' && (
        <dl className="kv">
          {d.count != null && <><dt>규모</dt><dd>{String(d.count)}</dd></>}
          {!!d.activity && <><dt>활동</dt><dd>{String(d.activity)}</dd></>}
          {!!d.equipment && <><dt>장비</dt><dd>{String(d.equipment)}</dd></>}
          {!!d.observed_at && <><dt>관측</dt><dd className="mono">{hhmm(String(d.observed_at))}</dd></>}
        </dl>
      )}
      {o.kind === 'request' && d.fields && (
        <dl className="kv">{Object.entries(d.fields).filter(([, v]) => v).map(([k, v]) => <Fragment key={k}><dt>{fieldLabel(String(d.type), k)}</dt><dd>{v}</dd></Fragment>)}</dl>
      )}
      {d.note && <p className="obj-note">{d.note}</p>}
      {d.file && (fileUrl
        ? (d.file.mime?.startsWith('video') ? <video className="obj-media" src={fileUrl} controls playsInline /> : <img className="obj-media" src={fileUrl} alt="첨부" />)
        : <div className="muted small">첨부 받는 중…</div>)}
      {!!d.log?.length && (
        <ul className="log">{d.log.slice().reverse().map((l, i) => (
          <li key={i}><span className="mono muted">{hhmm(l.at)}</span><span className={`log-state ${REQ_STATE[l.status]?.tone || ''}`}>{REQ_STATE[l.status]?.ko || l.status}</span><span>{l.by}{l.note ? ` — ${l.note}` : ''}</span></li>
        ))}</ul>
      )}
      {['contact', 'sos', 'request'].includes(o.kind) && (
        <div className="acks"><span className="muted">수신 확인 {d.acks?.length || 0}</span>{d.acks?.map(a => <span key={a.user_id} className="chip ok">{a.callsign}</span>)}</div>
      )}

      <div className="sheet-actions">
        {onTask && (o.kind === 'contact' || o.kind === 'marker') && d.geom?.type === 'Point' && (
          <button type="button" className="btn btn-primary" onClick={() => onTask(id)}>임무 등록</button>
        )}
        {c && <button type="button" className="btn" onClick={() => onFocus(id)}>지도에서 보기</button>}
        {c && <button type="button" className="btn" onClick={() => { onGuide(id); onClose(); }}>유도선</button>}
        {['contact', 'sos', 'request'].includes(o.kind) && !mine && (
          <button type="button" className={`btn ${acked ? 'btn-on' : 'btn-primary'}`} disabled={acked} onClick={() => tac.ack(id)}>{acked ? '수신 확인함' : '수신 확인'}</button>
        )}
        {o.kind === 'request' && commander && !['done', 'cancelled', 'denied'].includes(String(d.status)) && (
          <>
            {d.status === 'sent' && <button type="button" className="btn" onClick={() => tac.setStatus(id, 'ack')}>접수</button>}
            {d.status !== 'approved' && <button type="button" className="btn btn-primary" onClick={() => tac.setStatus(id, 'approved')}>승인</button>}
            {d.status !== 'approved' && <button type="button" className="btn" onClick={() => tac.setStatus(id, 'denied')}>거부</button>}
          </>
        )}
        {(o.kind === 'request' || o.kind === 'sos') && (mine || commander) && !['done', 'cancelled'].includes(String(d.status)) && (
          <button type="button" className="btn" onClick={() => tac.setStatus(id, 'done')}>{o.kind === 'sos' ? '상황 종료' : '완료'}</button>
        )}
        {(o.kind === 'request' || o.kind === 'sos') && mine && !['done', 'cancelled'].includes(String(d.status)) && (
          <button type="button" className="btn" onClick={() => tac.setStatus(id, 'cancelled')}>취소</button>
        )}
        {editable && d.geom && <button type="button" className="btn" onClick={() => { onEdit({ kind: o.kind as DraftKind, geom: d.geom!, id, data: d, scope: o.scope }); }}>고치기</button>}
        {tac.canEdit(o) && o.kind !== 'msg' && (
          <button type="button" className="btn btn-danger-action" onClick={handleDelete} title="표적 삭제">
            🗑️ 삭제
          </button>
        )}
      </div>
    </Sheet>
  );
}
