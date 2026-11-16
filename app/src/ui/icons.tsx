import type { SVGProps } from 'react';

// 폐쇄망 번들용 최소 아이콘 (선 굵기·모서리는 ATHENA 의 lucide 아이콘과 맞춤)
const base = (p: SVGProps<SVGSVGElement>) => ({
  width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, ...p,
});

export const Locate = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="2.5" fill="currentColor" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" /></svg>
);
export const Compass = ({ bearing = 0, ...p }: SVGProps<SVGSVGElement> & { bearing?: number }) => (
  <svg {...base(p)}><g transform={`rotate(${-bearing} 12 12)`}><path d="M12 3l3.5 9h-7z" fill="#ff4040" stroke="none" /><path d="M12 21l-3.5-9h7z" fill="currentColor" stroke="none" opacity=".55" /></g></svg>
);
export const Layers = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M12 3l9 5-9 5-9-5z" /><path d="M3 13l9 5 9-5" /></svg>
);
export const Plus = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M12 5v14M5 12h14" /></svg>;
export const Minus = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M5 12h14" /></svg>;
export const Close = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M6 6l12 12M18 6L6 18" /></svg>;
export const Power = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M12 3v8" /><path d="M6.3 6.8a8 8 0 1 0 11.4 0" /></svg>;
export const Crosshair = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><circle cx="12" cy="12" r="8" /><path d="M12 2v5M12 17v5M2 12h5M17 12h5" /></svg>
);
export const List = (p: SVGProps<SVGSVGElement>) => <svg {...base(p)}><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" /></svg>;

export function BrandMark({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id="bm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#c6ff4d" /><stop offset="1" stopColor="#5fd12e" /></linearGradient>
      </defs>
      <path d="M32 8 L54 54 L32 43 L10 54 Z" fill="none" stroke="url(#bm)" strokeWidth="5" strokeLinejoin="round" />
      <circle cx="32" cy="32" r="4.5" fill="#c6ff4d" />
    </svg>
  );
}
