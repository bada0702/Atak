/**
 * outbox 항목 ↔ MeshCore(Atak) 바이너리 패킷 변환과 폴백 처리 (설계서 4.6, PR #11).
 *
 *   · buildMeshPacket / encodeMeshEntry — PUT /api/objects/<id> 본문을 0x01~0x05 패킷으로 변환.
 *     허용: 위치(0x01, 별도 경로), SOS(0x02), 표적/마커(0x03), 9-Line MEDEVAC(0x04), 단문 텍스트(0x05).
 *     제외: 사진·파일 첨부, DELETE·기타 경로, 선·면 객체, 그 밖의 종류 → 명시적 사유 문자열.
 *   · flushOutboxEntry — outbox 한 항목의 전송 시도(HTTP → 통신 불가 시 메시 폴백, meshSent 유지,
 *     LTE 복귀 시 같은 ID 로 멱등 재PUT 후 삭제). React 없이 시험할 수 있게 순수 함수로 둔다.
 *
 * 실행 시점 import 는 ./codec.ts 뿐이다 (node --test).
 */
import {
  FLAGS, MEDEVAC_EQUIPMENT_CODES, MEDEVAC_MARKING_CODES, MEDEVAC_NATIONALITY_CODES, MEDEVAC_SECURITY_CODES,
  SOS_URGENCIES, CodecError, affiliationCode, contactSymbolCode, encodePacket, markerSymbolCode, positionStateCode,
  utf8TruncateBytes,
  type AtakPacket, type MedevacPacket, type PositionPacket,
} from './codec.ts';

// ── outbox 항목 모양 (outbox.ts OutboxEntry 와 구조적으로 호환) ────────────────────────────────
export interface MeshOutboxEntry {
  key: string;
  user?: string;
  method: 'PUT' | 'POST' | 'DELETE';
  path: string;
  body?: unknown;
  /** 사진·음성 첨부 — mesh 불가 */
  file?: unknown;
  label: string;
  at: number;
  tries: number;
  error?: string;
  /** mesh 로 보냄 — outbox 에 남겨 두고 LTE 복귀 시 같은 ID 로 멱등 재PUT */
  meshSent?: boolean;
  meshSentAt?: number;
  /** mesh 로 보낼 수 없는 사유 (제외 타입) */
  meshBlocked?: string;
  /** ACK 재전송을 모두 소진해 실패 — LTE 복귀 시 PUT */
  meshFailed?: boolean;
  /** 팀 전달 ACK(ack_status=1) 확인 시각 */
  meshAckedAt?: number;
  meshAttempts?: number;
}

export type MeshBlockReason = 'method' | 'path' | 'file' | 'kind' | 'geometry' | 'empty' | 'too_large' | 'not_object';

export const MESH_BLOCK_KO: Record<MeshBlockReason, string> = {
  method: '메시 모드에서는 객체 공유(PUT)만 보낼 수 없습니다 — LTE 복귀 시 전송',
  path: '메시 모드에서는 객체 공유(PUT /api/objects/<id>)만 보낼 수 있습니다 — LTE 복귀 시 전송',
  file: '사진·파일 첨부는 메시 모드에서 보낼 수 없습니다 — LTE 복귀 시 전송',
  kind: '이 종류의 객체는 메시 모드에서 보낼 수 없습니다 — LTE 복귀 시 전송',
  geometry: '선·면 객체는 메시 모드에서 보낼 수 없습니다 — LTE 복귀 시 전송',
  empty: '보낼 내용이 없어 메시로 보낼 수 없습니다',
  too_large: '내용이 메시 한도(163B)를 넘습니다 — LTE 복귀 시 전송',
  not_object: '공유 객체 본문이 아닙니다 — LTE 복귀 시 전송',
};

/** mesh 로 보낼 수 있는 공유 객체 종류 (설계서 1.3·4.6) */
export const MESH_ALLOWED_KINDS: readonly string[] = ['sos', 'marker', 'contact', 'msg', 'request'];

export type MeshBuildResult =
  | { ok: true; packet: AtakPacket }
  | { ok: false; reason: MeshBlockReason; detail: string };

const fail = (reason: MeshBlockReason, detail?: string): MeshBuildResult =>
  ({ ok: false, reason, detail: detail ?? MESH_BLOCK_KO[reason] });

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function pointOf(geom: unknown): { lat: number; lon: number; coords: [number, number] } | null {
  if (!geom || typeof geom !== 'object') return null;
  const g = geom as { type?: string; coordinates?: unknown };
  if (g.type !== 'Point' || !Array.isArray(g.coordinates) || g.coordinates.length < 2) return null;
  const lon = Number(g.coordinates[0]);
  const lat = Number(g.coordinates[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon, coords: [lon, lat] };
}

const OBJECT_PATH = /^\/api\/objects\/([^/]+)$/;

/** outbox 항목 하나를 메시 패킷으로 바꾼다. 불가하면 사유를 돌려준다 */
export function buildMeshPacket(entry: Pick<MeshOutboxEntry, 'method' | 'path' | 'body' | 'file' | 'label'>): MeshBuildResult {
  if (entry.file) return fail('file');
  if (entry.method !== 'PUT') return fail('method');
  if (!OBJECT_PATH.test(entry.path)) return fail('path');
  const body = entry.body as { kind?: string; data?: Record<string, unknown> } | undefined;
  if (!body || typeof body !== 'object' || typeof body.kind !== 'string' || !body.data || typeof body.data !== 'object') {
    return fail('not_object');
  }
  const kind = body.kind;
  const data = body.data;
  if (kind === 'line' || kind === 'area') return fail('geometry');
  if (!MESH_ALLOWED_KINDS.includes(kind)) return fail('kind', `'${kind}' 객체는 메시로 보낼 수 없습니다 — LTE 복귀 시 전송`);

  // 어떤 종류든 파일 첨부가 본문에 붙어 있으면 메시 불가 (사진 교신 등)
  if (data.file) return fail('file');

  switch (kind) {
    case 'sos': {
      const pt = pointOf(data.geom);
      if (!pt) return fail('geometry', 'SOS 위치(Point)가 없어 메시로 보낼 수 없습니다');
      const urgIdx = typeof data.urgency === 'string' ? SOS_URGENCIES.indexOf(data.urgency) : -1;
      const text = String(data.note ?? data.text ?? '').trim();
      return {
        ok: true,
        packet: {
          kind: 'sos',
          lat: pt.lat,
          lon: pt.lon,
          accuracy: num(data.accuracy),
          urgency: urgIdx >= 0 ? urgIdx : 0,
          text: text || 'SOS',
        },
      };
    }
    case 'marker':
    case 'contact': {
      const pt = pointOf(data.geom);
      if (!pt) return fail('geometry', '점(Point) 위치가 아니어서 메시로 보낼 수 없습니다');
      const aff = affiliationCode((data.affiliation as string | undefined) ?? (data.status as string | undefined));
      const symbol = kind === 'contact'
        ? contactSymbolCode((data.symbol as string | undefined) ?? (data.type as string | undefined))
        : markerSymbolCode(data.icon as string | undefined);
      return {
        ok: true,
        packet: {
          kind: 'marker',
          affiliation: aff,
          objClass: kind === 'contact' ? 2 : 1,
          symbol,
          confidence: Math.max(0, Math.min(100, Math.round(num(data.confidence) ?? 100))),
          lat: pt.lat,
          lon: pt.lon,
          alt: num(data.alt),
          heading: num(data.heading),
          speed: num(data.speed),
          label: String(data.label ?? entry.label ?? ''),
        },
      };
    }
    case 'msg': {
      const text = String(data.text ?? '').trim();
      if (!text) return fail('empty');
      const pt = pointOf(data.geom);
      return { ok: true, packet: { kind: 'text', text, pos: pt ? { lat: pt.lat, lon: pt.lon } : null } };
    }
    case 'request': {
      const isMedevac = data.type === 'medevac';
      const med = data.medevac as Record<string, unknown> | undefined;
      if (isMedevac && med && typeof med === 'object') {
        const pt = pointOf(data.geom) ?? pointOf({ type: 'Point', coordinates: [num(med.pickup && (med.pickup as { lon?: unknown }).lon) ?? NaN, num(med.pickup && (med.pickup as { lat?: unknown }).lat) ?? NaN] });
        if (!pt) return fail('geometry', 'MEDEVAC 픽업 좌표가 없어 메시로 보낼 수 없습니다');
        const urg = (med.urgency && typeof med.urgency === 'object' ? med.urgency : {}) as Record<string, unknown>;
        const urgency: [number, number, number, number, number] = [
          clampByte(urg.A), clampByte(urg.B), clampByte(urg.C), clampByte(urg.D), clampByte(urg.E),
        ];
        const equip = indexOfCode(MEDEVAC_EQUIPMENT_CODES, med.equipment, 0);
        const sec = indexOfCode(MEDEVAC_SECURITY_CODES, med.security, 0);
        const mark = indexOfCode(MEDEVAC_MARKING_CODES, med.marking, 3);
        const natStr = typeof med.nationality === 'string' ? med.nationality.trim() : '';
        const natIdx = (MEDEVAC_NATIONALITY_CODES as readonly string[]).indexOf(natStr);
        const packet: MedevacPacket = {
          kind: 'medevac',
          lat: pt.lat,
          lon: pt.lon,
          urgency,
          equipment: equip,
          litter: clampByte(med.litter),
          ambulatory: clampByte(med.ambulatory),
          security: sec,
          marking: mark,
          nationality: natIdx >= 0 ? natIdx : 5,
          remarks: String(med.remarks ?? ''),
          radio: String(med.radio ?? ''),
        };
        return { ok: true, packet };
      }
      // MEDEVAC 이 아닌 요청: 라벨·비고가 있으면 단문 텍스트로
      const text = String(data.label ?? entry.label ?? data.note ?? '').trim();
      if (!text) return fail('empty');
      const pt = pointOf(data.geom);
      return { ok: true, packet: { kind: 'text', text, pos: pt ? { lat: pt.lat, lon: pt.lon } : null } };
    }
    default:
      return fail('kind');
  }
}

function clampByte(v: unknown): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(255, n);
}

function indexOfCode<T extends string>(codes: readonly T[], v: unknown, fallback: number): number {
  const i = codes.indexOf(String(v ?? '') as T);
  return i >= 0 ? i : fallback;
}

/** ACK(0x06) 를 요구하는 패킷인가 — SOS·MEDEVAC·접촉 보고·텍스트 (위치·하트비트는 없음) */
export function packetNeedsAck(packet: AtakPacket): boolean {
  switch (packet.kind) {
    case 'sos':
    case 'medevac':
    case 'text':
      return true;
    case 'marker':
      return packet.objClass === 2; // 접촉 보고
    default:
      return false;
  }
}

export interface MeshEncodeMeta {
  senderId: number;
  seq: number;
  timeMs?: number;
  /** 재전송 — flags.RETX 를 세운다 (같은 seq) */
  retransmit?: boolean;
}

export type MeshEncodeResult =
  | { ok: true; packet: AtakPacket; bytes: Uint8Array; needsAck: boolean }
  | { ok: false; reason: MeshBlockReason; detail: string };

/** outbox 항목 → Atak 프레임 바이트 (≤163B, CRC 포함) */
export function encodeMeshEntry(
  entry: Pick<MeshOutboxEntry, 'method' | 'path' | 'body' | 'file' | 'label'>,
  meta: MeshEncodeMeta,
): MeshEncodeResult {
  const built = buildMeshPacket(entry);
  if (!built.ok) return { ok: false, reason: built.reason, detail: built.detail };
  const needsAck = packetNeedsAck(built.packet);
  const flags = (needsAck ? FLAGS.ACK_REQ : 0) | (meta.retransmit ? FLAGS.RETX : 0);
  try {
    const bytes = encodePacket(built.packet, { senderId: meta.senderId, seq: meta.seq, flags, timeMs: meta.timeMs });
    return { ok: true, packet: built.packet, bytes, needsAck };
  } catch (err) {
    if (err instanceof CodecError && err.code === 'too_large') return { ok: false, reason: 'too_large', detail: err.message };
    throw err;
  }
}

/** 위치 보고(PosReport) → 0x01 패킷 */
export interface MeshPosReport {
  lat: number;
  lon: number;
  accuracy?: number | null;
  heading?: number | null;
  speed?: number | null;
  alt?: number | null;
  symbol?: string | null;
  state?: string | null;
}

export function buildPositionPacket(p: MeshPosReport): PositionPacket {
  return {
    kind: 'pli',
    lat: p.lat,
    lon: p.lon,
    alt: p.alt ?? null,
    heading: p.heading ?? null,
    speed: p.speed ?? null,
    accuracy: p.accuracy ?? null,
    symbol: contactSymbolCode(p.symbol),
    state: positionStateCode(p.state),
  };
}

/** 0x05 텍스트 교신 — 지금 쓰는 shareText 문구가 120B 를 넘는지 미리 알려 준다 */
export function textPacketFits(text: string): boolean {
  const enc = new TextEncoder().encode(text);
  return enc.length <= 120 || utf8TruncateBytes(text, 120).length === 120;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════
// outbox 폴백 처리 (순수 함수 — outbox.ts flush() 가 항목마다 부른다)
// ═════════════════════════════════════════════════════════════════════════════════════════════
export type MeshSendResult = { ok: true } | { ok: false; reason: string };

export interface OutboxFallbackBridge {
  /** 지금 LTE 가 끊겨 메시 폴백이 필요한가 (router.mode !== 'lte') */
  active(): boolean;
  /** 항목을 mesh 로 보낸다 */
  send(entry: MeshOutboxEntry): Promise<MeshSendResult>;
}

export type OutboxHttpResult =
  | { kind: 'ok'; res: unknown }
  | { kind: 'transport'; message: string }
  | { kind: 'retry'; message: string }
  | { kind: 'rejected'; message: string };

export interface OutboxFlushDeps {
  sendHttp(entry: MeshOutboxEntry): Promise<OutboxHttpResult>;
  store: {
    put(entry: MeshOutboxEntry): Promise<void>;
    del(key: string): Promise<void>;
  };
  fallback?: OutboxFallbackBridge | null;
  now?: () => number;
}

export type OutboxFlushOutcome =
  | { outcome: 'sent'; res?: unknown }
  | { outcome: 'rejected'; reason: string }
  | { outcome: 'retry' }
  | { outcome: 'mesh-sent' }
  | { outcome: 'mesh-blocked'; reason: string }
  | { outcome: 'mesh-wait' };

/**
 * outbox 한 항목 처리:
 *  1) 이미 meshSent 이고 아직 LTE 가 아니다 → HTTP 시도 없이 그대로 둔다(mesh-wait).
 *  2) HTTP 시도 → 성공 시 삭제(sent), 서버 거절 시 삭제(rejected), 일시 오류는 재시도(retry).
 *  3) HTTP 통신 불가(status 0) + 메시 폴백 활성 → 허용 항목은 mesh 로 보내고 meshSent=true 로 유지,
 *     제외 항목은 meshBlocked 사유를 남기고 LTE 대기.
 *  4) LTE 복귀 후에는 meshSent 항목도 같은 ID 로 다시 PUT(멱등) → 성공 시 삭제.
 */
export async function flushOutboxEntry(entry: MeshOutboxEntry, deps: OutboxFlushDeps): Promise<OutboxFlushOutcome> {
  const now = deps.now ?? (() => Date.now());
  const fb = deps.fallback;
  const meshActive = !!fb && fb.active();

  if (meshActive && entry.meshSent) return { outcome: 'mesh-wait' };

  let http: OutboxHttpResult;
  try {
    http = await deps.sendHttp(entry);
  } catch (err) {
    http = { kind: 'transport', message: err instanceof Error ? err.message : String(err) };
  }

  if (http.kind === 'ok') {
    await deps.store.del(entry.key);
    return { outcome: 'sent', res: http.res };
  }
  if (http.kind === 'rejected') {
    await deps.store.del(entry.key);
    return { outcome: 'rejected', reason: http.message };
  }
  if (http.kind === 'retry') {
    await deps.store.put({ ...entry, tries: entry.tries + 1, error: http.message });
    return { outcome: 'retry' };
  }

  // 통신 불가 — 메시 폴백
  if (!fb || !meshActive) {
    await deps.store.put({ ...entry, tries: entry.tries + 1, error: http.message });
    return { outcome: 'retry' };
  }
  const sent = await fb.send(entry);
  if (sent.ok) {
    await deps.store.put({
      ...entry, tries: entry.tries + 1, error: undefined, meshBlocked: undefined,
      meshSent: true, meshSentAt: now(), meshFailed: false, meshAttempts: (entry.meshAttempts ?? 0) + 1,
    });
    return { outcome: 'mesh-sent' };
  }
  await deps.store.put({
    ...entry, tries: entry.tries + 1, meshBlocked: sent.reason, error: `메시 불가: ${sent.reason}`,
  });
  return { outcome: 'mesh-blocked', reason: sent.reason };
}

/** 메시로 보낸 뒤 ACK 재전송까지 소진했을 때의 표시 */
export function markMeshFailed(entry: MeshOutboxEntry, now = Date.now()): MeshOutboxEntry {
  return { ...entry, meshFailed: true, error: '메시 ACK 없음 — LTE 복귀 시 재전송' };
}

/** meshSent 항목이 서버에서 같은 ID 로 돌아왔는지 (서버 rev ≥ 내 rev → 정리 가능) */
export function meshEntryResolved(entry: MeshOutboxEntry, serverRev: number | undefined | null): boolean {
  if (!entry.meshSent) return false;
  const body = entry.body as { rev?: unknown } | undefined;
  const mine = typeof body?.rev === 'number' ? body.rev : 0;
  if (typeof serverRev !== 'number') return false;
  return serverRev >= mine;
}
