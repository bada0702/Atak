/// <reference types="vite/client" />

declare module 'mgrs' {
  export function forward(ll: [number, number], precision?: number): string;
  export function toPoint(mgrs: string): [number, number];
}
