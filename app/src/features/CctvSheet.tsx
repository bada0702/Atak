import { useEffect, useRef, useState } from 'react';
import { Sheet } from '../ui/Sheet';
import type { Cctv } from '../types';

const HLS_MIME = 'application/vnd.apple.mpegurl';

/**
 * 공공 CCTV 실시간 영상. 영상은 게이트웨이를 거치지 않고 ITS 영상 서버에서 바로 받는다 (인터넷 필요).
 * 브라우저가 HLS 를 직접 재생하면(사파리·일부 안드로이드) 그대로, 아니면 hls.js 를 그때 불러 붙인다.
 */
export function CctvSheet({ cam, onClose }: { cam: Cctv; onClose(): void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const el = video.current!;
    setError(false);
    let alive = true;
    let hls: { destroy(): void } | null = null;
    if (el.canPlayType(HLS_MIME)) {
      el.src = cam.url;
    } else {
      import('hls.js').then(({ default: Hls }) => {
        if (!alive) return;
        if (!Hls.isSupported()) { setError(true); return; }
        const h = new Hls({ lowLatencyMode: true });
        h.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) setError(true); });
        h.loadSource(cam.url);
        h.attachMedia(el);
        hls = h;
      }).catch(() => alive && setError(true));
    }
    // 닫으면 영상 받기를 멈춘다 (데이터 요금)
    return () => { alive = false; hls?.destroy(); el.removeAttribute('src'); el.load(); };
  }, [cam.url]);

  return (
    <Sheet eyebrow={`공공 CCTV · ${cam.road === 'ex' ? '고속도로' : '국도'} · 국가교통정보센터`} title={cam.name} onClose={onClose}>
      <div className="cctv-frame">
        <video ref={video} autoPlay muted playsInline controls onError={() => setError(true)} />
        {error && <div className="cctv-error">영상을 받을 수 없습니다 (인터넷 연결 또는 CCTV 상태를 확인하세요)</div>}
      </div>
    </Sheet>
  );
}
