import { useMemo, useState } from 'react';
import { ECHELONS, LAND_IDS, LAND_SYMBOLS } from '../map/land';
import { unitSvg } from '../map/marks';
import { NAVY_PICK, svgUri, symbolDef } from '../map/ntds';
import { STATUS } from '../types';
import { Seg } from '../ui/Sheet';

export type SymbolTab = 'army' | 'marine' | 'navy';
type Tab = SymbolTab;
export const SYMBOL_TAB_KO: Record<Tab, string> = { army: '육군', marine: '해병', navy: '해군·공중' };

export function SymbolGlyph({ symbol, status = 'friendly', echelon, size = 30 }: { symbol: string; status?: string; echelon?: string; size?: number }) {
  const src = useMemo(() => svgUri(unitSvg(symbol, status, size * 2, echelon)), [symbol, status, echelon, size]);
  return <img src={src} width={size} height={size} alt="" aria-hidden draggable={false} className="glyph" />;
}

/** 부호 고르기: 해군·공중 (ATHENA NTDS) / 육군 / 해병 (지상 부대 틀) */
export function SymbolPicker({ value, status, echelon, onChange }: { value: string; status: string; echelon?: string; onChange(id: string): void }) {
  const initial: Tab = LAND_SYMBOLS.find(s => s.id === value)?.group ?? (LAND_IDS.has(value) ? 'army' : 'navy');
  const [tab, setTab] = useState<Tab>(initial);
  const list = tab === 'navy'
    ? NAVY_PICK.map(id => ({ id, name: symbolDef(id)?.name || id }))
    : LAND_SYMBOLS.filter(s => s.group === tab);
  return (
    <div className="sym-picker">
      <Seg<Tab> value={tab} onChange={setTab} options={(['army', 'marine', 'navy'] as Tab[]).map(v => ({ v, label: SYMBOL_TAB_KO[v] }))} />
      <div className="sym-grid">
        {list.map(s => (
          <button key={s.id} type="button" className={`sym-cell ${value === s.id ? 'on' : ''}`} onClick={() => onChange(s.id)} title={s.name}>
            <SymbolGlyph symbol={s.id} status={status} echelon={LAND_IDS.has(s.id) ? echelon : undefined} size={34} />
            <span>{s.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function AffiliationSeg({ value, onChange }: { value: string; onChange(v: string): void }) {
  return (
    <Seg value={value} onChange={onChange} className="aff"
      options={(['enemy', 'unidentified', 'neutral', 'friendly'] as const).map(v => ({
        v, label: <><i style={{ background: STATUS[v].color }} />{STATUS[v].ko}</>,
      }))} />
  );
}

export function EchelonSelect({ value, onChange }: { value: string; onChange(v: string): void }) {
  return (
    <select className="fld-input" value={value} onChange={e => onChange(e.target.value)}>
      <option value="">제대 표시 없음</option>
      {ECHELONS.map(e => <option key={e.id} value={e.id}>{e.ko}</option>)}
    </select>
  );
}
