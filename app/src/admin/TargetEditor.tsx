/**
 * 관리자 표적 만들기·고치기. 단말의 표적 시트와 같은 자료(공유 객체 contact·marker·line·area)를 만들어
 * 모든 단말 지도에 같은 부호로 나타난다. 부호는 단말과 같은 목록(육군·해병·해군·공중, 통제 표식)에서 고른다.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { newId } from '../core/api';
import { mgrs as toMgrs } from '../geo';
import { ACTIVITY } from '../features/sheets';
import { ECHELONS, LAND_IDS, LAND_SYMBOLS } from '../map/land';
import { AREA_KINDS, LINE_KINDS, MARKERS } from '../map/marks';
import { NAVY_PICK, symbolDef } from '../map/ntds';
import { STATUS, type SharedObject } from '../types';
import { useAct, useAdmin, type DrawnShape, type EditReq } from './data';
import { fmtArea, fmtLength, lineLength, polygonArea } from '../map/measure';
import { ObjGlyph } from './icons';

type Kind = 'contact' | 'marker' | 'line' | 'area';
type Tab = 'army' | 'marine' | 'navy';
const TAB_KO: Record<Tab, string> = { army: '육군', marine: '해병', navy: '해군·공중' };
const KIND_KO: Record<Kind, string> = { contact: '접촉 표적 (부대 부호)', marker: '통제 표식 (마커)', line: '선', area: '구역' };
const AFF = ['enemy', 'unidentified', 'neutral', 'friendly'] as const;

interface Form {
  kind: Kind; label: string; note: string; scope: 'all' | 'unit'; opacity: number;
  lat: string; lon: string;
  affiliation: string; symbol: string; echelon: string; count: string; activity: string; equipment: string;
  icon: string; color: string;
}

const blank = (lat = '', lon = '', preset?: EditReq['preset'], draw?: DrawnShape): Form => ({
  kind: draw?.kind || preset?.kind || 'contact', label: '', note: '', scope: 'all',
  // 그린 구역은 아래 지도가 비쳐 보이게 기본 60%
  opacity: draw?.kind === 'area' ? 60 : 100, lat, lon,
  affiliation: preset?.affiliation || 'enemy', symbol: preset?.symbol || 'inf', echelon: '', count: '', activity: '이동', equipment: '',
  icon: draw ? (draw.kind === 'line' ? 'phase' : 'obj') : preset?.icon || 'rp', color: '',
});

const TOOL_KO: Record<DrawnShape['tool'], string> = { line: '선', area: '다각형 구역', circle: '원형 구역', rect: '사각형 구역' };
function shapeInfo(s: DrawnShape): string {
  if (s.circle) return `${TOOL_KO[s.tool]} · 반경 ${fmtLength(s.circle.r)} · 면적 ${fmtArea(Math.PI * s.circle.r * s.circle.r)}`;
  if (s.geom.type === 'LineString') return `${TOOL_KO[s.tool]} · 점 ${s.geom.coordinates.length}개 · 길이 ${fmtLength(lineLength(s.geom.coordinates))}`;
  const ring = s.geom.coordinates[0];
  return `${TOOL_KO[s.tool]} · 꼭짓점 ${ring.length - 1}개 · 면적 ${fmtArea(polygonArea(ring))}`;
}

function fromObject(o: SharedObject): Form {
  const d = o.data;
  const pt = d.geom?.type === 'Point' ? d.geom.coordinates : null;
  return {
    kind: o.kind as Kind, label: String(d.label || ''), note: String(d.note || ''), scope: o.scope,
    opacity: Math.round((Number(d.opacity) || 1) * 100),
    lat: pt ? String(pt[1]) : '', lon: pt ? String(pt[0]) : '',
    affiliation: String(d.affiliation || 'enemy'), symbol: String(d.symbol || 'inf'), echelon: String(d.echelon || ''),
    count: d.count ? String(d.count) : '', activity: String(d.activity || '이동'), equipment: String(d.equipment || ''),
    icon: String(d.icon || (o.kind === 'marker' ? 'rp' : o.kind === 'line' ? 'phase' : 'obj')), color: String(d.color || ''),
  };
}

export function TargetEditor({ id, at, preset, draw, onClose }: { id?: string; at?: { lon: number; lat: number }; preset?: EditReq['preset']; draw?: DrawnShape; onClose(): void }) {
  const d = useAdmin();
  const act = useAct();
  const obj = id ? d.objects[id] : undefined;
  const [f, setF] = useState<Form>(() => (obj ? fromObject(obj) : blank(at ? String(at.lat) : '', at ? String(at.lon) : '', preset, draw)));
  const [tab, setTab] = useState<Tab>(() => LAND_SYMBOLS.find(s => s.id === f.symbol)?.group ?? (LAND_IDS.has(f.symbol) ? 'army' : 'navy'));
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF(p => ({ ...p, [k]: v }));

  // 다른 표적을 고르면 양식을 새로 채운다
  useEffect(() => {
    if (obj) setF(fromObject(obj));
    else setF(blank(at ? String(at.lat) : '', at ? String(at.lon) : '', preset, draw));
  }, [id, at?.lat, at?.lon]); // eslint-disable-line react-hooks/exhaustive-deps

  const isPoint = f.kind === 'contact' || f.kind === 'marker';
  const lat = Number(f.lat), lon = Number(f.lon);
  const coordOk = !isPoint || (f.lat.trim() !== '' && f.lon.trim() !== '' && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180);
  const mgrs = useMemo(() => { try { return coordOk && isPoint ? toMgrs(lat, lon, 5) : ''; } catch { return ''; } }, [coordOk, isPoint, lat, lon]);

  /** 보낼 자료: 고칠 때는 이 양식에서 다루지 않는 기존 값(사진·관측 시각·원형 구역 등)을 그대로 둔다 */
  const build = (): SharedObject['data'] => {
    const base: SharedObject['data'] = obj ? { ...obj.data } : {};
    const geom = isPoint ? { type: 'Point' as const, coordinates: [lon, lat] as [number, number] } : obj ? obj.data.geom : draw?.geom;
    const out: SharedObject['data'] = {
      ...base, geom, label: f.label.trim() || undefined, note: f.note.trim() || undefined,
      opacity: f.opacity < 100 ? f.opacity / 100 : undefined,
    };
    if (f.kind === 'contact') {
      Object.assign(out, {
        affiliation: f.affiliation, symbol: f.symbol, echelon: LAND_IDS.has(f.symbol) && f.echelon ? f.echelon : undefined,
        count: f.count ? Math.max(1, Math.min(9999, Number(f.count) || 1)) : undefined,
        activity: f.activity, equipment: f.equipment.trim() || undefined,
        observed_at: base.observed_at || new Date().toISOString(),
      });
    } else {
      out.icon = f.icon;
      out.color = (f.kind === 'line' || f.kind === 'area') && f.color ? f.color : undefined;
      if (!obj && draw?.circle) out.circle = draw.circle; // 원형 구역: 단말이 면적·반경 라벨을 그린다
    }
    return out;
  };
  const preview = { kind: f.kind, data: build() } as Pick<SharedObject, 'kind' | 'data'>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!coordOk) return;
    setBusy(true);
    const oid = id || newId(f.kind[0]);
    const ok = await act(() => d.call(`/api/objects/${encodeURIComponent(oid)}`, {
      method: 'PUT', body: JSON.stringify({ kind: f.kind, scope: f.scope, data: build() }),
    }), id ? '표적 수정 · 모든 단말에 반영' : '표적 생성 · 모든 단말에 반영');
    setBusy(false);
    if (ok) onClose();
  };

  const symList = tab === 'navy'
    ? NAVY_PICK.map(sid => ({ id: sid, name: symbolDef(sid)?.name || sid }))
    : LAND_SYMBOLS.filter(s => s.group === tab);
  const defaultColor = f.kind === 'line' ? LINE_KINDS.find(k => k.id === f.icon)?.color : AREA_KINDS.find(k => k.id === f.icon)?.color;

  return (
    <form className="ad-form ad-editor" onSubmit={submit}>
      <div className="ad-editor-head">
        <ObjGlyph o={preview} size={44} opacity={f.opacity / 100} />
        <div>
          <b>{id ? `표적 수정${obj?.data.tn ? ` · ${obj.data.tn}` : ''}` : draw ? `새 ${TOOL_KO[draw.tool]}` : '새 표적'}</b>
          <div className="ad-dim">{id && obj ? `작성 ${obj.callsign || obj.author_name} · ${d.unitName(obj.unit_id)}` : '관리자 이름으로 만들어 모든 단말에 공유됩니다'}</div>
        </div>
        <span className="ad-grow" />
        <button type="button" className="ad-btn" onClick={onClose}>닫기</button>
      </div>
      {id && !obj && <p className="ad-err">표적이 삭제되었거나 아직 받지 못했습니다.</p>}

      {!id && !draw ? (
        <div className="ad-tabs">
          {(['contact', 'marker'] as Kind[]).map(k => (
            <button key={k} type="button" className={f.kind === k ? 'on' : ''} onClick={() => setF(p => ({ ...p, kind: k, icon: k === 'marker' ? 'rp' : p.icon }))}>{KIND_KO[k]}</button>
          ))}
        </div>
      ) : <div className="ad-dim">종류: {KIND_KO[f.kind]}{draw ? ` · ${shapeInfo(draw)}` : ''}</div>}

      {f.kind === 'contact' && <>
        <label>피아
          <div className="ad-tabs">
            {AFF.map(a => (
              <button key={a} type="button" className={f.affiliation === a ? 'on' : ''} onClick={() => set('affiliation', a)}>
                <span className="ad-dot" style={{ background: STATUS[a].color }} />{STATUS[a].ko}
              </button>
            ))}
          </div>
        </label>
        <label>부호
          <div className="ad-tabs">
            {(['army', 'marine', 'navy'] as Tab[]).map(t => <button key={t} type="button" className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{TAB_KO[t]}</button>)}
          </div>
          <div className="ad-sym-grid">
            {symList.map(s => (
              <button key={s.id} type="button" title={s.name} className={f.symbol === s.id ? 'on' : ''} onClick={() => set('symbol', s.id)}>
                <ObjGlyph o={{ kind: 'contact', data: { symbol: s.id, affiliation: f.affiliation, echelon: LAND_IDS.has(s.id) ? f.echelon : undefined } }} size={34} opacity={1} />
                <span>{s.name}</span>
              </button>
            ))}
          </div>
        </label>
        <div className="ad-row">
          {LAND_IDS.has(f.symbol) ? (
            <label>규모 (제대)
              <select value={f.echelon} onChange={e => set('echelon', e.target.value)}>
                <option value="">표시 없음</option>
                {ECHELONS.map(e => <option key={e.id} value={e.id}>{e.ko}</option>)}
              </select>
            </label>
          ) : <span />}
          <label>인원·수량<input inputMode="numeric" value={f.count} onChange={e => set('count', e.target.value.replace(/\D/g, ''))} placeholder="예: 12" /></label>
        </div>
        <div className="ad-row">
          <label>활동<select value={f.activity} onChange={e => set('activity', e.target.value)}>{ACTIVITY.map(a => <option key={a}>{a}</option>)}</select></label>
          <label>장비<input value={f.equipment} onChange={e => set('equipment', e.target.value)} maxLength={80} placeholder="예: RPG-7, 고무보트 2척" /></label>
        </div>
      </>}

      {f.kind === 'marker' && (
        <label>표식 종류
          <div className="ad-sym-grid">
            {MARKERS.map(m => (
              <button key={m.id} type="button" className={f.icon === m.id ? 'on' : ''} onClick={() => set('icon', m.id)}>
                <ObjGlyph o={{ kind: 'marker', data: { icon: m.id } }} size={30} opacity={1} /><span>{m.ko}</span>
              </button>
            ))}
          </div>
        </label>
      )}

      {(f.kind === 'line' || f.kind === 'area') && (
        <div className="ad-row">
          <label>종류
            <select value={f.icon} onChange={e => set('icon', e.target.value)}>
              {(f.kind === 'line' ? LINE_KINDS : AREA_KINDS).map(k => <option key={k.id} value={k.id}>{k.ko}</option>)}
            </select>
          </label>
          <label>색 {f.color && <button type="button" className="ad-link" onClick={() => set('color', '')}>(기본색으로)</button>}
            <input type="color" value={f.color || defaultColor || '#f5d000'} onChange={e => set('color', e.target.value)} />
          </label>
        </div>
      )}

      {isPoint ? (
        <>
          <div className="ad-row">
            <label>위도<input className="mono" value={f.lat} onChange={e => set('lat', e.target.value.trim())} placeholder="37.4500" required /></label>
            <label>경도<input className="mono" value={f.lon} onChange={e => set('lon', e.target.value.trim())} placeholder="125.9500" required /></label>
          </div>
          <span className="ad-dim mono">{coordOk ? (mgrs ? `MGRS ${mgrs}` : '') : '좌표를 확인하세요 (위도 -90~90, 경도 -180~180)'}</span>
        </>
      ) : draw ? <span className="ad-dim">지도에 그린 모양 그대로 만듭니다. 종류·색·투명도·이름을 정하세요.</span>
        : <span className="ad-dim">위치(꼭짓점)는 단말에서 고칩니다. 여기서는 이름·종류·색·투명도를 바꿉니다.</span>}

      <label>이름<input value={f.label} onChange={e => set('label', e.target.value)} maxLength={24} placeholder={f.kind === 'line' ? '예: PL 독수리' : f.kind === 'area' ? '예: 목표 A' : f.kind === 'marker' ? '예: 집결지 1' : '예: 적 소총분대'} /></label>
      <label>메모<textarea value={f.note} onChange={e => set('note', e.target.value)} maxLength={400} rows={2} /></label>
      <label>투명도 · 불투명 {f.opacity}%
        <input type="range" min={10} max={100} step={5} value={f.opacity} onChange={e => set('opacity', Number(e.target.value))} />
        <span className="ad-dim">지도에서 표적·도형이 비쳐 보이는 정도. 모든 단말 지도에 같게 적용됩니다.</span>
      </label>
      <label>공유 범위
        <select value={f.scope} onChange={e => set('scope', e.target.value as Form['scope'])}>
          <option value="all">전체 공유</option><option value="unit">작성 제대 계통만</option>
        </select>
      </label>
      <div className="ad-actions">
        <button type="submit" className="ad-btn primary" disabled={busy || !coordOk || (!!id && !obj)}>{id ? '저장' : '생성'}</button>
        {isPoint && coordOk && <button type="button" className="ad-btn" onClick={() => d.focus(lon, lat)}>지도에서 보기</button>}
      </div>
    </form>
  );
}
