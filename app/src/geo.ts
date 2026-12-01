import { useEffect, useState } from 'react';
import { forward } from 'mgrs';
import { isNative, watchNative } from './native';

export interface Fix {
  lat: number;
  lon: number;
  accuracy: number;
  /** 이동 방향(°). 정지 중이거나 단말이 주지 않으면 null */
  heading: number | null;
  /** m/s */
  speed: number | null;
  /** 고도(m). 단말이 주지 않으면 null */
  alt: number | null;
  time: number;
}

export interface GeoState { fix: Fix | null; error: string | null }

/**
 * 단말 GPS. HTTPS(또는 localhost)에서만 동작한다.
 * background: Android 앱에서 화면이 꺼져도 위치를 받을지 (팀 공유 중일 때만). 브라우저는 무시.
 */
export function useGeolocation(background = false): GeoState {
  const [state, setState] = useState<GeoState>({ fix: null, error: null });
  useEffect(() => {
    if (isNative) {
      return watchNative(
        background,
        l => setState({
          error: null,
          fix: { lat: l.latitude, lon: l.longitude, accuracy: l.accuracy, heading: l.bearing, speed: l.speed, alt: l.altitude ?? null, time: l.time ?? Date.now() },
        }),
        error => setState(s => ({ ...s, error })),
      );
    }
    if (!('geolocation' in navigator)) {
      setState({ fix: null, error: '이 단말은 위치를 지원하지 않습니다' });
      return;
    }
    if (!window.isSecureContext) {
      setState({ fix: null, error: 'HTTPS 접속이 아니라 GPS를 쓸 수 없습니다' });
      return;
    }
    const id = navigator.geolocation.watchPosition(
      p => setState({
        error: null,
        fix: {
          lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy,
          heading: p.coords.heading != null && !Number.isNaN(p.coords.heading) ? p.coords.heading : null,
          speed: p.coords.speed, alt: p.coords.altitude, time: p.timestamp,
        },
      }),
      e => setState(s => ({ ...s, error: e.code === e.PERMISSION_DENIED ? '위치 권한이 거부되었습니다' : '위치를 잡는 중…' })),
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [background]);
  return state;
}

const R_NM = 3440.065;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

export function distanceNm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dp = rad(lat2 - lat1);
  const dl = rad(lon2 - lon1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dl / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(a)));
}

export const distKm = (lat1: number, lon1: number, lat2: number, lon2: number) => distanceNm(lat1, lon1, lat2, lon2) * 1.852;

/** 1NM 미만은 m, 이상은 NM (예: 850m, 3.2NM) */
export const fmtNm = (nm: number) => (nm < 1 ? `${Math.round(nm * 1852)}m` : `${nm.toFixed(1)}NM`);

/** 1NM 미만은 m, 이상은 NM 과 km 함께 (예: 3.20NM (5.9km)) */
export const fmtNmKm = (nm: number) => (nm < 1 ? `${Math.round(nm * 1852)}m` : `${nm.toFixed(2)}NM (${(nm * 1.852).toFixed(1)}km)`);

/** from 에서 본 방위·거리 (예: 045° 3.2NM). from 이 없으면 빈 문자열 */
export function rangeText(lat: number, lon: number, from: { lat: number; lon: number } | null): string {
  if (!from) return '';
  return `${pad3(bearingDeg(from.lat, from.lon, lat, lon))}° ${fmtNm(distanceNm(from.lat, from.lon, lat, lon))}`;
}

export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

/** 출발점에서 방위·거리만큼 간 지점 [lon, lat] */
export function destination(lat: number, lon: number, bearing: number, nm: number): [number, number] {
  const d = nm / R_NM;
  const b = rad(bearing);
  const p1 = rad(lat);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = rad(lon) + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [((deg(l2) + 540) % 360) - 180, deg(p2)];
}

/** 원(작전구역·정확도)을 다각형 좌표로 */
export function circle(lat: number, lon: number, nm: number, steps = 64): [number, number][] {
  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) ring.push(destination(lat, lon, (i / steps) * 360, nm));
  return ring;
}

/** 37°24.118′N 형식 (도·분) */
export function dm(value: number, isLat: boolean): string {
  const hemi = isLat ? (value >= 0 ? 'N' : 'S') : (value >= 0 ? 'E' : 'W');
  const abs = Math.abs(value);
  const d = Math.floor(abs);
  const m = (abs - d) * 60;
  return `${d}°${m.toFixed(3).padStart(6, '0')}′${hemi}`;
}

/** 37°24′12″N 형식 (도·분·초) */
export function dms(value: number, isLat: boolean): string {
  const hemi = isLat ? (value >= 0 ? 'N' : 'S') : (value >= 0 ? 'E' : 'W');
  const abs = Math.abs(value);
  const d = Math.floor(abs);
  const remM = (abs - d) * 60;
  const m = Math.floor(remM);
  const s = Math.round((remM - m) * 60);
  return `${d}°${String(m).padStart(2, '0')}′${String(s).padStart(2, '0')}″${hemi}`;
}

/** MGRS 형식 (예: 52S DG 1234 5678) */
export function mgrs(lat: number, lon: number, digits = 4): string {
  try {
    const raw = forward([lon, lat], digits);
    const m = /^(\d{1,2}[C-X])([A-Z]{2})(\d+)$/.exec(raw);
    if (!m) return raw;
    const half = m[3].length / 2;
    return `${m[1]} ${m[2]} ${m[3].slice(0, half)} ${m[3].slice(half)}`;
  } catch {
    return '--';
  }
}

export const pad3 = (n: number) => String(Math.round(n) % 360).padStart(3, '0');

export function age(fromMs: number, now: number): string {
  const s = Math.max(0, Math.round((now - fromMs) / 1000));
  if (s < 60) return `${s}초`;
  if (s < 3600) return `${Math.floor(s / 60)}분`;
  return `${Math.floor(s / 3600)}시간`;
}

/** 'MM-DD HH:MM' */
export function mdhm(iso?: string): string {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '-';
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export function parseTime(text?: string): number | null {
  if (!text) return null;
  const t = Date.parse(text);
  return Number.isNaN(t) ? null : t;
}
