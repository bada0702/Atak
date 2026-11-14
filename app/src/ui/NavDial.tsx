import { useEffect, useRef, useState, type PointerEvent as RPointerEvent, type WheelEvent as RWheelEvent } from 'react';

/**
 * 왼쪽 원형 메뉴 (시안 NavDial). 위아래로 끌거나 휠을 돌리면 원호를 따라 회전하고,
 * 가운데(포인터 옆)에 멈춘 항목으로 화면이 바뀐다. 항목을 누르면 바로 그 화면으로 간다.
 */
export type ScreenKey = 'map' | 'brief' | 'tasks' | 'status' | 'radio' | 'uxv' | 'ship';

export const SCREENS: { key: ScreenKey; label: string }[] = [
  { key: 'map', label: '상황도' },
  { key: 'brief', label: '브리핑' },
  { key: 'tasks', label: '임무' },
  { key: 'status', label: '현황' },
  { key: 'radio', label: '무전' },
  { key: 'uxv', label: '무인체' },
  { key: 'ship', label: '함내' },
];

const STEP = 10;          // 항목 간 각도(°)
const CX = -300;          // 원 중심 x (메뉴 왼쪽 바깥)
const R = 324;            // 항목이 놓이는 반지름
const TICK_R = 350;       // 눈금 반지름
const WIDTH = 66;
const MAX = (SCREENS.length - 1) * STEP;

const clamp = (o: number, pad: number) => Math.min(MAX + pad, Math.max(-pad, o));
const snap = (o: number) => Math.round(clamp(o, 0) / STEP) * STEP;

function Icon({ k }: { k: ScreenKey }) {
  const p = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true };
  switch (k) {
    case 'map': return <svg {...p}><path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z" /><path d="M9 3v15M15 6v15" /></svg>;
    case 'brief': return <svg {...p}><rect x="5" y="4" width="14" height="17" rx="1" /><path d="M9 3h6v3H9zM8 11h8M8 15h6" /></svg>;
    case 'tasks': return <svg {...p}><path d="M5 21V4h12l-2 4 2 4H5" /></svg>;
    case 'status': return <svg {...p}><path d="M5 20v-8M12 20V5M19 20v-11M3 20h18" /></svg>;
    case 'radio': return <svg {...p}><rect x="6" y="8" width="12" height="13" rx="2" /><path d="M9 8l7-5M9 13h6M9 17h6" /></svg>;
    case 'uxv': return <svg {...p}><circle cx="5" cy="5" r="2.5" /><circle cx="19" cy="5" r="2.5" /><circle cx="5" cy="19" r="2.5" /><circle cx="19" cy="19" r="2.5" /><rect x="9" y="9" width="6" height="6" rx="1" /></svg>;
    case 'ship': return <svg {...p}><path d="M3 14h18l-3 6H6z" /><path d="M6 14V9h12v5M10 9V5h4v4" /></svg>;
  }
}

export default function NavDial({ active, onChange }: { active: ScreenKey; onChange(k: ScreenKey): void }) {
  const nav = useRef<HTMLElement>(null);
  const [height, setHeight] = useState(390);
  const activeIndex = Math.max(0, SCREENS.findIndex(s => s.key === active));
  const [offset, setOffset] = useState(activeIndex * STEP);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ y: number; o: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);

  // 다른 곳(예: 표적 상세 → 상황도)에서 화면이 바뀌면 다이얼도 맞춘다
  useEffect(() => { if (!drag.current) setOffset(activeIndex * STEP); }, [activeIndex]);

  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const cy = height / 2;
  const current = Math.round(clamp(offset, 0) / STEP);
  const transition = dragging ? 'none' : undefined;

  const settle = (o: number) => {
    const s = snap(o);
    setOffset(s);
    const target = SCREENS[s / STEP];
    if (target && target.key !== active) onChange(target.key);
  };

  const down = (e: RPointerEvent) => {
    drag.current = { y: e.clientY, o: offset, moved: false };
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    setDragging(true);
  };
  const move = (e: RPointerEvent) => {
    if (!drag.current) return;
    const dy = e.clientY - drag.current.y;
    if (Math.abs(dy) > 4) drag.current.moved = true;
    setOffset(clamp(drag.current.o - dy * 0.174, 6));
  };
  const up = () => {
    if (!drag.current) return;
    suppressClick.current = drag.current.moved;
    const moved = drag.current.moved;
    drag.current = null;
    setDragging(false);
    if (moved) settle(offset);
  };
  const wheel = (e: RWheelEvent) => settle(offset + (e.deltaY > 0 ? 1 : -1) * STEP);

  const ticks = [];
  for (let k = -14; k <= SCREENS.length * 2 + 12; k++) {
    const a = k * 5 - offset;
    if (Math.abs(a) > 34) continue;
    const r = (a * Math.PI) / 180;
    const major = k % 2 === 0 && k >= 0 && k <= (SCREENS.length - 1) * 2;
    ticks.push(
      <div key={k} className={`dial-tick ${major ? 'major' : ''}`} style={{
        left: CX + TICK_R * Math.cos(r), top: cy + TICK_R * Math.sin(r), width: major ? 8 : 4,
        transform: `rotate(${a}deg)`, transition,
      }} />,
    );
  }

  return (
    <nav ref={nav} className="dial" aria-label="주 메뉴 · 위아래로 끌어 회전" style={{ width: WIDTH }}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onWheel={wheel}>
      <div className="dial-disc" aria-hidden style={{ top: cy - 360 }} />
      {ticks}
      <div className="dial-pointer" aria-hidden style={{ top: cy - 6 }} />
      {SCREENS.map((s, i) => {
        const a = i * STEP - offset;
        const r = (a * Math.PI) / 180;
        const op = Math.max(0, 1 - Math.abs(a) / 36);
        const isCur = i === current;
        return (
          <button key={s.key} type="button" aria-label={s.label} aria-current={s.key === active ? 'page' : undefined}
            className={`dial-item ${isCur ? 'cur' : ''} ${s.key === active ? 'here' : ''}`}
            style={{ left: CX + R * Math.cos(r) - 24, top: cy + R * Math.sin(r) - 24, opacity: op,
              pointerEvents: op < 0.25 ? 'none' : 'auto', transition }}
            onClick={() => {
              if (suppressClick.current) { suppressClick.current = false; return; }
              setOffset(i * STEP);
              onChange(s.key);
            }}>
            <Icon k={s.key} />
            <span>{s.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
