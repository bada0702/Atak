import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  aoBBox, cancelJob, currentJob, download, estimate, finishedJob, fmtBytes, loadAreas, MAX_TILES, offlineSupported,
  removeArea, storageInfo, subscribe, type BBox, type Layer,
} from '../core/offlineMap';
import { useTac } from '../core/tactical';
import { demNeedsRefresh } from '../map/demTiles';
import { Eyebrow } from './common';
import { Field, Seg } from './Sheet';

/**
 * 설정 > 오프라인 지도: 지역을 골라 지도 타일을 미리 받고, 받은 지역을 관리한다.
 * 받은 지도는 통신이 없어도 그대로 보인다 (서비스 워커가 먼저 찾는다).
 */
type Where = 'view' | 'ao';
const tick = () => [currentJob(), loadAreas().length, finishedJob()] as const;
let snap = tick();
const sub = (f: () => void) => subscribe(() => { snap = tick(); f(); });
const get = () => snap;

export default function OfflineMaps({ mapBounds }: { mapBounds(): BBox | null }) {
  const tac = useTac();
  const ao = tac.session.ao;
  const [job, , finished] = useSyncExternalStore(sub, get);
  const [where, setWhere] = useState<Where>(ao ? 'ao' : 'view');
  const [maxZoom, setMaxZoom] = useState(13);
  const [sat, setSat] = useState(false);
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const [store, setStore] = useState<Awaited<ReturnType<typeof storageInfo>>>(null);
  const areas = loadAreas();

  useEffect(() => { storageInfo().then(setStore).catch(() => setStore(null)); }, [job, areas.length]);

  if (!offlineSupported()) {
    return (
      <section className="lg panel">
        <Eyebrow>OFFLINE MAP · 오프라인 지도</Eyebrow>
        <p className="small muted">HTTPS 로 접속해야 지도를 단말에 받아 둘 수 있습니다.</p>
      </section>
    );
  }

  const bbox: BBox | null = where === 'ao' ? (ao ? aoBBox(ao) : null) : mapBounds();
  // 3D 지형 고도 타일은 작아서 늘 함께 받는다
  // 3D 건물(국가 자료)은 게이트웨이에 있을 때만, 확대 14 를 고르면 함께 받는다
  const layers: Layer[] = [...(sat ? ['vector', 'dem', 'sat'] as Layer[] : ['vector', 'dem'] as Layer[]), ...(tac.session.buildings ? ['bld'] as Layer[] : [])];
  const est = bbox ? estimate(bbox, maxZoom, layers) : null;
  const tooMany = !!est && est.tiles > MAX_TILES;
  const defaultName = where === 'ao' ? `작전구역 (${tac.session.unit?.name || ''})` : `지도 화면 ${new Date().toTimeString().slice(0, 5)}`;

  const start = async () => {
    if (!bbox) return;
    setErr('');
    try {
      await download(tac.token, { name: name || defaultName, bbox, maxZoom, layers });
      setName('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  const remove = async (id: string, label: string) => {
    if (!window.confirm(`'${label}' 오프라인 지도를 지울까요?`)) return;
    await removeArea(id);
    tac.toast('오프라인 지도 삭제', 'ok');
  };

  const pct = job ? Math.round((job.done / Math.max(1, job.total)) * 100) : 0;

  return (
    <section className="lg panel offline-maps">
      <Eyebrow right={store ? <span className="mono">{fmtBytes(store.used)} 사용{store.persisted ? ' · 영구 보관' : ''}</span> : undefined}>
        OFFLINE MAP · 오프라인 지도
      </Eyebrow>
      <div className="scroll">
        {job ? (
          <div className="om-progress">
            <div className="om-bar"><i style={{ width: `${pct}%` }} /></div>
            <div className="small">
              <b>{job.area.name}</b> 받는 중 {job.done.toLocaleString()} / {job.total.toLocaleString()}장 ({pct}%) · {fmtBytes(job.bytes)}
              {job.skipped > 0 && ` · 이미 있음 ${job.skipped.toLocaleString()}`}
              {job.failed > 0 && <span className="warn"> · 실패 {job.failed}</span>}
            </div>
            <button type="button" className="btn" disabled={job.cancelled} onClick={cancelJob}>{job.cancelled ? '멈추는 중…' : '취소'}</button>
            <p className="small muted">앱을 열어 두면 다른 화면으로 가도 계속 받습니다.</p>
          </div>
        ) : (
          <>
            <Field label="받을 지역">
              <Seg value={where} onChange={(w: Where) => setWhere(w)}
                options={[{ v: 'ao', label: ao ? `작전구역 ${ao.radius_nm}NM` : '작전구역 없음' }, { v: 'view', label: '지금 지도 화면' }]} />
            </Field>
            <Field label="최대 확대" hint="높을수록 자세하지만 타일이 4배씩 늘어납니다">
              <Seg value={String(maxZoom)} onChange={(z: string) => setMaxZoom(Number(z))}
                options={[{ v: '11', label: '11 개략' }, { v: '12', label: '12' }, { v: '13', label: '13 기본' }, { v: '14', label: '14 상세' }]} />
            </Field>
            <Field label="위성 사진">
              <Seg value={sat ? 'on' : 'off'} onChange={(v: string) => setSat(v === 'on')}
                options={[{ v: 'off', label: '받지 않음' }, { v: 'on', label: '함께 받기 (용량 큼)' }]} />
            </Field>
            <Field label="이름">
              <input className="fld-input" value={name} maxLength={40} placeholder={defaultName} onChange={e => setName(e.target.value)} />
            </Field>
            {est && (
              <p className={`small ${tooMany ? 'warn' : 'muted'}`}>
                {est.tiles.toLocaleString()}장 · 약 {fmtBytes(est.bytes)}
                {tooMany && ` — 한 번에 ${MAX_TILES.toLocaleString()}장까지 받을 수 있습니다. 범위나 확대를 줄이세요`}
              </p>
            )}
            {where === 'ao' && !ao && <p className="small warn">소속 제대에 작전구역이 없습니다. '지금 지도 화면' 을 고르세요.</p>}
            {err && <p className="small warn">{err}</p>}
            {finished && !err && (
              <p className="small muted">
                마지막 받기: {finished.area.name} {(finished.done - finished.failed).toLocaleString()}장
                {finished.cancelled ? ' (중단됨)' : ' 완료'}{finished.failed ? ` · 실패 ${finished.failed}장 (다시 받으면 채웁니다)` : ''}
                {finished.error ? ` · ${finished.error}` : ''}
              </p>
            )}
            <button type="button" className="btn btn-primary" disabled={!est || tooMany || !tac.link.online} onClick={start}>
              {tac.link.online ? '이 지역 받기' : '통신 두절 — 받을 수 없음'}
            </button>
          </>
        )}

        <div className="divider" />
        <div className="sub-label">받은 지역 {areas.length ? `(${areas.length})` : ''}</div>
        {areas.length === 0 && <p className="small muted">아직 받은 지역이 없습니다. 통신이 없을 때는 받아 둔 지역과 최근 본 곳만 지도가 보입니다.</p>}
        <ul className="om-list">
          {areas.map(a => (
            <li key={a.id}>
              <div>
                <b>{a.name}</b>
                <span className="small muted">
                  확대 {a.maxZoom} · {a.layers.includes('sat') ? '지도+위성' : '지도'}{a.layers.includes('dem') ? '+지형' : ''}{a.layers.includes('bld') && a.maxZoom >= 14 ? '+건물' : ''} · {a.tiles.toLocaleString()}장 · {fmtBytes(a.bytes)} · {a.at.slice(0, 10)}
                  {a.failed > 0 && <span className="warn"> · 빠진 {a.failed}장</span>}
                  {demNeedsRefresh(a) && <span className="warn"> · 지형(30m) 다시 받기 필요 — 등고선이 안 나올 수 있음</span>}
                </span>
              </div>
              <button type="button" className="btn btn-sm" disabled={!!job} onClick={() => remove(a.id, a.name)}>삭제</button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
