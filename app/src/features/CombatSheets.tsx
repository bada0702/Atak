import { useState } from 'react';
import { useTac } from '../core/tactical';
import { Field, Seg, Sheet } from '../ui/Sheet';

/**
 * 전투 현황 입력.
 * - 교전 결과 보고(bda): 어떤 표적에 무엇을 했고 결과와 아군 피해가 어땠는가
 * - 전투력 보고(ready): 제대의 인원·탄약·연료·장비 상태. 제대마다 가장 최근 보고가 현황판에 뜬다
 * 둘 다 공유 객체로 올라가 현황판과 최근 상황에 쌓인다. ATHENA 에는 올리지 않는다.
 */
export const BDA_RESULT: Record<string, { ko: string; tone: string }> = {
  destroyed: { ko: '격파', tone: 'ok' },
  neutralized: { ko: '무력화', tone: 'ok' },
  damaged: { ko: '손상', tone: 'warn' },
  unknown: { ko: '효과 미상', tone: '' },
  escaped: { ko: '이탈', tone: 'warn' },
};
export const BDA_FRIENDLY: Record<string, string> = { none: '피해 없음', light: '경미', heavy: '심각' };
export const EQUIP_KO: Record<string, { ko: string; tone: string }> = {
  ok: { ko: '정상', tone: 'ok' }, limited: { ko: '제한', tone: 'warn' }, down: { ko: '불가', tone: 'bad' },
};

export interface BdaTarget { id: string; label: string; lon: number; lat: number }

const num = (v: string, max: number) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));

export function BdaSheet({ targets, initialId, onClose }: { targets: BdaTarget[]; initialId?: string; onClose(): void }) {
  const tac = useTac();
  const [targetId, setTargetId] = useState(initialId || targets[0]?.id || '');
  const [name, setName] = useState('');
  const [result, setResult] = useState('destroyed');
  const [friendly, setFriendly] = useState('none');
  const [casualties, setCasualties] = useState('0');
  const [note, setNote] = useState('');
  const target = targets.find(t => t.id === targetId);
  const label = target?.label || name.trim();

  const save = () => {
    if (!label) return tac.toast('표적을 고르거나 이름을 넣으세요', 'warn');
    tac.put('bda', {
      target_id: target?.id, target_name: label, result, friendly,
      casualties: friendly === 'none' ? 0 : num(casualties, 999),
      note: note.trim() || undefined,
      label: `${BDA_RESULT[result].ko} · ${label}`.slice(0, 40),
      ...(target ? { geom: { type: 'Point', coordinates: [target.lon, target.lat] } } : {}),
    }, { scope: 'unit', label: `교전 결과 · ${label.slice(0, 16)}` });
    tac.toast(tac.link.online ? '교전 결과 보고' : '통신 두절 · 보낼 함에 저장', tac.link.online ? 'ok' : 'warn');
    onClose();
  };

  return (
    <Sheet eyebrow="BDA" title="교전 결과 보고" onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" onClick={save}>보고</button>
      </>}>
      <Field label="표적" hint={targets.length ? '가까운 순서' : undefined}>
        <select className="fld-input" value={targetId} onChange={e => setTargetId(e.target.value)}>
          {targets.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
          <option value="">목록에 없음 (직접 입력)</option>
        </select>
      </Field>
      {!target && (
        <Field label="표적 이름">
          <input className="fld-input" value={name} maxLength={40} placeholder="예: 미식별 고속정" onChange={e => setName(e.target.value)} />
        </Field>
      )}
      <Field label="결과">
        <Seg value={result} onChange={setResult} options={Object.entries(BDA_RESULT).map(([v, r]) => ({ v, label: r.ko }))} />
      </Field>
      <Field label="아군 피해">
        <Seg value={friendly} onChange={setFriendly} options={Object.entries(BDA_FRIENDLY).map(([v, ko]) => ({ v, label: ko }))} />
      </Field>
      {friendly !== 'none' && (
        <Field label="인원 피해 (명)">
          <input className="fld-input" type="number" inputMode="numeric" min={0} max={999} value={casualties} onChange={e => setCasualties(e.target.value)} />
        </Field>
      )}
      <Field label="비고">
        <textarea className="fld-input" rows={2} value={note} maxLength={300} placeholder="사용 수단, 관측 내용, 후속 조치" onChange={e => setNote(e.target.value)} />
      </Field>
    </Sheet>
  );
}

export function ReadySheet({ onClose }: { onClose(): void }) {
  const tac = useTac();
  const me = tac.session.user;
  const all = tac.units?.all || [];
  const units = all.filter(u => u.id === me.unit_id || tac.canCommand(u.id));
  const [unitId, setUnitId] = useState(me.unit_id);
  const [present, setPresent] = useState('');
  const [total, setTotal] = useState('');
  const [ammo, setAmmo] = useState(100);
  const [fuel, setFuel] = useState(100);
  const [equipment, setEquipment] = useState('ok');
  const [note, setNote] = useState('');

  const save = () => {
    const tot = num(total, 9999), pre = num(present, 9999);
    if (!tot) return tac.toast('총원을 넣으세요', 'warn');
    if (pre > tot) return tac.toast('가용 인원이 총원보다 많습니다', 'warn');
    const unitName = tac.unitName(unitId);
    tac.put('ready', {
      unit_id: unitId, unit_name: unitName, present: pre, total: tot, ammo, fuel, equipment,
      note: note.trim() || undefined, label: `전투력 · ${unitName}`.slice(0, 40),
    }, { scope: 'unit', label: `전투력 보고 · ${unitName.slice(0, 14)}` });
    tac.toast(tac.link.online ? '전투력 보고' : '통신 두절 · 보낼 함에 저장', tac.link.online ? 'ok' : 'warn');
    onClose();
  };
  const pct = (label: string, value: number, set: (n: number) => void) => (
    <Field label={`${label} ${value}%`}>
      <input className="range" type="range" min={0} max={100} step={5} value={value} onChange={e => set(Number(e.target.value))} />
    </Field>
  );

  return (
    <Sheet eyebrow="READINESS" title="전투력 보고" onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>취소</button>
        <button type="button" className="btn btn-primary" onClick={save}>보고</button>
      </>}>
      <Field label="제대">
        <select className="fld-input" value={unitId} onChange={e => setUnitId(e.target.value)}>
          {!units.some(u => u.id === unitId) && <option value={unitId}>{tac.unitName(unitId)}</option>}
          {units.map(u => <option key={u.id} value={u.id}>{u.name} ({u.echelon_ko})</option>)}
        </select>
      </Field>
      <div className="fld-row">
        <Field label="가용 인원 (명)">
          <input className="fld-input" type="number" inputMode="numeric" min={0} value={present} onChange={e => setPresent(e.target.value)} />
        </Field>
        <Field label="총원 (명)">
          <input className="fld-input" type="number" inputMode="numeric" min={0} value={total} onChange={e => setTotal(e.target.value)} />
        </Field>
      </div>
      {pct('탄약', ammo, setAmmo)}
      {pct('연료', fuel, setFuel)}
      <Field label="장비">
        <Seg value={equipment} onChange={setEquipment} options={Object.entries(EQUIP_KO).map(([v, r]) => ({ v, label: r.ko }))} />
      </Field>
      <Field label="비고">
        <textarea className="fld-input" rows={2} value={note} maxLength={300} placeholder="부족 품목, 정비 소요, 보급 요청" onChange={e => setNote(e.target.value)} />
      </Field>
    </Sheet>
  );
}
