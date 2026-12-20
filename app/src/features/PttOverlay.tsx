import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useGateway } from '../athena';
import { useTac } from '../core/tactical';
import { TapHold } from './pttGesture';

/** 진동 피드백 (지원 기기만 — iOS Safari 는 무시) */
function vibrate(ms: number) {
  try { navigator.vibrate?.(ms); } catch { /* 미지원 */ }
}

/**
 * 지도 위 접이식 미니 PTT.
 * - 접힌 상태: 지도 좌상단(상단 상태 막대 바로 아래) FS '화력·유도' 알약 옆에 `📻 PTT · {현재 채널}` 알약 하나만 둔다 (지도 가림 최소화).
 * - 짧은 탭: 송신하지 않고 채널·스피커·기록 메뉴를 펼치거나 접는다.
 * - 180ms 이상 길게 누름: 진동과 함께 바로 송신 시작(빨간 펄스 `● 1s`), 손을 떼면 종료.
 * - 펼친 패널의 큰 PTT 버튼은 누르는 즉시 송신한다.
 */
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
  const starting = ptt.starting && !txActive;
  const active = txActive || rxActive;

  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => tick(n => n + 1), 250);
    return () => window.clearInterval(t);
  }, [active]);
  const sec = (from: number) => Math.max(0, Math.floor((Date.now() - from) / 1000));
  const txSec = txActive && ptt.tx ? sec(ptt.tx.startedAt) : 0;
  const rxName = rxActive ? (floor.speaker.callsign || floor.speaker.display_name) : '';
  const rxSec = rxActive ? sec(floor.started_at) : 0;

  // 접힌 알약: 기본은 닫힘. 짧은 탭으로 펼침/접기.
  const [open, setOpen] = useState(false);

  // 제스처 타이머 콜백은 한 번만 만들고, 최신 ptt 콜백·교신망은 ref 로 읽는다.
  const startRef = useRef(ptt.start); startRef.current = ptt.start;
  const stopRef = useRef(ptt.stop); stopRef.current = ptt.stop;
  const unlockRef = useRef(ptt.unlock); unlockRef.current = ptt.unlock;
  const netIdRef = useRef(netId); netIdRef.current = netId;
  const gesture = useRef<TapHold | null>(null);
  if (!gesture.current) {
    gesture.current = new TapHold(() => {
      vibrate(35);
      startRef.current(netIdRef.current);
    });
  }
  useEffect(() => () => gesture.current?.dispose(), []);

  const pillDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* 합성 이벤트·미지원 */ }
    gesture.current!.down(e.pointerId);
    void unlockRef.current(); // 첫 제스처에서 수신 오디오 잠금을 푼다
  };
  const pillUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const r = gesture.current!.up(e.pointerId);
    if (r === 'hold') { stopRef.current(); return; }
    if (r === 'tap') { setOpen(o => !o); void unlockRef.current(); }
  };
  const pillCancel = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (gesture.current!.up(e.pointerId, true) === 'hold') stopRef.current();
  };
  const pillKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    setOpen(o => !o);
    void unlockRef.current();
  };

  return (
    <div className={`ptt-dock ${open ? 'open' : ''}`}>
      <button type="button"
        className={`ptt-pill ${txActive ? 'tx' : rxActive ? 'rx' : starting ? 'starting' : ''} ${open ? 'open' : ''}`}
        aria-expanded={open} aria-haspopup="true"
        aria-label={txActive ? `PTT 송신 중 ${txSec}초`
          : rxActive ? `PTT 수신 중 ${rxName}`
            : 'PTT — 짧게 탭하면 메뉴, 길게 누르면 송신'}
        title="짧게 탭: 채널·스피커 메뉴 · 길게 누름: 송신"
        style={{ touchAction: 'none' }}
        onPointerDown={pillDown} onPointerUp={pillUp} onPointerCancel={pillCancel} onLostPointerCapture={pillCancel}
        onKeyDown={pillKey} onContextMenu={e => e.preventDefault()}>
        {txActive ? (
          <>
            <span className="ptt-pill-dot" aria-hidden="true">●</span>
            <b>{txSec}s</b>
            <span className="ptt-pill-sub">송신</span>
          </>
        ) : rxActive ? (
          <>
            <span aria-hidden="true">📻</span>
            <b>{rxName}</b>
            <span className="ptt-pill-sub">수신 {rxSec}s</span>
          </>
        ) : starting ? (
          <>
            <span aria-hidden="true">📻</span>
            <b>연결 중…</b>
          </>
        ) : (
          <>
            <span aria-hidden="true">📻</span>
            <b>PTT</b>
            <span className="ptt-pill-net">· {netName}</span>
            <span className="ptt-pill-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
          </>
        )}
      </button>

      {open && (
        <div className="ptt-panel" role="region" aria-label="PTT 메뉴">
          <div className="ptt-panel-head">
            <span className="ptt-panel-title"><span aria-hidden="true">📻</span> PTT <em>· {netName}</em></span>
            <button type="button" className="ptt-collapse" onClick={() => setOpen(false)} aria-label="PTT 메뉴 접기">✕ 접기</button>
          </div>
          {ptt.audioLocked && !ptt.muted && (
            <button type="button" className="ptt-unlock" onClick={() => { void ptt.unlock(); }}>🔊 탭하여 스피커 켜기</button>
          )}
          {rxActive && (
            <div className="ptt-speaker rx">
              <b>{rxName}</b>
              <span>{floor.speaker.unit_name || floor.speaker.unit_callsign || ''}</span>
              <em>수신 {rxSec}s</em>
            </div>
          )}
          {txActive && <div className="ptt-speaker tx"><b>송신 중</b><em>{txSec}s / 60s</em></div>}
          {starting && <div className="ptt-speaker">연결 중…</div>}
          <div className="ptt-chips" role="tablist" aria-label="교신망">
            {list.map(n => (
              <button key={n.id} type="button" role="tab" aria-selected={n.id === netId} className={`ptt-chip ${n.id === netId ? 'on' : ''}`}
                onClick={() => ptt.setNetId(n.id, n.name)}>{n.name}</button>
            ))}
          </div>
          <div className="ptt-controls">
            <button type="button" className="ptt-side ptt-mute" aria-pressed={ptt.muted} onClick={() => ptt.setMuted(!ptt.muted)}>
              {ptt.muted ? '🔇 OFF' : '🔊 ON'}
            </button>
            <button type="button" className={`ptt-fab ${txActive ? 'tx' : ''} ${rxActive ? 'rx' : ''} ${starting ? 'starting' : ''}`}
              aria-label="PTT 송신 (누르고 말하기)" style={{ touchAction: 'none' }}
              onPointerDown={e => { e.preventDefault(); try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* 합성 이벤트·미지원 */ } vibrate(20); ptt.start(netId); }}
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
      )}
    </div>
  );
}
