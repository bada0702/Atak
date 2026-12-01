import { useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode, type WheelEvent as RWheelEvent } from 'react';

/**
 * 왼쪽 원형 메뉴 (전술 다이얼).
 * 위아래로 끌거나 마우스 휠을 돌리면 원호를 따라 회전하고,
 * 가운데(포인터 옆)에 멈춘 항목으로 화면이 바뀐다. 항목을 탭하면 바로 그 화면으로 회전 및 전환된다.
 * extra(SOS)는 회전하지 않고 다이얼 아래쪽에 고정된다. 그 자리만큼 다이얼 중심을 위로 올린다.
 */
export type ScreenKey = 'map' | 'hud' | 'status' | 'radio' | 'tasks' | 'ai' | 'weather' | 'team' | 'track' | 'sync' | 'settings';

/** 순서: 상황도 · 현황 · 교신 · 임무 · 참모 · 날씨 · 팀. 브리핑은 임무로, 요청·보고는 임무의 한 탭으로 합쳤다 */
export const SCREENS: { key: ScreenKey; label: string }[] = [
  { key: 'map', label: '상황도' },
  { key: 'hud', label: 'HUD' },
  { key: 'status', label: '현황' },
  { key: 'radio', label: '교신' },
  { key: 'tasks', label: '임무' },
  { key: 'ai', label: '참모' },
  { key: 'weather', label: '날씨' },
  { key: 'team', label: '팀' },
  { key: 'track', label: '위치·경로' },
  { key: 'sync', label: '송수신' },
  { key: 'settings', label: '설정' },
];

const STEP = 10;            // 항목 간 각도(°)
const CX = -282;            // 원 중심 x (화면 왼쪽 바깥)
const R = 312;              // 항목 중심이 놓이는 반지름
const TICK_R = 334;         // 눈금 반지름
const DISC_R = 345;         // 원형 유리 디스크 반지름
const WIDTH = 52;           // 다이얼 영역 너비 (px)
const ITEM_SIZE = 40;       // 버튼 지름 (px)
const EXTRA_SPACE = 66;     // 아래 고정 버튼(SOS) 자리 (px)
const MAX = (SCREENS.length - 1) * STEP;

const clamp = (o: number, pad: number) => Math.min(MAX + pad, Math.max(-pad, o));
const snap = (o: number) => Math.round(clamp(o, 0) / STEP) * STEP;

export function ScreenIcon({ k }: { k: ScreenKey }) {
  const p = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  switch (k) {
    case 'map': return <svg {...p}><path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z" /><path d="M9 3v15M15 6v15" /></svg>;
    // HUD: 조준 십자 + 시야 모서리 (apollo 전술 HUD)
    case 'hud': return <svg {...p}><path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4" /><circle cx="12" cy="12" r="3" /><path d="M12 6v3M12 15v3M6 12h3M15 12h3" /></svg>;
    case 'weather': return (
      <svg {...p}>
        <path d="M17.5 19H9a5 5 0 0 1-.3-10 6.5 6.5 0 0 1 12.3 2.5A4.5 4.5 0 0 1 17.5 19z" />
        <path d="M12 3v2M4.9 4.9l1.4 1.4M19.1 4.9l-1.4 1.4" />
      </svg>
    );
    case 'team': return <svg {...p}><circle cx="9" cy="8" r="3" /><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" /><circle cx="17" cy="9" r="2.4" /><path d="M16 14.2c2.8.3 5 2.6 5 5.8" /></svg>;
    case 'radio': return <svg {...p}><rect x="6" y="8" width="12" height="13" rx="2" /><path d="M9 8l7-5M9 13h6M9 17h6" /></svg>;
    case 'tasks': return <svg {...p}><path d="M5 21V4h12l-2 4 2 4H5" /></svg>;
    case 'track': return <svg {...p}><rect x="3" y="4" width="18" height="17" rx="2" /><path d="M3 9h18M8 2v4M16 2v4" /><path d="M7 17l3-3 3 2 4-4" /></svg>;
    case 'sync': return <svg {...p}><path d="M7 20V5M3 9l4-4 4 4M17 4v15M13 15l4 4 4-4" /></svg>;
    case 'settings': return (
      <svg {...p}>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1" />
      </svg>
    );
    case 'ai': return (
      <svg {...p}>
        <path d="M4 5h16v11H9l-5 4z" />
        <path d="M8.5 10.5h.01M12 10.5h.01M15.5 10.5h.01" strokeWidth="2.6" />
      </svg>
    );
    case 'status': return <svg {...p}><path d="M5 20v-8M12 20V5M19 20v-11M3 20h18" /></svg>;
  }
}

export default function NavDial({
  active,
  onChange,
  badges = {},
  extra,
}: {
  active: ScreenKey;
  onChange(k: ScreenKey): void;
  badges?: Partial<Record<ScreenKey, number>>;
  extra?: ReactNode;
}) {
  const nav = useRef<HTMLElement>(null);
  const [height, setHeight] = useState(600);
  const activeIndex = Math.max(0, SCREENS.findIndex(s => s.key === active));
  const [offset, setOffset] = useState(activeIndex * STEP);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ y: number; o: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);

  // 외부(다른 버튼이나 단축키 등)에서 화면이 변경되었을 때 다이얼 각도 동기화
  useEffect(() => {
    if (!drag.current) setOffset(activeIndex * STEP);
  }, [activeIndex]);

  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    setHeight(el.clientHeight || window.innerHeight);
    const ro = new ResizeObserver(() => setHeight(el.clientHeight || window.innerHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const cy = (height - (extra ? EXTRA_SPACE : 0)) / 2;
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
    setOffset(clamp(drag.current.o - dy * 0.174, 8));
  };

  const up = () => {
    if (!drag.current) return;
    suppressClick.current = drag.current.moved;
    const moved = drag.current.moved;
    drag.current = null;
    setDragging(false);
    if (moved) settle(offset);
  };

  const wheel = (e: RWheelEvent) => {
    e.preventDefault();
    settle(offset + (e.deltaY > 0 ? 1 : -1) * STEP);
  };

  // 정밀 눈금
  const ticks = [];
  for (let k = -12; k <= SCREENS.length * 2 + 10; k++) {
    const a = k * 5 - offset;
    if (Math.abs(a) > 34) continue;
    const r = (a * Math.PI) / 180;
    const major = k % 2 === 0 && k >= 0 && k <= (SCREENS.length - 1) * 2;
    ticks.push(
      <div
        key={k}
        className={`dial-tick ${major ? 'major' : ''}`}
        style={{
          left: CX + TICK_R * Math.cos(r),
          top: cy + TICK_R * Math.sin(r),
          width: major ? 9 : 4.5,
          transform: `rotate(${a}deg)`,
          transition,
        }}
      />,
    );
  }

  return (
    <nav
      ref={nav}
      className="dial"
      aria-label="주 메뉴 · 위아래로 끌어 회전"
      style={{ width: WIDTH }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onWheel={wheel}
    >
      {/* 다이얼 원반 */}
      <div
        className="dial-disc"
        aria-hidden="true"
        style={{
          left: CX - DISC_R,
          top: cy - DISC_R,
          width: DISC_R * 2,
          height: DISC_R * 2,
        }}
      />

      {/* 정밀 눈금 */}
      {ticks}

      {/* 선택 창 (고정) — 항목이 돌아 이 안에 들어오면 그 화면이 열린다 */}
      <div className="dial-window" aria-hidden="true"
        style={{ top: cy, left: CX + R - ITEM_SIZE / 2 - 5, width: ITEM_SIZE + 10, height: ITEM_SIZE + 10 }} />

      {/* 인덱스 (원반 가장자리 표시선) */}
      <div className="dial-pointer" aria-hidden="true" style={{ top: cy, left: CX + DISC_R - 6 }} />

      {/* 원형 메뉴 아이템들 */}
      {SCREENS.map((s, i) => {
        const a = i * STEP - offset;
        const r = (a * Math.PI) / 180;
        const op = Math.max(0, 1 - (Math.abs(a) / 34) ** 2);
        const isCur = i === current;
        const isHere = s.key === active;
        const badgeCount = badges[s.key] ?? 0;

        return (
          <button
            key={s.key}
            type="button"
            data-key={s.key}
            aria-label={s.label}
            aria-current={isHere ? 'page' : undefined}
            className={`dial-item ${isCur ? 'cur' : ''} ${isHere ? 'here' : ''}`}
            style={{
              left: CX + R * Math.cos(r) - ITEM_SIZE / 2,
              top: cy + R * Math.sin(r) - ITEM_SIZE / 2,
              opacity: op,
              pointerEvents: op < 0.25 ? 'none' : 'auto',
              transition,
            }}
            onClick={() => {
              if (suppressClick.current) {
                suppressClick.current = false;
                return;
              }
              setOffset(i * STEP);
              onChange(s.key);
            }}
          >
            <ScreenIcon k={s.key} />
            <span>{s.label}</span>
            {badgeCount > 0 && (
              <b className="dial-badge" aria-label={`알림 ${badgeCount}건`}>
                {badgeCount > 9 ? '9+' : badgeCount}
              </b>
            )}
          </button>
        );
      })}
      {/* 고정 버튼 (SOS) — 다이얼 끌기와 섞이지 않게 포인터 이벤트를 여기서 끊는다 */}
      {extra && (
        <div className="dial-extra" onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}>
          {extra}
        </div>
      )}
    </nav>
  );
}
