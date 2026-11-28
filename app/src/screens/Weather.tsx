import { useEffect, useMemo, useRef, useState } from 'react';
import { useGateway, type Environment, type EnvValues } from '../athena';
import { useTac } from '../core/tactical';
import { pad3 } from '../geo';
import { Empty, Eyebrow } from '../ui/common';
import { Page } from './Pages';

/**
 * 해상 기상. 게이트웨이가 Open-Meteo 에서 받은 값만 보여 준다 (파고·주기·바람·시정·기온·습도·수온·해상상태·시간별 예보·운용 영향).
 * 받지 않는 값(기압·조석·주간 예보)은 지어내지 않는다.
 */
interface Props {
  onClose?: () => void;
}

const WAVE_WARN = 2.0; // 파고 주의 기준 (m)
const KT = 1.94384;
const num = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) || v < 0 ? null : Number(v.toFixed(d)));
/** 온도는 영하가 있으므로 num 과 달리 음수를 버리지 않는다 */
const tmp = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Number(v.toFixed(1)));
const show =(v: number | null, unit = '') => (v == null ? '--' : `${v}${unit}`);
const hhmmOf = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso.slice(11, 16) : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const ago = (iso: string | undefined, now: number) => {
  if (!iso) return '';
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  return Number.isFinite(m) ? (m < 1 ? '방금' : m < 60 ? `${m}분 전` : `${Math.floor(m / 60)}시간 전`) : '';
};

type Metric = 'hs' | 'wind' | 'vis' | 'temp';
/** signed: 영하처럼 음수가 있어 0 이 아니라 최저~최고 범위로 그린다 */
const METRIC: Record<Metric, { label: string; unit: string; color: string; warn?: number; signed?: boolean }> = {
  hs: { label: '파고', unit: 'm', color: 'var(--accent)', warn: WAVE_WARN },
  wind: { label: '풍속', unit: 'kt', color: '#c8b98a' },
  vis: { label: '시정', unit: 'km', color: '#9fb4c8' },
  temp: { label: '기온', unit: '°C', color: '#f0a868', signed: true },
};
interface FcPoint { time: string; hs: number | null; wind: number | null; vis: number | null; temp: number | null }

/** 예보 그래프: 실제 너비로 그린다 (늘리지 않아 원·글자가 찌그러지지 않는다) */
function ForecastChart({ points }: { points: FcPoint[] }) {
  const [metric, setMetric] = useState<Metric>('hs');
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(520);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(300, Math.round(el.clientWidth))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const h = 150, padL = 30, padR = 30, topY = 22, botY = 112;
  const m = METRIC[metric];
  const vals = points.map(p => p[metric]);
  const real = vals.filter((v): v is number => v != null);
  const [lo, hi] = m.signed
    ? [Math.min(...real, 0) - 1.5, Math.max(...real, 0) + 1.5] // 0°C 선이 보이게 0 을 범위에 넣는다
    : [0, Math.max(m.warn ? m.warn * 1.25 : 0, ...real) * 1.15 || 1];
  const yOf = (v: number) => botY - ((v - lo) / (hi - lo || 1)) * (botY - topY);
  const step = points.length > 1 ? (w - padL - padR) / (points.length - 1) : 0;
  const xy = vals.map((v, i) => (v == null ? null : { x: padL + i * step, y: yOf(v), v }));
  const line = xy.filter(Boolean).map((p, i) => `${i ? 'L' : 'M'}${p!.x.toFixed(1)} ${p!.y.toFixed(1)}`).join(' ');
  const warnY = m.warn ? yOf(m.warn) : null;
  const zeroY = m.signed && lo < 0 ? yOf(0) : null;

  return (
    <section className="lg panel wx-trend-panel">
      <Eyebrow right={
        <div className="trend-metric-bar">
          {(Object.keys(METRIC) as Metric[]).map(k => (
            <button key={k} type="button" className={`tmb-btn ${metric === k ? 'active' : ''}`} onClick={() => setMetric(k)}>
              {METRIC[k].label} ({METRIC[k].unit})
            </button>
          ))}
        </div>
      }>FORECAST · Open-Meteo 예보</Eyebrow>
      <div className="trend-svg-container" ref={box}>
        <svg className="trend-svg" width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
          <line x1={padL - 8} y1={botY} x2={w - padR + 8} y2={botY} stroke="rgba(255,255,255,0.14)" />
          {zeroY != null && (
            <g>
              <line x1={padL} y1={zeroY} x2={w - padR} y2={zeroY} stroke="#9fb4c8" strokeOpacity="0.6" strokeDasharray="2 3" />
              <text x={padL + 4} y={zeroY - 4} className="chart-warn" style={{ fill: '#9fb4c8' }}>0{m.unit}</text>
            </g>
          )}
          {warnY != null && (
            <g>
              <line x1={padL} y1={warnY} x2={w - padR} y2={warnY} stroke="#f87171" strokeOpacity="0.7" strokeDasharray="4 3" />
              <text x={padL + 4} y={warnY - 4} className="chart-warn">주의 {m.warn}{m.unit}</text>
            </g>
          )}
          {line && <path d={line} fill="none" stroke={m.color} strokeWidth="2.2" />}
          {xy.map((p, i) => p && (
            <g key={i}>
              <text x={p.x} y={p.y - 8} textAnchor="middle" className="chart-val" fill={m.color}>{p.v}</text>
              <circle cx={p.x} cy={p.y} r={3.5} fill="#0b0e11" stroke={m.color} strokeWidth="2" />
            </g>
          ))}
          {points.map((p, i) => (
            <text key={p.time} x={padL + i * step} y={h - 14} textAnchor="middle" className="chart-time">{hhmmOf(p.time)}</text>
          ))}
        </svg>
      </div>
      <div className="hourly-summary-row">
        {points.map(p => (
          <div key={p.time} className={`hs-col ${p.hs != null && p.hs >= WAVE_WARN ? 'warn' : ''}`}>
            <span className="hs-time">{hhmmOf(p.time)}</span>
            <span className="hs-temp">{show(p.hs, 'm')}</span>
            <span className="hs-wind"><small>풍</small> {show(p.wind, 'kt')}</span>
            <span className="hs-wave"><small>시정</small> {show(p.vis, 'km')}</span>
            <span className="hs-wave"><small>기온</small> {show(p.temp, '°C')}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function WeatherScreen({ onClose }: Props) {
  const tac = useTac();
  const { session, link, now } = tac;
  const { data, error } = useGateway<Environment>('/api/weather', session.token, link.profile, 60_000);
  const own = data?.points.find(pt => pt.kind === 'own') || data?.points[0];
  const env: EnvValues | undefined = own?.env;
  const others = (data?.points || []).filter(pt => pt !== own && pt.env?.live);

  const forecast = useMemo<FcPoint[]>(() => {
    const list = (env?.forecast || []).filter(f => Date.parse(f.time) >= now - 3600_000);
    // 3시간 간격으로 최대 8개
    const picked: typeof list = [];
    for (const f of list) {
      const last = picked[picked.length - 1];
      if (!last || Date.parse(f.time) - Date.parse(last.time) >= 3 * 3600_000 - 60_000) picked.push(f);
      if (picked.length >= 8) break;
    }
    return picked.map(f => ({
      time: f.time,
      hs: num(f.hs),
      wind: f.wind_ms == null || f.wind_ms < 0 ? null : Math.round(f.wind_ms * KT),
      vis: num(f.visibility_km, 0),
      temp: tmp(f.air_temp),
    }));
  }, [env?.forecast, now]);

  const hs = num(env?.hs);
  const vis = num(env?.visibility_km);
  const level = (l: string) => (l === 'high' ? 'bad' : l === 'mid' ? 'warn' : 'ok');

  return (
    <Page eyebrow="WEATHER & METOC" title="해상 기상" sub={own ? `· ${own.name}${env?.observed ? ` · ${ago(env.observed, now)} 관측` : ''}` : ''} onClose={onClose} className="weather-page">
      <div className="wx-container">
        {!env?.live ? (
          <section className="lg panel">
            <Empty title="기상 수신 불가">
              {env?.error || error ? `기상 정보를 받지 못했습니다: ${(env?.error || error || '').slice(0, 120)}` : '기상 정보를 확인하는 중입니다.'}
            </Empty>
          </section>
        ) : (
          <>
            <section className="lg panel">
              <Eyebrow right={<span className="mono">SEA STATE {env.sea_state ?? '-'}</span>}>CURRENT · 현재 해상 기상</Eyebrow>
              <div className="marine-quick-grid">
                <div className={`mq-item ${hs != null && hs >= WAVE_WARN ? 'warn' : ''}`}>
                  <div className="mq-label">유의 파고</div>
                  <div className="mq-val"><b>{show(hs)}</b><small>m</small></div>
                  <div className="mq-sub">주기 {show(num(env.period), '초')}</div>
                </div>
                <div className="mq-item">
                  <div className="mq-label">바람</div>
                  <div className="mq-val"><b>{show(num(env.wind_kts, 0))}</b><small>kt</small></div>
                  <div className="mq-sub">{env.wind_cardinal || ''} {env.wind_dir != null ? `${pad3(env.wind_dir)}°` : ''} · {show(num(env.wind_ms), 'm/s')}</div>
                </div>
                <div className="mq-item">
                  <div className="mq-label">시정</div>
                  <div className="mq-val"><b>{show(vis)}</b><small>km</small></div>
                  <div className="mq-sub">{vis != null ? `${(vis / 1.852).toFixed(1)} NM` : ''}</div>
                </div>
                <div className="mq-item">
                  <div className="mq-label">기온</div>
                  <div className="mq-val"><b>{show(tmp(env.air_temp))}</b><small>°C</small></div>
                  <div className="mq-sub">수온 {show(tmp(env.sst), '°C')} · 습도 {show(num(env.humidity, 0), '%')}</div>
                </div>
              </div>
              {!!env.impacts?.length && (
                <div className="wx-impacts">
                  <div className="sub-label">운용 영향</div>
                  {env.impacts.map((m, i) => <div key={i} className={`wx-impact ${level(m.level)}`}>{m.text}</div>)}
                </div>
              )}
            </section>

            {forecast.length > 1
              ? <ForecastChart points={forecast} />
              : <section className="lg panel"><Empty title="예보 없음">이 지점의 시간별 예보가 없습니다.</Empty></section>}

            {others.length > 0 && (
              <section className="lg panel">
                <Eyebrow right={<span className="muted">ATHENA 감시 지점</span>}>WATCH POINTS</Eyebrow>
                <div className="wx-points">
                  {others.map(pt => {
                    const ph = num(pt.env.hs);
                    return (
                      <div key={pt.id} className={`wx-point ${ph != null && ph >= WAVE_WARN ? 'warn' : ''}`}>
                        <b>{pt.name}</b>
                        <span>파고 {show(ph, 'm')}</span>
                        <span>바람 {pt.env.wind_cardinal || ''} {show(num(pt.env.wind_kts, 0), 'kt')}</span>
                        <span>시정 {show(num(pt.env.visibility_km), 'km')}</span>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </Page>
  );
}
