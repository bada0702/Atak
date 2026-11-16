/**
 * 최소 벡터 타일(Mapbox Vector Tile, protobuf) 해석기 — 길찾기용으로 선(LineString) 피처만 읽는다.
 * 외부 패키지 없이 쓰려고 직접 구현했다 (규격: github.com/mapbox/vector-tile-spec 2.1).
 */
export interface LineFeature {
  props: Record<string, string | number | boolean>;
  /** 타일 좌표(0..extent) 의 선들 */
  lines: [number, number][][];
}
export interface DecodedLayer { name: string; extent: number; features: LineFeature[] }

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  get end() { return this.pos >= this.buf.length; }
  varint(): number {
    let result = 0, shift = 0, b: number;
    do {
      b = this.buf[this.pos++];
      if (shift < 28) result |= (b & 0x7f) << shift;
      else result += (b & 0x7f) * 2 ** shift;
      shift += 7;
    } while (b >= 0x80);
    return result >>> 0 === result ? result : result;
  }
  bytes(): Uint8Array {
    const len = this.varint();
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.pos += this.varint();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`알 수 없는 protobuf 형식 ${wire}`);
  }
  packed(): number[] {
    const r = new Reader(this.bytes());
    const out: number[] = [];
    while (!r.end) out.push(r.varint());
    return out;
  }
}

const utf8 = new TextDecoder();
const zigzag = (n: number) => (n >>> 1) ^ -(n & 1);

function readValue(buf: Uint8Array): string | number | boolean {
  const r = new Reader(buf);
  let v: string | number | boolean = '';
  while (!r.end) {
    const tag = r.varint(), field = tag >>> 3, wire = tag & 7;
    const dv = () => new DataView(r.buf.buffer, r.buf.byteOffset + r.pos, wire === 5 ? 4 : 8);
    if (field === 1) v = utf8.decode(r.bytes());
    else if (field === 2) { v = dv().getFloat32(0, true); r.pos += 4; }
    else if (field === 3) { v = dv().getFloat64(0, true); r.pos += 8; }
    else if (field === 4 || field === 5) v = r.varint();
    else if (field === 6) v = zigzag(r.varint());
    else if (field === 7) v = r.varint() !== 0;
    else r.skip(wire);
  }
  return v;
}

/** 명령열(geometry) → 선들. 타입 2(LineString) 만 */
function lines(cmds: number[]): [number, number][][] {
  const out: [number, number][][] = [];
  let x = 0, y = 0, i = 0, cur: [number, number][] | null = null;
  while (i < cmds.length) {
    const c = cmds[i++], id = c & 7, count = c >>> 3;
    if (id === 1 || id === 2) {
      for (let k = 0; k < count; k++) {
        x += zigzag(cmds[i++]);
        y += zigzag(cmds[i++]);
        if (id === 1) { cur = [[x, y]]; out.push(cur); }
        else cur?.push([x, y]);
      }
    }
  }
  return out.filter(l => l.length >= 2);
}

/** wanted 이름의 층에서 선 피처만 읽는다 */
export function decodeLines(buf: Uint8Array, wanted: string[]): DecodedLayer[] {
  const tile = new Reader(buf);
  const out: DecodedLayer[] = [];
  while (!tile.end) {
    const tag = tile.varint();
    if (tag >>> 3 !== 3) { tile.skip(tag & 7); continue; }
    const lr = new Reader(tile.bytes());
    let name = '', extent = 4096;
    const keys: string[] = [], values: (string | number | boolean)[] = [], raw: Uint8Array[] = [];
    while (!lr.end) {
      const t = lr.varint(), f = t >>> 3;
      if (f === 1) name = utf8.decode(lr.bytes());
      else if (f === 2) raw.push(lr.bytes());
      else if (f === 3) keys.push(utf8.decode(lr.bytes()));
      else if (f === 4) values.push(readValue(lr.bytes()));
      else if (f === 5) extent = lr.varint();
      else lr.skip(t & 7);
    }
    if (!wanted.includes(name)) continue;
    const features: LineFeature[] = [];
    for (const fb of raw) {
      const fr = new Reader(fb);
      let type = 0, tags: number[] = [], geom: number[] = [];
      while (!fr.end) {
        const t = fr.varint(), f = t >>> 3;
        if (f === 2) tags = fr.packed();
        else if (f === 3) type = fr.varint();
        else if (f === 4) geom = fr.packed();
        else fr.skip(t & 7);
      }
      if (type !== 2) continue;
      const props: LineFeature['props'] = {};
      for (let k = 0; k + 1 < tags.length; k += 2) props[keys[tags[k]]] = values[tags[k + 1]];
      const ls = lines(geom);
      if (ls.length) features.push({ props, lines: ls });
    }
    out.push({ name, extent, features });
  }
  return out;
}
