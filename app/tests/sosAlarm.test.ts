import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sosAlarmOn } from '../src/features/sosAlarm.ts';
import type { SharedObject } from '../src/types.ts';

const sos = (author_id: string, status: string, acks: string[] = []) => ({
  kind: 'sos', author_id, data: { status, acks: acks.map(user_id => ({ user_id, callsign: user_id, at: '' })) },
}) as unknown as SharedObject;

// sosAlarmOn 은 진행 중인 SOS 목록(activeSos 로 거른 것)을 받는다
test('진행 중인 SOS 가 없으면 울리지 않는다', () => {
  assert.equal(sosAlarmOn([], 'me'), false);
});

test('내가 발신 중이면 울린다', () => {
  assert.equal(sosAlarmOn([sos('me', 'sent')], 'me'), true);
});

test('팀원 SOS 는 내가 수신 확인하기 전까지만 울린다', () => {
  assert.equal(sosAlarmOn([sos('a', 'sent')], 'me'), true);
  assert.equal(sosAlarmOn([sos('a', 'sent', ['me'])], 'me'), false);
  assert.equal(sosAlarmOn([sos('a', 'sent', ['b'])], 'me'), true);
});
