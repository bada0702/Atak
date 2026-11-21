import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

/**
 * 원형 메뉴 — ATHENA 본체 원형 메뉴(src/ui/RadialMenu.tsx)와 같은 형식.
 *   도넛 부채살 + 원형 버튼이 12시 방향에서 시계 방향으로 부채처럼 펼쳐지고,
 *   하위 항목은 같은 자리에서 하위 부채로 다시 펼쳐진다 (가운데 = 뒤로/닫기). 아래 캡션에 항목 이름.
 * 단말용으로 크기를 키웠고, 길게 누른 손가락을 떼지 않고 방향으로 밀었다 떼면 바로 실행된다.
 */
export interface RadialItem {
  key: string;
  label: string;
  icon: ReactNode;
  tone?: 'accent' | 'danger' | 'warn' | 'ok';
  disabled?: boolean;
  onSelect?(): void;
  children?: RadialItem[];
}

interface Props {
  x: number;
  y: number;
  items: RadialItem[];
  title: string;
  subtitle?: string;
  /** 메뉴를 연 손가락이 아직 눌린 상태인가 (길게 누르기로 열었을 때) */
  armed?: boolean;
  onClose(): void;
}

const RADIUS = 72;          // 버튼 중심까지 거리
const ITEM = 40;            // 원형 버튼 지름
const RING_IN = 28;         // 부채살 안쪽 반지름 (가운데 버튼 바깥)
const RING_OUT = RADIUS + ITEM / 2 + 7;
const SIZE = RING_OUT * 2 + 6;
const HALF = SIZE / 2;
const EDGE = 10;
const GAP_DEG = 2.2;        // 부채살 사이 틈

// 12시 방향을 0° 로, 시계 방향으로 잰 각도의 점
const polar = (deg: number, r: number) => {
  const t = (deg * Math.PI) / 180;
  return [HALF + r * Math.sin(t), HALF - r * Math.cos(t)] as const;
};

/** 부채살 한 칸 (도넛 조각) */
function wedgePath(from: number, to: number) {
  const large = to - from > 180 ? 1 : 0;
  const [ox0, oy0] = polar(from, RING_OUT), [ox1, oy1] = polar(to, RING_OUT);
  const [ix1, iy1] = polar(to, RING_IN), [ix0, iy0] = polar(from, RING_IN);
  return `M${ox0} ${oy0} A${RING_OUT} ${RING_OUT} 0 ${large} 1 ${ox1} ${oy1} L${ix1} ${iy1} A${RING_IN} ${RING_IN} 0 ${large} 0 ${ix0} ${iy0} Z`;
}

const BackIcon = <svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" /></svg>;
const CloseIcon = <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>;

export default function RadialMenu({ x, y, items, title, subtitle, armed = false, onClose }: Props) {
  // 하위 메뉴는 키 경로로 기억하고 매번 지금 items 에서 다시 찾는다
  // (메뉴가 열린 뒤 항목 이름이 바뀌어도 — 예: 경로 거리 계산이 끝나면 — 하위 메뉴에 바로 보인다)
  const [path, setPath] = useState<string[]>([]);
  const [hover, setHover] = useState<RadialItem | null>(null);
  const stack: { label: string; items: RadialItem[] }[] = [];
  for (let lv = items, i = 0; i < path.length; i++) {
    const it = lv.find(x => x.key === path[i]);
    if (!it?.children?.length) break;
    stack.push({ label: it.label, items: it.children });
    lv = it.children;
  }
  const pressed = useRef(armed);
  const [openedAt] = useState(() => performance.now());
  const level = stack.length ? stack[stack.length - 1] : { label: title, items };
  const step = 360 / level.items.length;
  const hot = hover ? level.items.find(i => i.key === hover.key) ?? null : null;

  const cx = Math.min(Math.max(x, HALF + EDGE), window.innerWidth - HALF - EDGE);
  const cy = Math.min(Math.max(y, HALF + EDGE), window.innerHeight - HALF - EDGE - 48);
  const captionBelow = cy + HALF + 56 < window.innerHeight;

  const back = () => {
    setHover(null);
    if (stack.length) setPath(p => p.slice(0, stack.length - 1));
    else onClose();
  };
  const choose = (item: RadialItem) => {
    if (item.disabled) return;
    navigator.vibrate?.(14);
    if (item.children?.length) {
      setHover(null);
      setPath(p => [...p.slice(0, stack.length), item.key]);
      return;
    }
    item.onSelect?.();
    onClose();
  };

  // 끌어 고르기: 길게 누른 손가락의 이벤트는 지도로 가므로 창 전체에서 듣는다
  useEffect(() => {
    const at = (px: number, py: number) => {
      const dx = px - cx, dy = py - cy;
      if (Math.hypot(dx, dy) < RING_IN) return null;
      const deg = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
      return level.items[Math.round(deg / step) % level.items.length] ?? null;
    };
    const move = (e: PointerEvent) => {
      if (!pressed.current) return;
      const it = at(e.clientX, e.clientY);
      setHover(h => {
        if (h?.key !== it?.key && it) navigator.vibrate?.(6);
        return it;
      });
    };
    const up = (e: PointerEvent) => {
      if (!pressed.current) return;
      pressed.current = false;
      const it = at(e.clientX, e.clientY);
      if (it) choose(it);           // 가운데에서 떼면 누르기 방식으로 남는다
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') back();
      const n = Number(e.key);
      if (n >= 1 && n <= level.items.length) choose(level.items[n - 1]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className="radial-backdrop"
      onPointerDown={e => { if (e.target === e.currentTarget && !pressed.current) onClose(); }}
      onContextMenu={e => { e.preventDefault(); if (performance.now() - openedAt > 400) onClose(); }}>
      <div key={stack.length} className="radial" role="menu" aria-label={level.label}
        style={{ left: cx - HALF, top: cy - HALF, width: SIZE, height: SIZE }}
        onPointerDown={e => e.stopPropagation()}>
        <div className="radial-disc" />

        {/* 부채살: 각 칸이 12시 방향에서 제자리로 돌아 나오며 펼쳐진다 */}
        <svg className="radial-fan" width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden>
          {level.items.map((item, i) => {
            const mid = i * step;
            return (
              <path key={item.key} d={wedgePath(mid - step / 2 + GAP_DEG, mid + step / 2 - GAP_DEG)}
                className={`radial-wedge${hover?.key === item.key ? ' hot' : ''}${item.tone ? ` tone-${item.tone}` : ''}${item.disabled ? ' disabled' : ''}`}
                style={{ '--from': `${-mid}deg`, animationDelay: `${i * 28}ms` } as CSSProperties}
                onPointerEnter={() => setHover(item)} onPointerLeave={() => setHover(h => (h?.key === item.key ? null : h))}
                onClick={() => choose(item)} />
            );
          })}
        </svg>

        {level.items.map((item, i) => {
          const deg = i * step;
          return (
            // 팔(arm)이 가운데를 축으로 돌며 버튼을 제자리까지 데려간다. 버튼은 반대로 돌아 아이콘이 똑바로 선다.
            <div key={item.key} className="radial-arm"
              style={{ left: HALF, top: HALF, '--a': `${deg}deg`, animationDelay: `${i * 28}ms` } as CSSProperties}>
              <button type="button" role="menuitem" disabled={item.disabled} aria-label={item.label}
                className={`radial-item${item.tone ? ` tone-${item.tone}` : ''}${item.children?.length ? ' has-children' : ''}${hover?.key === item.key ? ' hot' : ''}`}
                style={{ left: -ITEM / 2, top: -RADIUS - ITEM / 2, width: ITEM, height: ITEM, '--a': `${deg}deg`, animationDelay: `${i * 28}ms` } as CSSProperties}
                onPointerEnter={() => setHover(item)} onPointerLeave={() => setHover(h => (h?.key === item.key ? null : h))}
                onFocus={() => setHover(item)} onClick={() => choose(item)}>
                {item.icon}
              </button>
            </div>
          );
        })}

        <button type="button" className="radial-center" onClick={back} aria-label={stack.length ? '뒤로' : '닫기'}>
          {stack.length ? BackIcon : CloseIcon}
        </button>
      </div>

      <div className="radial-caption lg" style={{ left: cx, top: captionBelow ? cy + HALF + 4 : cy - HALF - 52 }}
        onPointerDown={e => e.stopPropagation()}>
        <strong>{hot ? hot.label : level.label}</strong>
        <span>
          {hot
            ? hot.disabled ? '사용할 수 없음' : hot.children?.length ? '하위 메뉴' : '누르거나 밀었다 떼기'
            : stack.length ? title : subtitle}
        </span>
      </div>
    </div>
  );
}
