/** 접이식 미니 PTT 제스처: 짧게 떼면 메뉴 탭(tap), 길게 누르면 송신(hold). */
export const PTT_LONG_PRESS_MS = 180;

export type TapHoldResult = 'tap' | 'hold';

/**
 * 포인터 누름/뗌을 받아 길게 누르기와 짧은 탭을 가른다. DOM 에 의존하지 않아 단위 시험으로 검증한다.
 * - down(pointerId): longMs 뒤까지 누르고 있으면 onHold 를 한 번 부른다(진동·송신 시작).
 * - up(pointerId): 짧게 떼면 'tap', 이미 길게 눌러 onHold 가 시작됐으면 'hold', 누르지 않은 포인터면 null.
 * - up(pointerId, true): 취소. 길게 누름이 시작됐으면 'hold'(송신 종료), 아니면 null(아무것도 하지 않음).
 */
export class TapHold {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pointerId: number | null = null;
  private held = false;
  private readonly onHold: () => void;
  private readonly longMs: number;

  constructor(onHold: () => void, longMs: number = PTT_LONG_PRESS_MS) {
    this.onHold = onHold;
    this.longMs = longMs;
  }

  /** 이미 길게 누름(송신)이 시작됐는지 */
  get holding(): boolean { return this.pointerId !== null && this.held; }

  /** @returns 이미 다른 포인터를 누르고 있어 무시했다면 false */
  down(pointerId: number): boolean {
    if (this.pointerId !== null) return false;
    this.pointerId = pointerId;
    this.held = false;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.pointerId !== pointerId) return;
      this.held = true;
      this.onHold();
    }, this.longMs);
    return true;
  }

  up(pointerId: number, cancelled = false): TapHoldResult | null {
    if (this.pointerId !== pointerId) return null;
    const wasHeld = this.held;
    this.clear();
    if (wasHeld) return 'hold';
    return cancelled ? null : 'tap';
  }

  /** 화면을 떠날 때 타이머를 정리한다 */
  dispose(): void { this.clear(); }

  private clear(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.pointerId = null;
    this.held = false;
  }
}
