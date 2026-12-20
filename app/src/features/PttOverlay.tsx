import { useEffect, useState } from 'react';
import { useGateway } from '../athena';
import { useTac } from '../core/tactical';

/** 지도 위 플로팅 PTT: 누르고 있는 동안 송신, 망 칩으로 교신망을 고른다. */
export function PttOverlay() {
  const tac = useTac();
  const ptt = tac.ptt;
  const me = tac.session.user;
  const nets = useGateway<{ nets: { id: string; name: string; joined: boolean }[] }>('/api/nets', tac.token, tac.link.profile, 20_000);

  const list = [
    { id: 'all', name: '전체망' },
    { id: `unit:${me.unit_id}`, name: `${tac.session.unit?.name || '내 제대'} 지휘망` },
    ...(nets.data?.nets || []).filter(n => n.joined).map(n => ({ id: `net:${n.id}`, name: n.name })),
  ];
  // 나간 비밀망이 저장돼 있으면 전체망으로 본다
  const cur = list.find(n => n.id === ptt.netId) || list[0];
  const netId = cur.id;
  const netName = cur.id === ptt.netId ? ptt.netName : cur.name;

  const floor = ptt.floors[netId];
  const rxActive = !!floor && floor.speaker.user_id !== me.id;
  const txActive = ptt.tx?.net_id === netId;
  const active = txActive || rxActive;

  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => tick(n => n + 1), 250);
    return () => window.clearInterval(t);
  }, [active]);
  const sec = (from: number) => Math.max(0, Math.floor((Date.now() - from) / 1000));
  const txSec = txActive && ptt.tx ? sec(ptt.tx.startedAt) : 0;

  return (
    <div className="ptt-dock">
      {ptt.audioLocked && !ptt.muted && (
        <button type="button" className="ptt-unlock" onClick={() => ptt.unlock()}>🔊 탭하여 스피커 켜기</button>
      )}
      <div className="ptt-chips" role="tablist">
        {list.map(n => (
          <button key={n.id} type="button" role="tab" aria-selected={n.id === netId} className={`ptt-chip ${n.id === netId ? 'on' : ''}`}
            onClick={() => ptt.setNetId(n.id, n.name)}>{n.name}</button>
        ))}
      </div>
      {rxActive && (
        <div className="ptt-speaker rx">
          <b>{floor.speaker.callsign || floor.speaker.display_name}</b>
          <span>{floor.speaker.unit_name || floor.speaker.unit_callsign || ''}</span>
          <em>수신 {sec(floor.started_at)}s</em>
        </div>
      )}
      {txActive && <div className="ptt-speaker tx"><b>송신 중</b><em>{txSec}s / 60s</em></div>}
      {ptt.starting && !txActive && <div className="ptt-speaker">연결 중…</div>}
      <div className="ptt-controls">
        <button type="button" className="ptt-side ptt-mute" aria-pressed={ptt.muted} onClick={() => ptt.setMuted(!ptt.muted)}>
          {ptt.muted ? '🔇 OFF' : '🔊 ON'}
        </button>
        <button type="button" className={`ptt-fab ${txActive ? 'tx' : ''} ${rxActive ? 'rx' : ''} ${ptt.starting ? 'starting' : ''}`}
          aria-label="PTT 송신 (누르고 말하기)" style={{ touchAction: 'none' }}
          onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); ptt.start(netId); }}
          onPointerUp={() => ptt.stop()} onPointerCancel={() => ptt.stop()} onLostPointerCapture={() => ptt.stop()}
          onContextMenu={e => e.preventDefault()}>
          <b>{txActive ? `${txSec}s` : 'PTT'}</b>
          <small>{netName}</small>
        </button>
        <button type="button" className={`ptt-side ptt-rec ${ptt.record ? 'on' : ''}`} aria-pressed={ptt.record} onClick={() => ptt.setRecord(!ptt.record)}>
          {ptt.record ? '기록 ON' : '기록'}
        </button>
      </div>
    </div>
  );
}
