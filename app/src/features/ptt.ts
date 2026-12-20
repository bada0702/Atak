import type { PttFloorItem, PttSpeaker } from '../types';

export const PTT_SAMPLE_RATE = 16000;
export const PTT_CHUNK_MS = 250;
export const PTT_CHUNK_SAMPLES = 4000;
export const PTT_CHUNK_BYTES = 8000;

/** 입력 Float32 PCM 스트림을 16kHz Int16 으로 연속 다운샘플한다 (선형 보간, 블록 경계에서 위상 유지). */
export class Pcm16Downsampler {
  private readonly step: number;
  // 다음 출력 샘플의 입력 상 위치. prev(이전 블록 마지막 샘플)가 위치 -1 이다.
  private pos = 0;
  private prev = 0;

  constructor(inputRate: number, outputRate: number = PTT_SAMPLE_RATE) {
    this.step = inputRate / outputRate;
  }

  push(samples: Float32Array): Int16Array {
    const n = samples.length;
    if (!n) return new Int16Array(0);
    const out: number[] = [];
    // pos 는 현재 블록 기준 인덱스. 첫 블록은 prev 가 없으므로 0 부터 시작한다.
    let pos = this.pos;
    while (pos <= n - 1) {
      let v: number;
      if (pos < 0) {
        const f = pos + 1; // prev(-1) ~ samples[0] 사이
        v = this.prev + (samples[0] - this.prev) * f;
      } else {
        const i = Math.floor(pos);
        const f = pos - i;
        v = i + 1 < n ? samples[i] + (samples[i + 1] - samples[i]) * f : samples[i];
      }
      out.push(v);
      pos += this.step;
    }
    this.pos = pos - n;
    this.prev = samples[n - 1];
    const res = new Int16Array(out.length);
    for (let k = 0; k < out.length; k++) {
      const c = Math.max(-1, Math.min(1, out[k]));
      res[k] = c < 0 ? Math.round(c * 32768) : Math.round(c * 32767);
    }
    return res;
  }
}

export function int16ToBytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    out[i * 2] = v & 0xff;
    out[i * 2 + 1] = (v >> 8) & 0xff;
  }
  return out;
}

export function bytesToInt16(bytes: Uint8Array): Int16Array {
  const n = bytes.length >> 1;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = ((bytes[i * 2 + 1] << 8) | bytes[i * 2]) << 16 >> 16;
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const base64ToInt16 = (b64: string): Int16Array => bytesToInt16(base64ToBytes(b64));

// ── 서버 메시지 이벤트 버스 (useLink → usePtt) ──
export type PttServerMsg =
  | { op: 'ptt_ok'; net_id: string; speaker: PttSpeaker; started_at: number; timeout_s: number }
  | { op: 'ptt_busy'; net_id: string; speaker: PttSpeaker; started_at: number; remaining_s: number }
  | { op: 'ptt_state'; net_id: string; state: 'tx' | 'idle'; speaker: PttSpeaker | null; started_at: number | null;
      reason: null | 'stop' | 'timeout' | 'disconnect' | 'abuse' | 'preempted'; timeout_s: number }
  | { op: 'ptt_audio'; net_id: string; seq: number; from: PttSpeaker; data: string; size: number; at: number }
  | { op: 'ptt_error'; code: 'bad_net' | 'forbidden' | 'not_speaker' | 'bad_audio' | 'chunk_too_large' | 'rate_limited'; message: string; net_id?: string }
  | { op: 'ptt_floors'; items: PttFloorItem[] }
  | { op: 'ptt_disconnected' };

export const PTT_OPS: readonly string[] = ['ptt_ok', 'ptt_busy', 'ptt_state', 'ptt_audio', 'ptt_error', 'ptt_floors', 'ptt_disconnected'];

export const isPttOp = (op: unknown): boolean => typeof op === 'string' && op.startsWith('ptt_') && PTT_OPS.includes(op);

const listeners = new Set<(m: PttServerMsg) => void>();
export function onPttEvent(fn: (m: PttServerMsg) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function emitPttEvent(m: PttServerMsg): void {
  for (const fn of [...listeners]) {
    try { fn(m); } catch { /* 리스너 오류는 다른 리스너에 영향 없다 */ }
  }
}

type AudioCtor = typeof AudioContext;
const audioCtor = (): AudioCtor | undefined =>
  (globalThis as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor }).AudioContext
  || (globalThis as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;

/** 마이크 캡처 → 16kHz PCM16 250ms 청크(base64) */
export class PttTx {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private proc: ScriptProcessorNode | null = null;
  private src: MediaStreamAudioSourceNode | null = null;
  private mute: GainNode | null = null;
  private queue: Int16Array = new Int16Array(0);
  private onChunk: ((b64: string) => void) | null = null;
  private starting = false;

  get active(): boolean { return !!this.ctx || this.starting; }

  async start(onChunk: (base64: string) => void): Promise<void> {
    if (this.active) return;
    this.starting = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      const Ctor = audioCtor();
      if (!Ctor) { stream.getTracks().forEach(t => t.stop()); throw new Error('AudioContext 미지원'); }
      const ctx = new Ctor();
      if (typeof ctx.createScriptProcessor !== 'function') {
        stream.getTracks().forEach(t => t.stop());
        void ctx.close();
        throw new Error('ScriptProcessor 미지원');
      }
      const down = new Pcm16Downsampler(ctx.sampleRate, PTT_SAMPLE_RATE);
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      this.onChunk = onChunk;
      this.queue = new Int16Array(0);
      proc.onaudioprocess = ev => {
        const pcm = down.push(ev.inputBuffer.getChannelData(0));
        if (!pcm.length) return;
        const merged = new Int16Array(this.queue.length + pcm.length);
        merged.set(this.queue);
        merged.set(pcm, this.queue.length);
        let off = 0;
        while (merged.length - off >= PTT_CHUNK_SAMPLES) {
          this.emit(merged.subarray(off, off + PTT_CHUNK_SAMPLES));
          off += PTT_CHUNK_SAMPLES;
        }
        this.queue = merged.slice(off);
      };
      src.connect(proc);
      proc.connect(mute);
      mute.connect(ctx.destination);
      this.ctx = ctx; this.stream = stream; this.proc = proc; this.src = src; this.mute = mute;
      void ctx.resume();
    } finally {
      this.starting = false;
    }
  }

  private emit(samples: Int16Array): void {
    this.onChunk?.(bytesToBase64(int16ToBytes(samples)));
  }

  stop(flush = true): void {
    if (flush && this.queue.length >= 160) this.emit(this.queue);
    this.queue = new Int16Array(0);
    if (this.proc) this.proc.onaudioprocess = null;
    try { this.src?.disconnect(); } catch { /* 이미 끊김 */ }
    try { this.proc?.disconnect(); } catch { /* 이미 끊김 */ }
    try { this.mute?.disconnect(); } catch { /* 이미 끊김 */ }
    this.stream?.getTracks().forEach(t => t.stop());
    void this.ctx?.close().catch(() => {});
    this.ctx = null; this.stream = null; this.proc = null; this.src = null; this.mute = null; this.onChunk = null;
  }
}

/** 수신 PCM 재생 + 비프음 */
export class PttRx {
  onLockChange?: (locked: boolean) => void;
  private c: AudioContext | null = null;
  private master: GainNode | null = null;
  private muted = false;
  private nextTime = 0;
  private sources = new Set<AudioBufferSourceNode>();

  private ctx(): AudioContext | null {
    if (this.c) return this.c;
    const Ctor = audioCtor();
    if (!Ctor) return null;
    const c = new Ctor();
    const g = c.createGain();
    g.gain.value = this.muted ? 0 : 1;
    g.connect(c.destination);
    c.onstatechange = () => this.onLockChange?.(this.locked);
    this.c = c; this.master = g;
    return c;
  }

  get locked(): boolean { return !this.c || this.c.state !== 'running'; }

  async unlock(): Promise<boolean> {
    const c = this.ctx();
    if (!c) return false;
    try { await c.resume(); } catch { /* 제스처 없음 */ }
    this.onLockChange?.(this.locked);
    return !this.locked;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.master) this.master.gain.value = muted ? 0 : 1;
  }

  playChunk(b64: string): void {
    if (this.muted || !this.c || this.c.state !== 'running' || !this.master) return;
    const pcm = base64ToInt16(b64);
    if (!pcm.length) return;
    const c = this.c;
    const buf = c.createBuffer(1, pcm.length, PTT_SAMPLE_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.connect(this.master);
    if (this.nextTime < c.currentTime - 0.5) this.nextTime = 0;
    const when = Math.max(c.currentTime + 0.04, this.nextTime);
    this.nextTime = when + buf.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
    src.start(when);
  }

  beep(kind: 'start' | 'end'): void {
    const c = this.c;
    if (this.muted || !c || c.state !== 'running' || !this.master) return;
    const tones: [number, number][] = kind === 'start' ? [[880, 0.07], [660, 0.07]] : [[620, 0.09], [520, 0.07]];
    let t = c.currentTime + 0.01;
    for (const [freq, dur] of tones) {
      const osc = c.createOscillator();
      const g = c.createGain();
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.12, t + 0.008);
      g.gain.setValueAtTime(0.12, t + dur - 0.012);
      g.gain.linearRampToValueAtTime(0, t + dur);
      osc.connect(g);
      g.connect(this.master);
      osc.start(t);
      osc.stop(t + dur + 0.01);
      t += dur;
    }
  }

  stopAll(): void {
    for (const s of this.sources) { try { s.stop(); } catch { /* 이미 끝남 */ } }
    this.sources.clear();
    this.nextTime = 0;
  }

  close(): void {
    this.stopAll();
    void this.c?.close().catch(() => {});
    this.c = null; this.master = null;
  }
}
