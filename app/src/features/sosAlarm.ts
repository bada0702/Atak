import { useEffect, useRef } from 'react';
import type { SharedObject } from '../types';

// public/sounds 에 있어 서비스 워커가 설치 때 미리 저장한다 (public/sw.js SHELL) — 통신 두절에서도 울린다
const SOS_SOUND = '/sounds/soundreality-sos-signal-137144.mp3';

/** 경보음을 울릴지: 내가 발신 중이거나, 팀원 SOS 를 아직 수신 확인하지 않았을 때. list 는 진행 중인 SOS 만 */
export function sosAlarmOn(list: SharedObject[], me: string): boolean {
  return list.some(o => o.author_id === me || !o.data.acks?.some(a => a.user_id === me));
}

/** on 인 동안 경보음을 반복 재생하고, off 가 되면(해제·상황 종료·수신 확인) 멈춘다 */
export function useSosAlarm(on: boolean) {
  const audio = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    if (!on) return;
    if (!audio.current) {
      audio.current = new Audio(SOS_SOUND);
      audio.current.loop = true;
    }
    const a = audio.current;
    a.currentTime = 0;
    // 사용자가 화면을 한 번도 누르지 않은 상태면 브라우저가 자동 재생을 막을 수 있다 — 화면 경보는 그대로 뜬다
    a.play().catch(() => {});
    return () => a.pause();
  }, [on]);
}
