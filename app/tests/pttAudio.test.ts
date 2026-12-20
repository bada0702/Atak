import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Pcm16Downsampler, PTT_CHUNK_BYTES, PTT_CHUNK_SAMPLES, base64ToBytes, base64ToInt16, bytesToBase64, bytesToInt16, int16ToBytes, isPttOp,
} from '../src/features/ptt.ts';

const sine = (n: number, hz: number, rate: number, off = 0) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * (i + off)) / rate) * 0.5);

test('48k → 16k 는 정확히 1/3 샘플 수', () => {
  const d = new Pcm16Downsampler(48000);
  assert.equal(d.push(sine(4800, 440, 48000)).length, 1600);
});

test('블록을 쪼개 넣어도 누적 길이가 같다 (44.1k)', () => {
  const d = new Pcm16Downsampler(44100);
  let total = 0;
  for (let i = 0; i < 10; i++) total += d.push(sine(441, 440, 44100, i * 441)).length;
  assert.ok(Math.abs(total - 1600) <= 2, `total=${total}`);
  assert.ok(Math.abs(new Pcm16Downsampler(44100).push(sine(4410, 440, 44100)).length - 1600) <= 2);
});

test('블록 경계에서 파형이 이어진다', () => {
  const whole = new Pcm16Downsampler(48000).push(sine(4800, 300, 48000));
  const d = new Pcm16Downsampler(48000);
  const a = d.push(sine(1000, 300, 48000, 0));
  const b = d.push(sine(3800, 300, 48000, 1000));
  const joined = new Int16Array([...a, ...b]);
  for (let i = 0; i < Math.min(joined.length, whole.length) - 1; i++) assert.ok(Math.abs(joined[i] - whole[i]) <= 2, `i=${i}`);
});

test('Int16 변환 클램프', () => {
  const out = new Pcm16Downsampler(16000).push(Float32Array.from([-1, 1, 0, -2, 2]));
  assert.deepEqual([...out], [-32768, 32767, 0, -32768, 32767]);
});

test('int16 ↔ bytes 는 little-endian 이고 음수를 보존한다', () => {
  const s = Int16Array.from([0, 1, -1, 258, -32768, 32767]);
  const b = int16ToBytes(s);
  assert.deepEqual([...b.subarray(0, 6)], [0, 0, 1, 0, 255, 255]);
  assert.deepEqual([...b.subarray(6, 8)], [2, 1]);
  assert.deepEqual([...bytesToInt16(b)], [...s]);
});

test('base64 왕복 (큰 입력 포함)', () => {
  const bytes = Uint8Array.from({ length: 70000 }, (_, i) => i % 256);
  assert.deepEqual([...base64ToBytes(bytesToBase64(bytes))], [...bytes]);
  const s = Int16Array.from([-5, 300, -32768, 32767]);
  assert.deepEqual([...base64ToInt16(bytesToBase64(int16ToBytes(s)))], [...s]);
});

test('isPttOp', () => {
  for (const op of ['ptt_ok', 'ptt_audio', 'ptt_state', 'ptt_busy', 'ptt_error', 'ptt_floors']) assert.equal(isPttOp(op), true, op);
  for (const op of ['hello', 'pos', 'ptt_unknown', undefined, 3]) assert.equal(isPttOp(op), false);
});

test('250ms 청크 = 4000샘플 = 8000바이트', () => {
  assert.equal(PTT_CHUNK_SAMPLES * 2, PTT_CHUNK_BYTES);
  assert.equal(int16ToBytes(new Int16Array(PTT_CHUNK_SAMPLES)).length, 8000);
});
