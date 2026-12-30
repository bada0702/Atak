import { useEffect, useState, useSyncExternalStore } from 'react';
import { useGateway } from '../athena';
import { api, ApiError } from '../core/api';
import { useTac, type Theme } from '../core/tactical';
import { ROLE_KO, type Profile, type Role, type SessionInfo } from '../types';
import { Eyebrow } from '../ui/common';
import { Field, Seg } from '../ui/Sheet';
import OfflineMaps from '../ui/OfflineMaps';
import type { BBox } from '../core/offlineMap';
import { Page, PageTabs } from './Pages';
import { refreshToken, tokenExpiry } from '../session';
import ServerPanel from './ServerPanel';
import { changeGatewayAddress, gatewayAddress, isNative } from '../native';
import { meshService } from '../core/meshcore/meshService';
import { LINK_MODE_KO } from '../core/meshcore/linkRouter';

/**
 * 설정: 탭으로 나눈다 — 계정(개인 정보·비밀번호·로그아웃) · 소속·보직 · 화면·통신 · 오프라인 지도 · ATHENA 연동(멀티캐스트).
 * 마지막으로 본 탭은 단말에 기억한다.
 * 아이디·비밀번호를 바꿀 때는 현재 비밀번호를 확인한다.
 * 소속·보직은 권한에 걸리는 값이라 서버가 범위를 정한다:
 *   관리자 = 전부 · 지휘자 = 자기 계통 안에서 소속 이동, 대원으로 내려오기 · 대원 = 볼 수만 있다.
 */
type SettingsTab = 'account' | 'post' | 'display' | 'map' | 'link';
const TABS: { k: SettingsTab; ko: string }[] = [
  { k: 'account', ko: '계정' }, { k: 'post', ko: '소속·보직' }, { k: 'display', ko: '화면·통신' },
  { k: 'map', ko: '오프라인 지도' }, { k: 'link', ko: 'ATHENA 연동' },
];
const TAB_KEY = 'athena_settings_tab';

export default function Settings({ onClose, mapBounds }: { onClose?: () => void; mapBounds(): BBox | null }) {
  const tac = useTac();
  const { ctl, link } = tac;
  const me = tac.session.user;
  const role = me.role as Role;
  const [busy, setBusy] = useState(false);
  const [tab, setTabState] = useState<SettingsTab>(() => {
    try {
      const v = localStorage.getItem(TAB_KEY) as SettingsTab | null;
      return v && TABS.some(t => t.k === v) ? v : 'account';
    } catch { return 'account'; }
  });
  const setTab = (t: SettingsTab) => {
    setTabState(t);
    try { localStorage.setItem(TAB_KEY, t); } catch { /* 무시 */ }
  };

  const [profile, setProfile] = useState({ username: me.username, display_name: me.display_name, callsign: me.callsign || '', current: '' });
  const [pw, setPw] = useState({ current: '', next: '', again: '' });
  const [post, setPost] = useState({ unit_id: me.unit_id, role });

  const save = async (body: Record<string, unknown>, ok: string | ((res: Partial<SessionInfo>) => string)): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await api<Partial<SessionInfo>>(tac.token, '/api/me', { method: 'PATCH', body: JSON.stringify(body) });
      ctl.updateSession(res);
      tac.reloadUnits();
      tac.toast(typeof ok === 'string' ? ok : ok(res), 'ok');
      return true;
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const idChanged = profile.username.trim() !== me.username;
  const saveProfile = async () => {
    if (!profile.username.trim() || !profile.display_name.trim()) return tac.toast('아이디와 이름을 넣으세요', 'warn');
    if (idChanged && !profile.current) return tac.toast('아이디를 바꾸려면 현재 비밀번호를 넣으세요', 'warn');
    const done = await save({
      display_name: profile.display_name.trim(), callsign: profile.callsign.trim() || null,
      ...(idChanged ? { username: profile.username.trim(), current_password: profile.current } : {}),
    }, idChanged ? '아이디·개인 정보 변경' : '개인 정보 변경');
    if (done) setProfile(p => ({ ...p, current: '' }));
  };
  const savePassword = async () => {
    if (!pw.current) return tac.toast('현재 비밀번호를 넣으세요', 'warn');
    if (pw.next.length < 8) return tac.toast('새 비밀번호는 8자 이상', 'warn');
    if (pw.next !== pw.again) return tac.toast('새 비밀번호가 서로 다릅니다', 'warn');
    const done = await save({ current_password: pw.current, new_password: pw.next }, '비밀번호 변경 · 다른 단말은 다시 로그인해야 합니다');
    if (done) setPw({ current: '', next: '', again: '' });
  };

  // 소속·보직: 고를 수 있는 범위
  const all = tac.units?.all || [];
  const unitChoices = all;
  const roleChoices: Role[] = role === 'admin' ? ['member', 'leader', 'admin'] : role === 'leader' ? ['member', 'leader'] : ['member'];
  const postChanged = post.unit_id !== me.unit_id || post.role !== role;
  // 지휘자가 자기 계통 밖으로 옮기면 승인 뒤 대원으로 편입된다
  const leavesCommand = role === 'leader' && post.unit_id !== me.unit_id && !tac.canCommand(post.unit_id);
  const pendingId = me.pending_unit_id || null;
  const cancelJoin = async () => {
    if (await save({ unit_id: me.unit_id }, '소속 변경 요청 취소')) setPost(p => ({ ...p, unit_id: me.unit_id }));
  };
  const savePost = async () => {
    if (leavesCommand && !window.confirm(`${tac.unitName(post.unit_id)}(으)로 옮기면 승인 뒤 대원으로 편입됩니다. 계속할까요?`)) return;
    if (post.role !== role && roleChoices.indexOf(post.role) < roleChoices.indexOf(role)
      && !window.confirm(`보직을 ${ROLE_KO[post.role]}(으)로 내리면 스스로 되돌릴 수 없습니다. 계속할까요?`)) return;
    const done = await save({
      ...(post.unit_id !== me.unit_id ? { unit_id: post.unit_id } : {}),
      ...(post.role !== role ? { role: post.role } : {}),
    }, res => (res.user?.pending_unit_id ? `${tac.unitName(res.user.pending_unit_id)} 편입 요청 · 그 제대 지휘자가 승인하면 옮겨집니다` : '소속·보직 변경'));
    if (done) setPost(p => ({ ...p, unit_id: me.unit_id }));
  };

  return (
    <Page eyebrow="SETTINGS" title="설정" className={`settings settings-${tab}`} onClose={onClose}
      sub={`· ${me.callsign || me.display_name} · ${ROLE_KO[role] || role}`}
      tabs={
        <PageTabs className="settings-tabs" label="설정 항목" value={tab} onChange={setTab}
          items={TABS.map(t => (t.k === 'post' && pendingId ? { ...t, badge: 1 } : t))} />
      }>
      {tab === 'account' && <>
      <section className="lg panel">
        <Eyebrow right={<span className="mono">TN {me.tn || '-'}</span>}>ACCOUNT · 개인 정보</Eyebrow>
        <div className="scroll">
          <Field label="아이디" hint="로그인할 때 쓰는 이름 (영문·숫자·_-.)">
            <input className="fld-input" value={profile.username} autoCapitalize="none" autoComplete="username" maxLength={32}
              onChange={e => setProfile({ ...profile, username: e.target.value })} />
          </Field>
          <Field label="이름">
            <input className="fld-input" value={profile.display_name} maxLength={40} onChange={e => setProfile({ ...profile, display_name: e.target.value })} />
          </Field>
          <Field label="호출부호">
            <input className="fld-input" value={profile.callsign} maxLength={24} onChange={e => setProfile({ ...profile, callsign: e.target.value })} />
          </Field>
          {idChanged && (
            <Field label="현재 비밀번호 (아이디 변경 확인)">
              <input className="fld-input" type="password" autoComplete="current-password" value={profile.current}
                onChange={e => setProfile({ ...profile, current: e.target.value })} />
            </Field>
          )}
        </div>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={saveProfile}>개인 정보 저장</button>
      </section>

      <section className="lg panel">
        <Eyebrow>PASSWORD · 비밀번호 변경</Eyebrow>
        <div className="scroll">
          <Field label="현재 비밀번호">
            <input className="fld-input" type="password" autoComplete="current-password" value={pw.current} onChange={e => setPw({ ...pw, current: e.target.value })} />
          </Field>
          <Field label="새 비밀번호 (8자 이상)">
            <input className="fld-input" type="password" autoComplete="new-password" value={pw.next} onChange={e => setPw({ ...pw, next: e.target.value })} />
          </Field>
          <Field label="새 비밀번호 확인">
            <input className="fld-input" type="password" autoComplete="new-password" value={pw.again} onChange={e => setPw({ ...pw, again: e.target.value })} />
          </Field>
          <p className="small muted">바꾸면 이 계정으로 로그인한 다른 단말은 모두 로그아웃됩니다. 이 단말은 그대로 유지됩니다.</p>
        </div>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={savePassword}>비밀번호 변경</button>
        <div className="divider" />
        <button type="button" className="btn" onClick={ctl.logout}>로그아웃</button>
      </section>
      <TokenPanel />
      </>}

      {/* ATHENA 연동: 본체 연결·연결 상태·멀티캐스트·AI 를 한 곳에 (본체 연결·상태·AI 는 관리자만) */}
      {tab === 'link' && (role === 'admin' ? <ServerPanel multicast={<><MulticastPanel /><CotPanel /></>} /> : <><MulticastPanel /><CotPanel /></>)}

      {tab === 'post' && (
      <section className="lg panel">
        <Eyebrow right={<span className="muted">{tac.session.unit?.name || '-'}</span>}>POST · 소속·보직</Eyebrow>
        <div className="scroll">
          <Field label="소속 제대">
            <select className="fld-input" value={post.unit_id} onChange={e => setPost({ ...post, unit_id: e.target.value })}>
              {!unitChoices.some(u => u.id === post.unit_id) && <option value={post.unit_id}>{tac.unitName(post.unit_id)}</option>}
              {unitChoices.map(u => <option key={u.id} value={u.id}>{u.name} ({u.echelon_ko})</option>)}
            </select>
          </Field>
          {pendingId && (
            <div className="join-wait">
              <span><b>{tac.unitName(pendingId)}</b> 편입 승인 대기 중</span>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={cancelJoin}>요청 취소</button>
            </div>
          )}
          <Field label="보직">
            <Seg value={post.role} onChange={(r: Role) => setPost({ ...post, role: r })}
              options={roleChoices.map(r => ({ v: r, label: ROLE_KO[r] }))} />
          </Field>
          <p className="small muted">
            {role === 'admin' ? '관리자는 소속을 바로 바꿉니다. 마지막 관리자는 보직을 내릴 수 없습니다.'
              : role === 'leader' ? '자기 계통 안에서는 바로 옮깁니다. 계통 밖 제대는 그 제대 지휘자가 승인해야 옮겨지고 대원으로 편입됩니다. 보직은 스스로 올릴 수 없습니다.'
              : '소속을 바꾸면 요청이 그 제대 지휘자에게 가고(팀 > 팀원 관리), 승인되면 옮겨져 알파·브라보 같은 팀으로 편성됩니다. 보직은 지휘자·관리자가 바꿉니다.'}
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn btn-primary" disabled={busy || !postChanged} onClick={savePost}>소속·보직 저장</button>
        </div>
      </section>
      )}

      {tab === 'display' && (<>
      <section className="lg panel">
        <Eyebrow>DISPLAY · 화면·통신</Eyebrow>
        <div className="scroll">
          <Field label="화면">
            <Seg value={ctl.theme} onChange={(t: Theme) => ctl.setTheme(t)}
              options={[{ v: 'day', label: '주간' }, { v: 'dusk', label: '기본' }, { v: 'night', label: '야간(적색)' }]} />
          </Field>
          <Field label="통신 프로파일">
            <Seg value={link.profile} onChange={(p: Profile) => ctl.setProfile(p)}
              options={[{ v: 'lte', label: 'LTE · 1초' }, { v: 'sat', label: 'MeshCore · 5초' }]} />
          </Field>
          <p className="small muted">MeshCore(LoRa) 모드는 표적 갱신을 5초씩 묶어 보내고, 원형 메뉴의 경로 미리 계산을 하지 않아 대역폭을 아낍니다.</p>
          {isNative ? <GatewayField /> : <ApkField />}
        </div>
      </section>
      <MeshCorePanel />
      </>)}

      {tab === 'map' && <OfflineMaps mapBounds={mapBounds} />}
    </Page>
  );
}

/**
 * MeshCore(LoRa 메시) — BLE Companion 연결·채널 주입·노드 상태. 기본값은 꺼짐(미연결)이라
 * 연결하지 않으면 앱은 지금처럼 LTE 로만 동작한다. 채널 secret 은 노드에 주고 나면 저장하지 않는다.
 */
function MeshCorePanel() {
  const tac = useTac();
  const snap = useSyncExternalStore(meshService.subscribe, meshService.getSnapshot);
  const st = snap.status;
  const [busy, setBusy] = useState(false);
  const [chanIdx, setChanIdx] = useState(String(st.channelIdx));
  const [chanName, setChanName] = useState(st.channelName ?? '');
  const [secret, setSecret] = useState('');
  useEffect(() => { if (st.channelName && !chanName) setChanName(st.channelName); }, [st.channelName]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setChanIdx(String(st.channelIdx)); }, [st.channelIdx]);

  const doConnect = async () => {
    setBusy(true);
    try {
      const dev = await meshService.pickDevice();
      if (!dev) return;
      const r = await meshService.connect(dev);
      const after = meshService.getSnapshot().status;
      if (r.ok) tac.toast(after.bandOk === false ? 'MeshCore 연결됨 · KR920 대역 밖이라 송신 차단' : 'MeshCore 연결됨', after.bandOk === false ? 'warn' : 'ok', 5000);
      else tac.toast(`MeshCore 연결 실패: ${r.reason}`, 'bad', 6000);
    } catch (e) {
      tac.toast(`BLE를 열 수 없습니다: ${e instanceof Error ? e.message : String(e)}`, 'bad', 6000);
    } finally {
      setBusy(false);
    }
  };
  const doDisconnect = async () => {
    setBusy(true);
    try { await meshService.disconnect(); tac.toast('MeshCore 연결 해제', 'ok'); }
    finally { setBusy(false); }
  };
  const doRetry = async () => {
    setBusy(true);
    try {
      const r = await meshService.reconnectNow();
      tac.toast(r.ok ? 'MeshCore 재연결됨' : `재연결 실패: ${r.reason || '알 수 없음'}`, r.ok ? 'ok' : 'bad', 6000);
    } finally { setBusy(false); }
  };
  const doApplyChannel = async () => {
    const idx = Number(chanIdx);
    if (!Number.isInteger(idx) || idx < 1) return tac.toast('채널 인덱스는 1부터입니다 (0 = 공개 채널, 사용 금지)', 'warn', 5000);
    if (st.maxChannels != null && idx >= st.maxChannels) return tac.toast(`이 기기의 채널 수는 ${st.maxChannels}개 — 1~${st.maxChannels - 1}만 쓸 수 있습니다`, 'warn', 5000);
    if (!secret.trim()) return tac.toast('16바이트 Secret(32자리 16진수)을 넣으세요', 'warn', 5000);
    setBusy(true);
    try {
      const r = await meshService.applyChannel(idx, chanName, secret);
      if (r.ok) { setSecret(''); tac.toast(`채널 ${idx} 적용됨`, 'ok'); }
      else tac.toast(`채널 적용 실패: ${r.reason}`, 'bad', 6000);
    } finally { setBusy(false); }
  };

  const stateKo = st.ready ? (st.bandOk === false ? '대역 오류' : '연결됨') : st.connecting ? '연결 중' : st.connected ? '초기화 중' : st.configured ? '끊김' : '꺼짐';
  const badge = st.ready && st.bandOk !== false ? 'live' : st.ready ? 'order' : 'off';
  const maxIdx = st.maxChannels != null ? st.maxChannels - 1 : null;
  return (
    <section className="lg panel">
      <Eyebrow right={<span className={`badge ${badge}`}>{stateKo}</span>}>MESHCORE · LoRa 메시 (음영 지역 대체 경로)</Eyebrow>
      <div className="scroll">
        <p className="small muted">
          LTE 가 끊긴 음영 지역에서만 위치·SOS·표적/마커·9-Line MEDEVAC·단문 텍스트를 BLE Companion 노드를 거쳐 LoRa 메시로 보냅니다.
          사진·파일·PTT·삭제는 메시로 보낼 수 없고 LTE 복귀 시 전송됩니다.
        </p>
        <dl className="kv">
          <dt>링크 모드</dt><dd>{LINK_MODE_KO[st.mode]}</dd>
          <dt>노드</dt><dd>{st.deviceName || (st.configured ? '기억된 기기' : '없음')}</dd>
          {st.connected && (
            <>
              <dt>모델·펌웨어</dt><dd className="mono">{[st.model, st.fwVersion || (st.fwVer != null ? `fw ${st.fwVer}` : null)].filter(Boolean).join(' · ') || '-'}</dd>
              <dt>채널</dt><dd className="mono">{st.channelIdx}{st.channelName ? ` · ${st.channelName}` : ' · 이름 없음'}</dd>
              <dt>주파수</dt><dd className="mono">{st.radioFreqMhz != null ? `${st.radioFreqMhz} MHz${st.radioBwKhz ? ` · BW ${st.radioBwKhz}k` : ''}${st.radioSf ? ` · SF${st.radioSf}` : ''}${st.radioCr ? ` · CR4/${st.radioCr}` : ''}` : '-'}</dd>
              <dt>배터리</dt><dd className="mono">{st.batteryPct != null ? `${st.batteryPct}% (${st.batteryMv} mV)` : '-'}</dd>
              <dt>수신 품질</dt><dd className="mono">{st.snrDb != null ? `SNR ${st.snrDb.toFixed(1)} dB` : 'SNR -'}{st.hops != null ? ` · ${st.hops}홉` : ''}</dd>
              <dt>MTU</dt><dd className={`mono ${st.mtuOk === false ? 'warn' : ''}`}>{st.mtu ?? '-'}{st.mtuOk === false ? ` (≥171 필요)` : ''}</dd>
            </>
          )}
          <dt>자동 재연결</dt><dd className={st.autoReconnect ? 'ok' : 'warn'}>
            {st.autoReconnect ? `켜짐 (1·2·4·8·16·32·60초 백오프${st.reconnectAttempts ? ` · 재시도 ${st.reconnectAttempts}/${st.maxReconnectAttempts}` : ''})` : '꺼짐'}
          </dd>
          {st.queueLen > 0 && <><dt>메시 ACK 대기</dt><dd className="mono">{st.queueLen}건</dd></>}
        </dl>
        {st.bandWarning && <p className="small" style={{ color: 'var(--warn)' }}>⚠ {st.bandWarning}</p>}
        {st.bandOk === true && st.radioFreqMhz != null && <p className="small muted mono">KR920 ✓ {st.radioFreqMhz} MHz (920~923 MHz)</p>}
        {st.lastError && !st.bandWarning && <p className="small" style={{ color: 'var(--warn)' }}>{st.lastError}</p>}
        {st.needsManualRetry && <p className="small" style={{ color: 'var(--warn)' }}>자동 재연결 횟수를 넘겼습니다 — '다시 연결'을 누르세요.</p>}
      </div>
      <div className="actions">
        {st.connected || st.connecting ?
          <button type="button" className="btn" disabled={busy} onClick={() => void doDisconnect()}>연결 해제</button>
          : <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void doConnect()}>{busy ? '연결 중…' : 'MeshCore 기기 선택·연결'}</button>}
        {(st.configured || st.connected) && !st.connecting && (
          <button type="button" className="btn" disabled={busy} onClick={() => void doRetry()}>다시 연결</button>
        )}
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => meshService.setAutoReconnect(!st.autoReconnect)}>
          자동 재연결 {st.autoReconnect ? '끄기' : '켜기'}
        </button>
      </div>
      <div className="pop-sub">작전 채널 (1~{maxIdx != null ? maxIdx : 'max-1'}, 0번 공개 채널은 사용 금지)</div>
      <div className="scroll">
        <div className="fld-grid">
          <Field label="채널 인덱스" hint={maxIdx != null ? `1~${maxIdx}` : '기기 연결 후 max_channels 로 확인'}>
            <input className="fld-input mono" inputMode="numeric" value={chanIdx} disabled={!st.connected}
              onChange={e => setChanIdx(e.target.value.replace(/\D/g, ''))} placeholder="1" />
          </Field>
          <Field label="채널 이름" hint="'#이름' 해시태그 채널 금지">
            <input className="fld-input mono" value={chanName} disabled={!st.connected} maxLength={32}
              onChange={e => setChanName(e.target.value)} placeholder="ATAK-OP-7B" />
          </Field>
        </div>
        <Field label="채널 Secret (16바이트 · 32자리 hex)" hint="노드에 주입한 뒤 저장하지 않습니다. 전부 0·공개 기본키는 거부됩니다">
          <input className="fld-input mono" type="password" autoComplete="off" value={secret} disabled={!st.connected}
            onChange={e => setSecret(e.target.value)} placeholder="예: 3f9a… (32 hex)" />
        </Field>
        <p className="small muted">Secret 은 CSPRNG 16바이트를 쓰고 지휘소·팀과 같은 값을 노드에 넣습니다. 이 단말에는 남기지 않습니다. 주파수는 920~923 MHz(KR920, 권장 922.1 MHz)로 맞춰야 하며 밖이면 송신이 차단됩니다.</p>
      </div>
      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={busy || !st.connected || !secret.trim()} onClick={() => void doApplyChannel()}>채널 적용</button>
      </div>
    </section>
  );
}

interface McastConfig { enabled: boolean; group: string; port: number; iface: string; ttl: number; send_contacts: boolean; send_positions: boolean }
interface McastStatus {
  config: McastConfig; running: boolean; error: string | null;
  rx: number; tx: number; dropped: number; last_rx_from: string | null; last_rx_age_s: number | null;
  /** 실제 참가한 인터페이스 (자동이면 고른 주소), 이 PC 의 IPv4 주소들 */
  iface_in_use?: string | null; local_ips?: string[]; warning?: string | null;
}
type SendMode = 'none' | 'contacts' | 'positions' | 'both';

/**
 * ATHENA 멀티캐스트 연동. 멀티캐스트는 게이트웨이가 받고 보낸다(브라우저는 UDP 를 못 쓴다).
 * 게이트웨이 전체 설정이라 관리자만 바꾸고, 다른 사용자는 연결 상태만 본다.
 */
function MulticastPanel() {
  const tac = useTac();
  const admin = tac.session.user.role === 'admin';
  const [rev, setRev] = useState(0);
  const { data } = useGateway<McastStatus>(`/api/multicast?r=${rev}`, tac.token, tac.link.profile, 5000);
  const [form, setForm] = useState<McastConfig | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data && !form) setForm(data.config); }, [data, form]);

  const f = form || data?.config;
  const mode: SendMode = f ? (f.send_contacts && f.send_positions ? 'both' : f.send_contacts ? 'contacts' : f.send_positions ? 'positions' : 'none') : 'none';
  const setMode = (m: SendMode) => form && setForm({ ...form, send_contacts: m === 'contacts' || m === 'both', send_positions: m === 'positions' || m === 'both' });

  const apply = async (enabled: boolean) => {
    if (!form) return;
    setBusy(true);
    try {
      const res = await api<McastStatus>(tac.token, '/api/multicast', { method: 'PUT', body: JSON.stringify({ ...form, port: Number(form.port), ttl: Number(form.ttl), enabled }) });
      setForm(res.config);
      setRev(r => r + 1);
      tac.toast(!enabled ? '멀티캐스트 연결 해제' : res.running ? `멀티캐스트 연결 · ${res.config.group}:${res.config.port}` : res.error || '연결 실패', !enabled || res.running ? 'ok' : 'bad');
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
    } finally {
      setBusy(false);
    }
  };

  const st = data;
  const state = !st ? '확인 중' : st.running ? '연결됨' : st.error ? '오류' : '꺼짐';
  return (
    <section className="lg panel">
      <Eyebrow right={<span className={`badge ${st?.running ? 'live' : st?.error ? 'order' : 'off'}`}>{state}</span>}>MULTICAST · ATHENA 연동</Eyebrow>
      <div className="scroll">
        {f && (
          <>
            <div className="fld-grid">
              <Field label="멀티캐스트 주소">
                <input className="fld-input mono" value={f.group} disabled={!admin} inputMode="decimal" placeholder="239.0.0.1"
                  onChange={e => setForm({ ...f, group: e.target.value })} />
              </Field>
              <Field label="포트">
                <input className="fld-input mono" value={String(f.port)} disabled={!admin} inputMode="numeric"
                  onChange={e => setForm({ ...f, port: e.target.value.replace(/\D/g, '') as unknown as number })} />
              </Field>
              <Field label="인터페이스 IP" hint={<>
                비우면 자동{st?.running ? ` (사용 중: ${st.iface_in_use || '기본'})` : ''}. 랜카드가 여럿이면 ATHENA 와 같은 망의 이 PC 주소
                {!!st?.local_ips?.length && (
                  <span className="mc-ips">
                    이 PC: {st.local_ips.map(ip => (
                      <button key={ip} type="button" className={`mc-ip ${f.iface === ip ? 'on' : ''}`} disabled={!admin}
                        onClick={() => setForm({ ...f, iface: ip })}>{ip}</button>
                    ))}
                    <button type="button" className={`mc-ip ${!f.iface ? 'on' : ''}`} disabled={!admin} onClick={() => setForm({ ...f, iface: '' })}>자동</button>
                  </span>
                )}
              </>}>
                <input className="fld-input mono" value={f.iface} disabled={!admin} inputMode="decimal" placeholder="자동"
                  onChange={e => setForm({ ...f, iface: e.target.value })} />
              </Field>
              <Field label="TTL" hint="1 = 같은 망 안에서만">
                <input className="fld-input mono" value={String(f.ttl)} disabled={!admin} inputMode="numeric"
                  onChange={e => setForm({ ...f, ttl: e.target.value.replace(/\D/g, '') as unknown as number })} />
              </Field>
            </div>
            <Field label="ATHENA 로 보내기" hint="모바일 표적(접촉 보고·마커)은 공유 범위가 '전체' 인 것만 보냅니다. 받기는 항상 합니다">
              <Seg<SendMode> value={mode} onChange={m => admin && setMode(m)}
                options={[{ v: 'none', label: '수신만' }, { v: 'contacts', label: '모바일 표적' }, { v: 'positions', label: '팀원 위치' }, { v: 'both', label: '둘 다' }]} />
            </Field>
          </>
        )}
        {st && (
          <p className="small muted mono">
            수신 {st.rx}건{st.last_rx_age_s != null ? ` · 마지막 ${Math.round(st.last_rx_age_s)}초 전 (${st.last_rx_from})` : ''} · 송신 {st.tx}건{st.dropped ? ` · 버림 ${st.dropped}` : ''}
          </p>
        )}
        {st?.error && <p className="small" style={{ color: 'var(--warn)' }}>{st.error}</p>}
        {st?.warning && <p className="small" style={{ color: 'var(--warn)' }}>{st.warning}</p>}
        <p className="small muted">같은 망(같은 멀티캐스트 주소·포트)의 ATHENA·모바일 게이트웨이와 표적을 서로 주고받습니다. 인터페이스는 '자동' 으로 두면 설정을 여러 PC 에서 그대로 써도 각 PC 가 자기 주소로 연결합니다. 상대 PC 방화벽에서 UDP {f?.port ?? 5007} 수신을 허용하세요.</p>
        {!admin && <p className="small muted">멀티캐스트 설정은 관리자만 바꿀 수 있습니다.</p>}
      </div>
      {admin && (
        <div className="actions">
          {st?.config.enabled && <button type="button" className="btn" disabled={busy} onClick={() => apply(false)}>연결 해제</button>}
          <button type="button" className="btn btn-primary" disabled={busy || !form} onClick={() => apply(true)}>{st?.config.enabled ? '다시 연결' : '연결'}</button>
        </div>
      )}
    </section>
  );
}

interface CotConfig {
  enabled: boolean; group: string; port: number; iface: string; ttl: number;
  send_positions: boolean; send_contacts: boolean; send_athena: boolean; receive: boolean;
}
interface CotStatus {
  config: CotConfig; running: boolean; error: string | null; warning: string | null;
  rx: number; tx: number; dropped: number; atak_targets: number; last_rx_age_s: number | null;
  iface_in_use?: string | null; local_ips?: string[];
}
const COT_FLAGS: { k: 'send_positions' | 'send_contacts' | 'send_athena' | 'receive'; label: string }[] = [
  { k: 'send_positions', label: '팀원 위치 보내기' }, { k: 'send_contacts', label: '접촉 보고·마커 보내기' },
  { k: 'send_athena', label: 'ATHENA 표적 보내기' }, { k: 'receive', label: 'ATAK 에서 받기' },
];

/**
 * ATAK 연동 (CoT, 망 안 멀티캐스트). 게이트웨이가 ATAK 기본 SA 그룹으로 위치·표적을 주고받는다.
 * 게이트웨이 전체 설정이라 관리자만 바꾸고, 다른 사용자는 상태만 본다.
 */
function CotPanel() {
  const tac = useTac();
  const admin = tac.session.user.role === 'admin';
  const [rev, setRev] = useState(0);
  const { data: st } = useGateway<CotStatus>(`/api/cot?r=${rev}`, tac.token, tac.link.profile, 5000);
  const [form, setForm] = useState<CotConfig | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (st && !form) setForm(st.config); }, [st, form]);
  const f = form || st?.config;

  const apply = async (enabled: boolean) => {
    if (!form) return;
    setBusy(true);
    try {
      const res = await api<CotStatus>(tac.token, '/api/cot', { method: 'PUT', body: JSON.stringify({ ...form, port: Number(form.port), ttl: Number(form.ttl), enabled }) });
      setForm(res.config);
      setRev(r => r + 1);
      tac.toast(!enabled ? 'ATAK 연동 끔' : res.running ? `ATAK 연동 · ${res.config.group}:${res.config.port}` : res.error || '연결 실패', !enabled || res.running ? 'ok' : 'bad');
    } catch (e) {
      tac.toast(e instanceof ApiError ? e.message : String(e), 'bad');
    } finally {
      setBusy(false);
    }
  };

  const state = !st ? '확인 중' : st.running ? '연결됨' : st.error ? '오류' : '꺼짐';
  return (
    <section className="lg panel">
      <Eyebrow right={<span className={`badge ${st?.running ? 'live' : st?.error ? 'order' : 'off'}`}>{state}</span>}>COT · ATAK 연동</Eyebrow>
      <div className="scroll">
        {f && (
          <>
            <div className="fld-grid">
              <Field label="멀티캐스트 주소" hint="ATAK 기본 239.2.3.1">
                <input className="fld-input mono" value={f.group} disabled={!admin} inputMode="decimal" placeholder="239.2.3.1"
                  onChange={e => setForm({ ...f, group: e.target.value })} />
              </Field>
              <Field label="포트" hint="ATAK 기본 6969">
                <input className="fld-input mono" value={String(f.port)} disabled={!admin} inputMode="numeric"
                  onChange={e => setForm({ ...f, port: e.target.value.replace(/\D/g, '') as unknown as number })} />
              </Field>
              <Field label="인터페이스 IP" hint={`비우면 자동${st?.running ? ` (사용 중: ${st.iface_in_use || '기본'})` : ''}. ATAK 단말과 같은 망의 이 PC 주소`}>
                <input className="fld-input mono" value={f.iface} disabled={!admin} inputMode="decimal" placeholder="자동"
                  onChange={e => setForm({ ...f, iface: e.target.value })} />
              </Field>
              <Field label="TTL" hint="1 = 같은 망 안에서만">
                <input className="fld-input mono" value={String(f.ttl)} disabled={!admin} inputMode="numeric"
                  onChange={e => setForm({ ...f, ttl: e.target.value.replace(/\D/g, '') as unknown as number })} />
              </Field>
            </div>
            <Field label="주고받을 것" hint="접촉 보고·마커는 공유 범위가 '전체' 인 것만 보냅니다. 받은 ATAK 표적은 저장하지 않고 지도에만 보입니다">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {COT_FLAGS.map(({ k, label }) => (
                  <button key={k} type="button" className={`btn btn-sm ${f[k] ? 'btn-on' : ''}`} disabled={!admin} aria-pressed={f[k]}
                    onClick={() => setForm({ ...f, [k]: !f[k] })}>{label}</button>
                ))}
              </div>
            </Field>
          </>
        )}
        {st && (
          <p className="small muted mono">
            ATAK 표적 {st.atak_targets}개 · 수신 {st.rx}건{st.last_rx_age_s != null ? ` · 마지막 ${Math.round(st.last_rx_age_s)}초 전` : ''} · 송신 {st.tx}건{st.dropped ? ` · 버림 ${st.dropped}` : ''}
          </p>
        )}
        {st?.error && <p className="small" style={{ color: 'var(--warn)' }}>{st.error}</p>}
        {st?.warning && <p className="small" style={{ color: 'var(--warn)' }}>{st.warning}</p>}
        <p className="small" style={{ color: 'var(--warn)' }}>CoT 는 암호화되지 않습니다. 망(무전기) 자체 암호화가 있는 곳에서만 켜세요.</p>
        <p className="small muted">ATAK 단말이 이 PC 와 같은 망에 있어야 합니다. ATAK 에서 안 보이면 단말의 TAK 프로토콜을 버전 0(XML)으로 고정하세요. 이 PC 방화벽에서 UDP {f?.port ?? 6969} 수신을 허용하세요.</p>
        {!admin && <p className="small muted">ATAK 연동 설정은 관리자만 바꿀 수 있습니다.</p>}
      </div>
      {admin && (
        <div className="actions">
          {st?.config.enabled && <button type="button" className="btn" disabled={busy} onClick={() => apply(false)}>끄기</button>}
          <button type="button" className="btn btn-primary" disabled={busy || !form} onClick={() => apply(true)}>{st?.config.enabled ? '다시 연결' : '켜기'}</button>
        </div>
      )}
    </section>
  );
}

/** 로그인 토큰: 만료 시각을 보여 주고, 통신이 될 때 만료 전에 새 토큰으로 갱신한다 (만료되면 다시 로그인) */
function TokenPanel() {
  const tac = useTac();
  const [busy, setBusy] = useState(false);
  const exp = tokenExpiry(tac.token);
  const left = exp === null ? null : exp - tac.now;
  const leftKo = left === null ? '-' : left <= 0 ? '만료됨'
    : left >= 86_400_000 ? `${Math.floor(left / 86_400_000)}일 ${Math.floor((left % 86_400_000) / 3_600_000)}시간 남음`
    : `${Math.floor(left / 3_600_000)}시간 ${Math.floor((left % 3_600_000) / 60_000)}분 남음`;
  const renew = async () => {
    setBusy(true);
    try {
      const s = await refreshToken(tac.token);
      tac.ctl.updateSession(s);
      const e = tokenExpiry(s.token);
      tac.toast(`토큰 갱신 · ${e ? new Date(e).toLocaleString('ko-KR', { hour12: false }) : ''} 까지`, 'ok');
    } catch (e) {
      tac.toast(e instanceof ApiError && e.status === 401 ? '토큰이 만료·폐기되어 갱신할 수 없습니다. 다시 로그인하세요' : e instanceof Error ? e.message : String(e), 'bad', 6000);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="lg panel">
      <Eyebrow right={<span className={left !== null && left < 3_600_000 ? 'warn' : 'muted'}>{leftKo}</span>}>TOKEN · 로그인 토큰</Eyebrow>
      <div className="scroll">
        <p className="small muted">만료: {exp ? new Date(exp).toLocaleString('ko-KR', { hour12: false }) : '-'}</p>
        <p className="small muted">만료되면 서버에 다시 로그인해야 합니다. 통신이 될 때 갱신하면 관리자가 정한 유효기간만큼 연장됩니다.</p>
      </div>
      <button type="button" className="btn btn-primary" disabled={busy || !tac.link.online || (left !== null && left <= 0)} onClick={renew}>
        {busy ? '갱신 중…' : tac.link.online ? '토큰 갱신' : '통신 두절 · 갱신 불가'}
      </button>
    </section>
  );
}

/** 앱에서만: 게이트웨이 주소 보기·바꾸기 (IP 가 바뀌어도 재설치 없이) */
function GatewayField() {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => { void gatewayAddress().then(setUrl); }, []);
  return (
    <Field label="게이트웨이 주소" hint="주소를 바꾸면 새 주소에서 다시 로그인합니다.">
      <span className="mono">{url ?? '—'}</span>{' '}
      <button type="button" className="btn btn-sm" onClick={() => void changeGatewayAddress()}>변경</button>
    </Field>
  );
}

/** 브라우저에서만: Android 앱(APK) 받기. 게이트웨이가 build_apk.sh 로 만든 파일을 내려준다 */
function ApkField() {
  const [has, setHas] = useState<boolean | null>(null);
  useEffect(() => {
    fetch('/athena-mobile.apk', { method: 'HEAD', cache: 'no-store' }).then(r => setHas(r.ok), () => setHas(false));
  }, []);
  return (
    <Field label="Android 앱" hint={has === false ? '아직 빌드된 앱이 없습니다. 게이트웨이 PC 에서 build_apk.sh 로 만들어야 합니다.'
      : `설치 후 처음 켤 때 게이트웨이 주소에 ${location.host} 를 입력하세요.`}>
      {has ? <a className="btn btn-sm" href="/athena-mobile.apk" download="athena-mobile.apk">다운받기</a>
        : <button type="button" className="btn btn-sm" disabled>다운받기</button>}
    </Field>
  );
}
