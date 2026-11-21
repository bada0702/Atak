import { useEffect, useRef, useState } from 'react';
import { useTac } from '../core/tactical';
import { contactMotion, STATUS, type SharedObject } from '../types';
import { madeTargetName, REQ_KO } from './sheets';
import { TASK_PRIORITY_KO, TASK_TYPE_KO } from './TaskSheet';

/**
 * 들어온 요청·접촉 보고·임무를 오른쪽 위 작은 카드로 알린다 (10초 뒤 저절로 닫힘, 누르면 상세).
 * - 요청·접촉 보고: 남이 새로 올린 것
 * - 임무: 내 제대가 담당인 임무가 새로 생겼거나 '하달' 상태가 됐을 때
 * 앱을 켤 때·재접속 때 지난 기록이 쏟아지지 않게 최근 RECENT_MS 안에 생기거나 바뀐 것만 띄운다
 * (단말·서버 시계 차이를 감안해 넉넉히 5분).
 */
const RECENT_MS = 5 * 60_000;
const SHOW_MS = 10_000;
const MAX = 4;

interface Note { key: string; id: string; kind: string; tag: string; title: string; sub: string; tone: string; until: number }

function describe(o: SharedObject, prevStatus: string | undefined, myUnit: string): Omit<Note, 'key' | 'until'> | null {
  const d = o.data;
  const who = o.callsign || o.author_name;
  if (o.kind === 'request' && prevStatus === undefined) {
    return { id: o.id, kind: o.kind, tag: '요청', tone: d.priority === 'urgent' ? 'bad' : 'warn',
      title: REQ_KO[d.type as keyof typeof REQ_KO] || '지원 요청', sub: who };
  }
  if (o.kind === 'contact' && prevStatus === undefined) {
    const mv = contactMotion(d);
    return { id: o.id, kind: o.kind, tag: '접촉 보고', tone: d.affiliation === 'enemy' ? 'bad' : 'warn',
      title: `${d.tn ? `${d.tn} ` : ''}${madeTargetName(o)}`, sub: `${STATUS[String(d.affiliation)]?.ko || ''}${mv ? ` · ${mv.text}` : ''} · ${who}` };
  }
  if (o.kind === 'task' && d.assignee_unit === myUnit) {
    const assigned = d.status === 'assigned';
    if (prevStatus !== undefined && !assigned) return null; // 이미 본 임무는 '하달'로 바뀔 때만
    return { id: o.id, kind: o.kind, tag: assigned ? '임무 하달' : '새 임무', tone: d.priority === 'urgent' ? 'bad' : 'next',
      title: `${TASK_TYPE_KO[String(d.mtype)] || '임무'} · ${String(d.title || '')}`, sub: `${TASK_PRIORITY_KO[String(d.priority)] || ''} · ${who}` };
  }
  return null;
}

export function IncomingPopups({ onOpen, onOpenTask }: { onOpen(id: string): void; onOpenTask(id: string): void }) {
  const tac = useTac();
  const me = tac.session.user;
  const seen = useRef(new Map<string, string>()); // 객체 id → 마지막으로 본 상태
  const [notes, setNotes] = useState<Note[]>([]);

  useEffect(() => {
    const now = Date.now();
    const fresh: Note[] = [];
    for (const o of Object.values(tac.objects)) {
      if (!['request', 'contact', 'task'].includes(o.kind) || o.author_id === me.id) continue;
      const status = String(o.data.status || '');
      const prev = seen.current.get(o.id);
      if (prev === status) continue;
      seen.current.set(o.id, status);
      if (now - Date.parse(o.updated_at || o.created_at) > RECENT_MS) continue;
      const n = describe(o, prev, me.unit_id);
      if (n) fresh.push({ ...n, key: `${o.id}:${status}`, until: now + SHOW_MS });
    }
    if (!fresh.length) return;
    try { navigator.vibrate?.([80, 60, 80]); } catch { /* 진동 없음 */ }
    setNotes(list => [...fresh, ...list.filter(x => !fresh.some(f => f.id === x.id))].slice(0, MAX));
  }, [tac.objects, me.id, me.unit_id]);

  // 시간이 지난 카드는 닫는다 (tac.now 는 주기적으로 갱신된다)
  const live = notes.filter(n => n.until > tac.now);
  useEffect(() => { if (live.length !== notes.length) setNotes(live); }, [tac.now]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!live.length) return null;
  const close = (key: string) => setNotes(list => list.filter(x => x.key !== key));
  return (
    <div className="incoming" role="status" aria-live="polite">
      {live.map(n => (
        <div key={n.key} className={`incoming-card glass ${n.tone}`}>
          <button type="button" className="incoming-main" onClick={() => { close(n.key); if (n.kind === 'task') onOpenTask(n.id); else onOpen(n.id); }}>
            <span className="incoming-tag">{n.tag}</span>
            <b>{n.title}</b>
            <small>{n.sub}</small>
          </button>
          <button type="button" className="incoming-x" aria-label="알림 닫기" onClick={() => close(n.key)}>×</button>
        </div>
      ))}
    </div>
  );
}
