import { useRef } from 'react';
import { api, fileUrlWithToken, useFileUrl } from '../core/api';
import { useTac } from '../core/tactical';
import { bearingDeg, destination, mgrs } from '../geo';
import { ECHELONS, LAND_IDS } from '../map/land';
import { distKm } from './missions';
import { contactMotion, MOVING_ACTIVITY, STATUS, statusOf, targetLabel, TYPE_KO, type SharedObject, type Target } from '../types';
import { geomCenter, hhmm, madeTargetName, type Draft } from './sheets';
import { OPEN_TASK, TASK_PRIORITY_KO, TASK_STATE, TASK_TYPE_KO } from './TaskSheet';

/** 주변 정찰 선회 반경 · 내 위치에서 출발하는 최대 거리 */
const RECON_RADIUS_M = 500;
const RECON_FROM_ME_KM = 20;

/** 'MM-DD HH:MM' */
const mdhm = (iso?: string) => {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '-';
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};

/**
 * 재관측: 같은 접촉 보고(TN·임무 유지)를 새 위치로 옮긴다. 이전 위치는 track 에 남기고,
 * 이전 관측 → 새 관측의 거리·시간으로 평균 이동 방향(8방위로 맞춤)·속도를 계산해 양식에 채운다 (사용자가 확인·수정 후 저장).
 */
export function relocateDraft(o: SharedObject, to: [number, number]): Draft {
  const d = o.data;
  const from = d.geom!.coordinates as [number, number];
  const fromAt = String(d.observed_at || o.created_at);
  const now = new Date().toISOString();
  const track = [...(Array.isArray(d.track) ? d.track : []), { lon: from[0], lat: from[1], at: fromAt }];
  const hours = (Date.parse(now) - Date.parse(fromAt)) / 3.6e6;
  const km = distKm(from[1], from[0], to[1], to[0]);
  let motion: Record<string, unknown> = {};
  if (hours > 1 / 60 && km > 0.01) {
    const unit = d.speed_unit === 'kn' || d.speed_unit === 'kmh' ? d.speed_unit : LAND_IDS.has(String(d.symbol)) ? 'kmh' : 'kn';
    const v = unit === 'kn' ? km / 1.852 / hours : km / hours;
    motion = {
      heading: (Math.round(bearingDeg(from[1], from[0], to[1], to[0]) / 45) % 8) * 45,
      speed: Math.max(0.1, Math.round(v * 10) / 10), speed_unit: unit,
      activity: MOVING_ACTIVITY.includes(String(d.activity)) ? d.activity : '이동',
    };
  }
  const geom = { type: 'Point' as const, coordinates: to };
  // data.geom 도 새 위치로 — data 를 그대로 저장하는 경로(재관측 바로 저장)가 옛 위치를 다시 쓰지 않게
  return { kind: 'contact', geom, id: o.id, data: { ...d, ...motion, geom, track, observed_at: now }, scope: o.scope };
}

/**
 * 표적 상황: 현황 > 위협 표적에서 고른 표적 하나를 두고 ① 표적 정보 ② 현장 현황(접촉 보고) ③ 임무를 한곳에서 다룬다.
 * - 접촉 보고 표적: 그 보고가 곧 현장 현황이다 (고치기·삭제).
 * - ATHENA 표적: 모바일에서 고칠 수 없으므로 target_id 로 연결한 접촉 보고에 현장 정보를 기록·갱신한다.
 * 양식·임무 등록은 기존 시트(ObjectSheet·TaskSheet)를 그대로 쓴다.
 */
export function TargetStatus({ id, targets, onEdit, onTask, onOpenTask, onShowOnMap, onRelocate, onBack }: {
  id: string; targets: Target[];
  onEdit(d: Draft): void; onTask(targetId: string): void; onOpenTask(taskId: string): void;
  onShowOnMap(id: string, at?: [number, number]): void; onRelocate(id: string): void; onBack(): void;
}) {
  const tac = useTac();
  const t = targets.find(x => x.id === id) || null;
  const own = tac.objects[id]?.kind === 'contact' ? tac.objects[id] : null;
  const linked = Object.values(tac.objects)
    .filter(o => o.kind === 'contact' && o.data.target_id === id)
    .sort((a, b) => (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at));
  const report: SharedObject | null = own || linked[0] || null;
  const tasks = Object.values(tac.objects)
    .filter(o => o.kind === 'task' && o.data.target_id === id)
    .sort((a, b) => Number(OPEN_TASK(b)) - Number(OPEN_TASK(a)) || b.created_at.localeCompare(a.created_at));

  // 표적이 ATHENA 목록에서 빠지거나 지워져도 마지막 위치로 지도에서 볼 수 있게 기억해 둔다
  const last = useRef<[number, number] | null>(null);
  if (t) last.current = [t.longitude, t.latitude];
  else if (own?.data.geom) last.current = geomCenter(own.data.geom);
  const at = last.current;

  const d = report?.data || {};
  const photo = useFileUrl(tac.token, d.file?.url) || fileUrlWithToken(tac.token, d.file?.url);
  const st = t ? statusOf(t) : STATUS[String(d.affiliation)] || { color: '#94a3b8', ko: '미분류' };
  const tn = t ? targetLabel(t) : own?.data.tn ? String(own.data.tn) : 'TN 대기';
  const title = t ? (t.name && t.name !== tn ? t.name : TYPE_KO[t.type || ''] || '표적') : own ? madeTargetName(own) : '사라진 표적';
  const mine = report?.author_id === tac.session.user.id;
  const acked = d.acks?.some(a => a.user_id === tac.session.user.id);

  const update = () => {
    if (report && tac.canEdit(report)) {
      onEdit({ kind: 'contact', geom: report.data.geom!, id: report.id, data: report.data, scope: report.scope });
    } else if (t) {
      // ATHENA 표적에 현장 보고를 새로 단다 (남이 쓴 보고를 고칠 권한이 없을 때도 새 보고로 올린다)
      onEdit({ kind: 'contact', geom: { type: 'Point', coordinates: [t.longitude, t.latitude] }, data: {
        target_id: t.id, target_name: tn, label: `${tn} 현장`,
        symbol: t.symbol || t.type || 'ship', affiliation: t.status === 'danger' ? 'enemy' : (t.status || 'enemy'),
      } });
    }
  };
  const canUpdate = (report && tac.canEdit(report)) || !!t;
  // 주변 정찰: 표적 둘레를 한 바퀴 도는 경로. 내 위치가 가까우면(20km 이내) 내 위치에서 출발한다
  const recon = () => {
    if (!at) return;
    const ring = Array.from({ length: 9 }, (_, i) => destination(at[1], at[0], i * 45, RECON_RADIUS_M / 1852));
    const fix = tac.geo.fix;
    const route = fix && distKm(fix.lat, fix.lon, at[1], at[0]) <= RECON_FROM_ME_KM ? [[fix.lon, fix.lat], ...ring] : ring;
    api<{ callsign: string }>(tac.token, '/api/uav', { method: 'POST', body: JSON.stringify({ route, target_id: id }) })
      .then(s => { tac.toast(`${s.callsign} 출격 · ${tn} 주변 ${RECON_RADIUS_M}m 정찰`, 'ok'); onShowOnMap(id, at); })
      .catch(e => tac.toast(e.message, 'warn'));
  };
  const remove = () => {
    if (own && window.confirm('이 접촉 보고(표적)를 삭제하시겠습니까?')) {
      tac.del(own.id);
      tac.toast('표적이 삭제되었습니다', 'ok');
      onBack();
    }
  };

  return (
    <div className="tgt-status">
      <button type="button" className="btn btn-sm tgt-back" onClick={onBack}>← 위협 목록</button>
      <section className="glass panel">
        <div className="tgt-head" style={{ ['--st' as string]: st.color }}>
          <i className="sit-dot" />
          <span className="sit-main"><b>{title}</b><small className="mono">{tn} · {st.ko} · {t ? 'ATHENA 표적' : own ? `접촉 보고 · ${own.callsign || own.author_name}` : '목록에 없음'}</small></span>
          <button type="button" className="btn btn-sm" disabled={!at} onClick={() => onShowOnMap(id, at || undefined)}>지도에서 보기</button>
          <button type="button" className="btn btn-sm" disabled={!at || !tac.link.online} onClick={recon}
            title={tac.link.online ? `드론이 표적 둘레 ${RECON_RADIUS_M}m 를 선회 정찰합니다 (시뮬레이션)` : '통신 두절 중에는 출격할 수 없습니다'}>주변 정찰 출격</button>
        </div>
        {!t && !own && <p className="small muted pad">ATHENA 목록에서 빠졌거나 삭제된 표적입니다. 마지막 위치와 걸린 임무만 보입니다.</p>}
        <dl className="kv">
          {t && <><dt>속력·침로</dt><dd className="mono">{Math.round(t.speed ?? 0)}kn{t.heading != null ? ` · ${String(Math.round(t.heading)).padStart(3, '0')}°` : ''}</dd></>}
          {at && <><dt>위치</dt><dd className="mono">MGRS {mgrs(at[1], at[0], 5)}</dd></>}
          <dt>등록</dt><dd className="mono">{mdhm(t ? t.first_seen : own?.created_at)}</dd>
          <dt>갱신</dt><dd className="mono">{mdhm(t ? t.last_update : own?.updated_at)}</dd>
          {!!own?.data.track?.length && <><dt>이전 관측</dt><dd className="mono">{own.data.track.length}곳 · 마지막 {mdhm(own.data.track[own.data.track.length - 1].at)}</dd></>}
        </dl>
      </section>

      <section className="glass panel">
        <div className="tgt-sec"><b>현장 현황</b>{linked.length > 1 && !own && <small className="muted">보고 {linked.length}건 · 최신</small>}</div>
        {report ? (
          <>
            <dl className="kv">
              {!!d.echelon && <><dt>규모</dt><dd>{ECHELONS.find(e => e.id === d.echelon)?.ko || String(d.echelon)}</dd></>}
              <dt>인원·수량</dt><dd>{d.count != null ? String(d.count) : '-'}</dd>
              <dt>활동</dt><dd>{d.activity ? String(d.activity) : '-'}</dd>
              {contactMotion(d) && <><dt>이동</dt><dd className="mono">{contactMotion(d)!.text}</dd></>}
              <dt>장비</dt><dd>{d.equipment ? String(d.equipment) : '-'}</dd>
              <dt>관측</dt><dd className="mono">{d.observed_at ? mdhm(String(d.observed_at)) : '-'}</dd>
              <dt>보고</dt><dd>{report.callsign || report.author_name} {hhmm(report.updated_at || report.created_at)}{report.pending ? ' · 전송 대기' : ''}</dd>
            </dl>
            {d.note && <p className="obj-note">{d.note}</p>}
            {d.file && (photo
              ? (d.file.mime?.startsWith('video') ? <video className="obj-media" src={photo} controls playsInline /> : <img className="obj-media" src={photo} alt="현장 사진" />)
              : <div className="muted small">첨부 받는 중…</div>)}
          </>
        ) : <p className="small muted pad">현장 보고가 없습니다. 인원·활동·장비·사진을 기록하세요.</p>}
        <div className="sheet-actions">
          <button type="button" className="btn btn-primary" disabled={!canUpdate} onClick={update}
            title={canUpdate ? undefined : '작성자나 지휘자만 고칠 수 있습니다'}>{report && tac.canEdit(report) ? '현황 업데이트' : '현장 보고 작성'}</button>
          {report && !mine && <button type="button" className={`btn ${acked ? 'btn-on' : ''}`} disabled={acked} onClick={() => tac.ack(report.id)}>{acked ? '수신 확인함' : '수신 확인'}</button>}
          {own && tac.canEdit(own) && <button type="button" className="btn" onClick={() => onRelocate(own.id)}
            title="다른 곳에서 다시 발견했을 때: 같은 표적(TN·임무 유지)을 새 위치로 옮기고 지나온 경로를 남깁니다">위치 갱신(재관측)</button>}
          {own && tac.canEdit(own) && <button type="button" className="btn btn-danger-action" onClick={remove}>삭제</button>}
        </div>
      </section>

      <section className="glass panel">
        <div className="tgt-sec"><b>임무 {tasks.length}</b>
          <button type="button" className="btn btn-primary btn-sm" disabled={!t && !own} onClick={() => onTask(id)}>+ 임무 부여</button></div>
        {tasks.map(o => {
          const s = TASK_STATE[String(o.data.status)];
          return (
            <button key={o.id} type="button" className="sit-row" onClick={() => onOpenTask(o.id)}>
              <span className="sit-main">
                <b>{TASK_TYPE_KO[String(o.data.mtype)] || '임무'} · {String(o.data.title || '')}</b>
                <small>담당 {String(o.data.assignee_name || (o.data.assignee_unit ? tac.unitName(String(o.data.assignee_unit)) : '미지정'))} · {TASK_PRIORITY_KO[String(o.data.priority)] || ''} · {mdhm(o.created_at)}</small>
              </span>
              {s && <span className={`chip ${s.tone}`}>{s.ko}</span>}
            </button>
          );
        })}
        {!tasks.length && <p className="small muted pad">걸린 임무가 없습니다. 정찰·감시·추적·차단·공격·방어·나포·검문 임무를 제대에 부여하세요.</p>}
      </section>
    </div>
  );
}
