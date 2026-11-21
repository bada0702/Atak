import { useEffect, useMemo } from 'react';
import { useTac } from '../core/tactical';
import type { SharedObject } from '../types';

/**
 * 관리자 긴급 알림: 나(내 제대)에게 온, 아직 확인하지 않은 알림을 화면 전체로 띄운다.
 * '확인'을 눌러야 닫히고, 확인은 서버에 수신 확인(ack)으로 남는다 (오프라인이면 보낼 함에 쌓였다가 전송).
 * 24시간 지난 알림은 다시 띄우지 않는다.
 */
const LEVEL = {
  urgent: { ko: '긴급', cls: 'urgent' },
  warning: { ko: '경고', cls: 'warning' },
  info: { ko: '공지', cls: 'info' },
} as const;
const MAX_AGE = 24 * 3600_000;

/** 경보음 (외부 파일 없이 WebAudio 로 짧게 세 번) */
function beep() {
  try {
    const ctx = new AudioContext();
    for (let i = 0; i < 3; i++) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 880;
      g.gain.value = 0.25;
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.35);
      o.stop(ctx.currentTime + i * 0.35 + 0.2);
    }
    setTimeout(() => ctx.close(), 1500);
  } catch { /* 소리를 낼 수 없는 환경 (사용자 조작 전 자동재생 차단 등) */ }
}

export function AlertOverlay() {
  const tac = useTac();
  const me = tac.session.user;
  const alert = useMemo(() => Object.values(tac.objects)
    .filter((o): o is SharedObject => o.kind === 'alert'
      && tac.now - Date.parse(o.created_at) < MAX_AGE
      && (!Array.isArray(o.data.units) || (o.data.units as string[]).includes(me.unit_id))
      && !o.data.acks?.some(a => a.user_id === me.id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))[0], [tac.objects, tac.now, me.id, me.unit_id]);

  const id = alert?.id;
  useEffect(() => {
    if (!id) return;
    beep();
    try { navigator.vibrate?.([400, 150, 400, 150, 800]); } catch { /* 진동 없음 */ }
  }, [id]);

  if (!alert) return null;
  const lv = LEVEL[(alert.data.level as keyof typeof LEVEL) || 'urgent'] || LEVEL.urgent;
  return (
    <div className={`alert-overlay ${lv.cls}`} role="alertdialog" aria-modal="true" aria-labelledby="alert-title">
      <div className="alert-card">
        <div id="alert-title" className="alert-level">{lv.ko} 알림</div>
        <p className="alert-text">{String(alert.data.text || '')}</p>
        <div className="alert-meta">{alert.callsign || alert.author_name} · {new Date(alert.created_at).toLocaleString('ko-KR', { hour12: false })}</div>
        <button type="button" className="btn btn-primary alert-ok" onClick={() => tac.ack(alert.id)}>확인</button>
      </div>
    </div>
  );
}
