/**
 * MeshCore Companion BLE 전송 계층 (PR #10, 설계서 2.1·4.3).
 *
 *   · MeshTransport 인터페이스 — 웹/테스트에서도 companion.ts 의 큐·파서가 그대로 동작하도록 분리
 *     (별칭: BleAdapter)
 *   · CapacitorBleTransport — @capacitor-community/bluetooth-le (8.x, Capacitor 8 호환) 래퍼.
 *     플러그인은 메서드 안에서 동적으로 import 하므로 Node 테스트·웹 빌드에서 로드되지 않는다.
 *   · MockTransport — 모의 노드/테스트용.
 *
 * BLE NUS UUID (MeshCore 공식 companion_protocol.md):
 *   Service 6E400001-… / RX(write, 앱→노드) 6E400002-… / TX(notify, 노드→앱) 6E400003-…
 *   1 BLE write = 1 companion 프로토콜 프레임 (쪼개 write 하지 않는다).
 */

export const MESHCORE_SERVICE_UUID = '6E400001-B5A3-F393-E0A9-E50E24DCCA9E';
/** RX characteristic — 앱 → 노드 write */
export const MESHCORE_RX_CHARACTERISTIC_UUID = '6E400002-B5A3-F393-E0A9-E50E24DCCA9E';
/** TX characteristic — 노드 → 앱 notify */
export const MESHCORE_TX_CHARACTERISTIC_UUID = '6E400003-B5A3-F393-E0A9-E50E24DCCA9E';

/** 0x3E 최대 프레임 168B(1+1+1+2+163) + ATT 3B → MTU ≥ 171 필요 */
export const MIN_MESHCORE_MTU = 171;

export interface MeshTransport {
  /** 노드 → 앱 알림 수신 콜백 (CompanionClient 가 연결한다) */
  onData: ((data: Uint8Array) => void) | null;
  /** 연결이 예기치 않게 끊겼을 때 콜백 */
  onDisconnect: (() => void) | null;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** companion 프로토콜 프레임 1개를 1 write 로 보낸다 */
  write(data: Uint8Array): Promise<void>;
  /** 협상된 BLE MTU */
  getMtu(): Promise<number>;
}

/** brief 표기 이름(BleAdapter) — MeshTransport 와 같은 타입 */
export type BleAdapter = MeshTransport;

// ── Capacitor BLE (실기기) ───────────────────────────────────────────────────────────────────
type BlePlugin = typeof import('@capacitor-community/bluetooth-le');
const loadPlugin = (): Promise<BlePlugin> => import('@capacitor-community/bluetooth-le');

export interface MeshcoreBleDevice {
  deviceId: string;
  name?: string;
}

/**
 * 실기기 BLE 전송 — @capacitor-community/bluetooth-le.
 * Android 12+ 는 androidNeverForLocation:true 로 초기화한다 (스캔으로 위치를 유도하지 않음).
 */
export class CapacitorBleTransport implements MeshTransport {
  onData: ((data: Uint8Array) => void) | null = null;
  onDisconnect: (() => void) | null = null;
  readonly deviceId: string;
  readonly deviceName: string | null;
  private connected = false;
  private notifyStarted = false;
  private lastMtu: number | null = null;

  constructor(device: MeshcoreBleDevice | string) {
    if (typeof device === 'string') {
      this.deviceId = device;
      this.deviceName = null;
    } else {
      this.deviceId = device.deviceId;
      this.deviceName = device.name ?? null;
    }
  }

  /** BLE 초기화 + MeshCore(NUS) 서비스로 기기 선택 대화상자 (Settings 스캔에서 사용) */
  static async requestDevice(): Promise<MeshcoreBleDevice | null> {
    const { BleClient } = await loadPlugin();
    await BleClient.initialize({ androidNeverForLocation: true });
    if (!(await BleClient.isEnabled())) await BleClient.requestEnable();
    const device = await BleClient.requestDevice({
      services: [MESHCORE_SERVICE_UUID],
      optionalServices: [MESHCORE_SERVICE_UUID],
    });
    if (!device?.deviceId) return null;
    return { deviceId: device.deviceId, name: device.name };
  }

  get mtu(): number | null {
    return this.lastMtu;
  }

  async connect(): Promise<void> {
    const { BleClient } = await loadPlugin();
    await BleClient.initialize({ androidNeverForLocation: true });
    if (!(await BleClient.isEnabled())) await BleClient.requestEnable();
    await BleClient.connect(this.deviceId, () => {
      this.connected = false;
      this.notifyStarted = false;
      this.onDisconnect?.();
    });
    this.connected = true;
    await BleClient.startNotifications(
      this.deviceId,
      MESHCORE_SERVICE_UUID,
      MESHCORE_TX_CHARACTERISTIC_UUID,
      (value: DataView) => {
        // DataView → 독립 Uint8Array (한 알림 = 한 companion 프레임)
        const bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
        this.onData?.(bytes);
      },
    );
    this.notifyStarted = true;
    try {
      this.lastMtu = await BleClient.getMtu(this.deviceId);
    } catch {
      this.lastMtu = null;
    }
  }

  async disconnect(): Promise<void> {
    const { BleClient } = await loadPlugin();
    if (this.notifyStarted) {
      try {
        await BleClient.stopNotifications(this.deviceId, MESHCORE_SERVICE_UUID, MESHCORE_TX_CHARACTERISTIC_UUID);
      } catch {
        // 이미 끊긴 경우 무시
      }
    }
    try {
      await BleClient.disconnect(this.deviceId);
    } catch {
      // 이미 끊긴 경우 무시
    }
    this.notifyStarted = false;
    this.connected = false;
  }

  async write(data: Uint8Array): Promise<void> {
    const { BleClient } = await loadPlugin();
    if (!this.connected) throw new Error('MeshCore BLE 연결이 없습니다');
    await BleClient.write(
      this.deviceId,
      MESHCORE_SERVICE_UUID,
      MESHCORE_RX_CHARACTERISTIC_UUID,
      new DataView(data.buffer, data.byteOffset, data.byteLength),
    );
  }

  async getMtu(): Promise<number> {
    const { BleClient } = await loadPlugin();
    const mtu = await BleClient.getMtu(this.deviceId);
    this.lastMtu = mtu;
    return mtu;
  }
}

// ── MockTransport (테스트·모의 노드) ─────────────────────────────────────────────────────────
export interface MockTransportOptions {
  mtu?: number;
  /** 처음 N번 connect 가 실패하도록 모사 */
  failConnects?: number;
  /** write 될 때마다 호출 (모의 노드 응답을 emit 으로 쏴 주는 용도) */
  onWrite?: (data: Uint8Array, transport: MockTransport) => void | Promise<void>;
}

export class MockTransport implements MeshTransport {
  onData: ((data: Uint8Array) => void) | null = null;
  onDisconnect: (() => void) | null = null;
  /** 앱이 write 한 프레임 기록 (복사본) */
  readonly written: Uint8Array[] = [];
  connected = false;
  connectAttempts = 0;
  failConnects: number;
  mtu: number;
  onWrite: ((data: Uint8Array, transport: MockTransport) => void | Promise<void>) | null;
  /** 다음 write 를 한 번 실패시킬 오류 */
  writeError: Error | null = null;

  constructor(opts: MockTransportOptions = {}) {
    this.mtu = opts.mtu ?? 247;
    this.failConnects = opts.failConnects ?? 0;
    this.onWrite = opts.onWrite ?? null;
  }

  async connect(): Promise<void> {
    this.connectAttempts += 1;
    if (this.failConnects > 0) {
      this.failConnects -= 1;
      throw new Error('mock transport: connect failed');
    }
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.connected) throw new Error('mock transport: not connected');
    if (this.writeError) {
      const err = this.writeError;
      this.writeError = null;
      throw err;
    }
    const copy = data.slice();
    this.written.push(copy);
    if (this.onWrite) await this.onWrite(copy, this);
  }

  async getMtu(): Promise<number> {
    return this.mtu;
  }

  /** 노드 → 앱 알림 모사 */
  emit(data: Uint8Array): void {
    this.onData?.(data);
  }

  /** 예기치 않은 연결 끊김 모사 */
  simulateDisconnect(): void {
    this.connected = false;
    this.onDisconnect?.();
  }
}
