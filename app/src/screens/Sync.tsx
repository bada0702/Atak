import { useMemo, useRef, useState } from 'react';
import { useTac } from '../core/tactical';
import type { SharedObject } from '../types';
import { Eyebrow } from '../ui/common';
import { Page } from './Pages';

/**
 * 송수신: 표적(마커·접촉 보고·선·구역)을 주고받는다.
 *  - 게이트웨이에 붙어 있으면(LTE·MeshCore) 보낼 함을 지금 올리고, 서버에서 최신 상황을 다시 받는다.
 *  - 끊겨 있으면 팀원에게 파일로 넘긴다. 브라우저는 폰↔폰 블루투스를 직접 열 수 없으므로
 *    OS 공유 시트(블루투스·Quick Share 등)로 보내고, 받은 쪽은 그 파일을 가져온다.
 *    받은 표적은 보낼 함에 중계로 넣어 두었다가 망이 돌아오면 서버에 올린다(서버에 이미 있으면 덮지 않는다).
 */
const KINDS = ['contact', 'marker', 'line', 'area'] as const;
const KIND_KO: Record<string, string> = { contact: '접촉 보고', marker: '마커', line: '선', area: '구역' };
const FORMAT = 'athena-share';

/** 서버에 아직 없는 첨부(단말 안의 blob)는 상대가 열 수 없으므로 빼고 썸네일만 넘긴다 */
function portable(o: SharedObject): SharedObject {
  const { pending: _p, ...rest } = o;
  const f = o.data.file;
  if (f && (!f.id || !f.url?.startsWith('/api/files/'))) {
    const { file: _f, ...data } = o.data;
    return { ...rest, data } as SharedObject;
  }
  return rest as SharedObject;
}

function parseShare(text: string): SharedObject[] {
  const j = JSON.parse(text);
  if (j?.format !== FORMAT || !Array.isArray(j.objects)) throw new Error('ATHENA 표적 파일이 아닙니다');
  return (j.objects as SharedObject[]).filter(o => o && typeof o.id === 'string' && (KINDS as readonly string[]).includes(o.kind)
    && o.data && typeof o.data === 'object' && !Number.isNaN(Date.parse(o.updated_at)))
    .map(o => {
      // 첨부는 우리 서버 파일 주소만 — 외부 주소면 볼 때 토큰을 붙여 요청하므로 토큰이 샌다
      const f = o.data.file;
      if (!f || (typeof f.url === 'string' && f.url.startsWith('/api/files/'))) return o;
      const { file: _f, ...data } = o.data;
      return { ...o, data } as SharedObject;
    });
}

export default function Sync({ onClose }: { onClose?: () => void }) {
  const tac = useTac();
  const { link, outbox, ctl } = tac;
  const online = link.online;
  const net = link.profile === 'sat' ? 'MeshCore' : 'LTE';

  const list = useMemo(() => Object.values(tac.objects)
    .filter(o => (KINDS as readonly string[]).includes(o.kind))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at)), [tac.objects]);
  const [off, setOff] = useState<Set<string>>(new Set()); // 보내지 않을 것 (기본은 전부 보냄)
  const chosen = list.filter(o => !off.has(o.id));
  const toggle = (id: string) => setOff(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const fileRef = useRef<HTMLInputElement>(null);

  const send = async () => {
    if (!chosen.length) return tac.toast('보낼 표적을 고르세요', 'warn');
    const me = tac.session.user;
    const json = JSON.stringify({ format: FORMAT, v: 1, from: me.callsign || me.display_name, at: new Date().toISOString(), objects: chosen.map(portable) });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const file = new File([json], `athena-targets-${stamp}.json`, { type: 'application/json' });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: `표적 ${chosen.length}건` });
        tac.toast(`표적 ${chosen.length}건 전송`, 'ok');
        return;
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return; // 사용자가 공유 창을 닫음
    }
    // 공유 시트가 없으면(PC·http) 파일로 저장한다 — 블루투스 파일 전송으로 직접 넘긴다
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    tac.toast('공유 시트를 쓸 수 없어 파일로 저장했습니다 · 블루투스로 팀원에게 보내세요', 'info', 6000);
  };

  const receive = async (f: File | undefined) => {
    if (!f) return;
    try {
      const got = parseShare(await f.text());
      const n = tac.receive(got);
      tac.toast(n ? `표적 ${n}건 수신${online ? ' · 서버에 올리는 중' : ' · 망이 돌아오면 서버에 올립니다'}` : '새 표적이 없습니다 (이미 같거나 더 새 판)', n ? 'ok' : 'info', 5000);
    } catch (e) {
      tac.toast(`가져오기 실패: ${e instanceof Error ? e.message : String(e)}`, 'bad');
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const server = (
    <section className="lg panel" key="server">
      <Eyebrow right={<span className={online ? 'ok' : 'muted'}>{online ? `${net} 연결` : '오프라인'}</span>}>SERVER · 서버 송수신</Eyebrow>
      <div className="scroll">
        <p className="small muted">
          {online ? `보낼 함 ${outbox.pending.length}건` : `통신 두절 · 보낼 함 ${outbox.pending.length}건은 망이 돌아오면 자동으로 올리고 최신 상황을 받습니다`}
        </p>
        {outbox.pending.slice(0, 20).map(e => (
          <div key={e.key} className="small">· {e.label}{e.error ? <span className="muted"> ({e.error})</span> : null}</div>
        ))}
      </div>
      <div className="actions">
        <button type="button" className="btn" disabled={!online || ctl.syncing} onClick={() => { if (ctl.resync()) tac.toast('서버에서 표적을 다시 받는 중', 'info'); }}>
          {ctl.syncing ? '받는 중…' : '서버에서 수신'}
        </button>
        <button type="button" className="btn btn-primary" disabled={!online || !outbox.pending.length} onClick={() => { outbox.flush(); tac.toast('업로드 시작', 'info'); }}>
          업로드 ({outbox.pending.length})
        </button>
      </div>
    </section>
  );

  const nearby = (
    <section className="lg panel" key="nearby">
      <Eyebrow right={<span className="muted">{chosen.length}/{list.length}</span>}>NEARBY · 팀원 근거리 송수신 (블루투스)</Eyebrow>
      <div className="scroll">
        <p className="small muted">보내기 → 공유 창에서 블루투스(또는 Quick Share)로 팀원 선택. 받은 팀원은 '파일 가져오기'로 받은 파일을 고릅니다.</p>
        {list.length > 1 && (
          <label className="small"><input type="checkbox" checked={!off.size} onChange={() => setOff(off.size ? new Set() : new Set(list.map(o => o.id)))} /> 전체</label>
        )}
        {list.map(o => (
          <label key={o.id} className="small" style={{ display: 'block' }}>
            <input type="checkbox" checked={!off.has(o.id)} onChange={() => toggle(o.id)} />{' '}
            {KIND_KO[o.kind]} · {o.data.label || String(o.data.tn ?? '') || o.id} <span className="muted">· {o.callsign || o.author_name}{o.pending ? ' · 미전송' : ''}</span>
          </label>
        ))}
        {!list.length && <p className="small muted">보낼 표적이 없습니다</p>}
      </div>
      <div className="actions">
        <button type="button" className="btn" onClick={() => fileRef.current?.click()}>파일 가져오기</button>
        <button type="button" className="btn btn-primary" disabled={!chosen.length} onClick={send}>팀원에게 보내기 ({chosen.length})</button>
      </div>
      <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={e => receive(e.target.files?.[0])} />
    </section>
  );

  return (
    <Page eyebrow="SYNC" title="송수신" className="sync" sub={online ? `${net} 연결됨` : '오프라인 · 근거리 송수신'} onClose={onClose}>
      {online ? [server, nearby] : [nearby, server]}
    </Page>
  );
}
