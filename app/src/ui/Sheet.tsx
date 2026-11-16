import { useEffect, useRef, useState, type ReactNode } from 'react';

/** 떠 있는 유리 시트. 가로 화면에서는 오른쪽, 세로 화면에서는 아래에서 올라온다. */
export function Sheet({ eyebrow, title, tone, onClose, children, footer, wide }: {
  eyebrow?: string; title: ReactNode; tone?: 'danger' | 'accent' | 'warn'; onClose(): void;
  children: ReactNode; footer?: ReactNode; wide?: boolean;
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div className="sheet-veil" onPointerDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <section className={`sheet lg ${tone || ''} ${wide ? 'wide' : ''}`} role="dialog" aria-label={typeof title === 'string' ? title : undefined}>
        <header className="sheet-head">
          <div>
            {eyebrow && <div className="sheet-eyebrow">{eyebrow}</div>}
            <div className="sheet-title">{title}</div>
          </div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="닫기">✕</button>
        </header>
        <div className="sheet-body">{children}</div>
        {footer && <footer className="sheet-foot">{footer}</footer>}
      </section>
    </div>
  );
}

/**
 * 길게 눌러야 실행되는 버튼 (비상·삭제 등 되돌리기 어려운 조작). 누르는 동안 테두리가 차오른다.
 * 실수로 스치거나 주머니 속에서 눌려도 실행되지 않는다.
 */
export function HoldButton({ ms = 1200, onHold, children, className = '', disabled, title }: {
  ms?: number; onHold(): void; children: ReactNode; className?: string; disabled?: boolean; title?: string;
}) {
  const [p, setP] = useState(0);
  const raf = useRef(0);
  const start = useRef(0);
  const done = useRef(false);

  const stop = () => {
    cancelAnimationFrame(raf.current);
    if (!done.current) setP(0);
  };
  const begin = () => {
    if (disabled) return;
    done.current = false;
    start.current = performance.now();
    navigator.vibrate?.(10);
    const tick = () => {
      const v = Math.min(1, (performance.now() - start.current) / ms);
      setP(v);
      if (v >= 1) {
        done.current = true;
        navigator.vibrate?.([30, 30, 80]);
        onHold();
        window.setTimeout(() => setP(0), 300);
        return;
      }
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  return (
    <button type="button" className={`hold ${className}`} disabled={disabled} title={title}
      style={{ ['--hold' as string]: p }}
      onPointerDown={e => { e.preventDefault(); begin(); }} onPointerUp={stop} onPointerLeave={stop} onPointerCancel={stop}
      onContextMenu={e => e.preventDefault()}
      onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) begin(); }}
      onKeyUp={stop}>
      <span className="hold-fill" aria-hidden />
      <span className="hold-label">{children}</span>
    </button>
  );
}

/** 여러 개 중 하나 고르기 (큰 터치 영역) */
export function Seg<T extends string>({ value, options, onChange, className = '' }: {
  value: T; options: { v: T; label: ReactNode; tone?: string }[]; onChange(v: T): void; className?: string;
}) {
  return (
    <div className={`seg ${className}`} role="radiogroup">
      {options.map(o => (
        <button key={o.v} type="button" role="radio" aria-checked={value === o.v}
          className={`${value === o.v ? 'on' : ''} ${o.tone || ''}`} onClick={() => onChange(o.v)}>{o.label}</button>
      ))}
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="fld">
      <span className="fld-label">{label}</span>
      {children}
      {hint && <span className="fld-hint">{hint}</span>}
    </label>
  );
}
