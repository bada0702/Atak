import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { PTT_LONG_PRESS_MS, TapHold } from '../src/features/pttGesture.ts';

test('짧게 떼면(180ms 미만) 송신을 시작하지 않고 tap 을 돌려준다', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let holds = 0;
    const g = new TapHold(() => { holds++; });
    assert.equal(g.down(1), true);
    mock.timers.tick(PTT_LONG_PRESS_MS - 1);
    assert.equal(holds, 0);
    assert.equal(g.up(1), 'tap');
    mock.timers.tick(1000);
    assert.equal(holds, 0);
    assert.equal(g.holding, false);
  } finally { mock.timers.reset(); }
});

test('180ms 이상 누르면 onHold 가 한 번 울리고, 떼면 hold 를 돌려준다', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let holds = 0;
    const g = new TapHold(() => { holds++; });
    g.down(7);
    mock.timers.tick(PTT_LONG_PRESS_MS);
    assert.equal(holds, 1);
    assert.equal(g.holding, true);
    mock.timers.tick(5000);
    assert.equal(holds, 1, '누르고 있는 동안 한 번만');
    assert.equal(g.up(7), 'hold');
    assert.equal(g.holding, false);
    assert.equal(g.up(7), null, '이미 뗀 포인터는 무시');
  } finally { mock.timers.reset(); }
});

test('길게 누르기 전에 취소하면 아무 일도 없고, 시작 뒤 취소하면 hold(송신 종료)', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let holds = 0;
    const g = new TapHold(() => { holds++; });
    g.down(1);
    mock.timers.tick(100);
    assert.equal(g.up(1, true), null);
    mock.timers.tick(1000);
    assert.equal(holds, 0);

    g.down(2);
    mock.timers.tick(PTT_LONG_PRESS_MS + 10);
    assert.equal(holds, 1);
    assert.equal(g.up(2, true), 'hold');
  } finally { mock.timers.reset(); }
});

test('다른 포인터의 up 은 무시하고, 누르는 중 두 번째 down 은 받지 않는다', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let holds = 0;
    const g = new TapHold(() => { holds++; });
    assert.equal(g.down(1), true);
    assert.equal(g.down(2), false);
    assert.equal(g.up(2), null);
    mock.timers.tick(PTT_LONG_PRESS_MS);
    assert.equal(holds, 1);
    assert.equal(g.up(1), 'hold');
  } finally { mock.timers.reset(); }
});

test('dispose 는 예약된 타이머를 취소한다', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let holds = 0;
    const g = new TapHold(() => { holds++; });
    g.down(1);
    g.dispose();
    mock.timers.tick(1000);
    assert.equal(holds, 0);
    assert.equal(g.holding, false);
  } finally { mock.timers.reset(); }
});
