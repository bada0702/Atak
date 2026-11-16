/**
 * 모바일 카메라 촬영 사진 최적화 및 변환 (HEIC/고용량 사진 -> 표준 JPEG)
 */
export async function optimizeImageFile(file: File, maxDim = 1920, quality = 0.85): Promise<File> {
  // 이미지가 아닌 경우(동영상 등)는 원본 반환
  if (!file.type.startsWith('image/')) {
    return file;
  }

  // 모바일 캔버스를 통한 리사이즈 및 JPEG 변환
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(file);
        return;
      }

      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            resolve(file);
            return;
          }
          const baseName = file.name.replace(/\.[^/.]+$/, '');
          const optFile = new File([blob], `${baseName || 'photo'}.jpg`, {
            type: 'image/jpeg',
            lastModified: Date.now(),
          });
          resolve(optFile);
        },
        'image/jpeg',
        quality
      );
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };

    img.src = url;
  });
}

/** 썸네일 크기 제한 (data URI 글자 수). 공유 객체 본문(16KB)에 함께 실리므로 작게 유지한다. */
const THUMB_MAX_CHARS = 9000;

function drawThumb(src: CanvasImageSource, w: number, h: number): string | null {
  if (!w || !h) return null;
  const side = Math.min(w, h);
  for (const [px, q] of [[96, 0.6], [80, 0.5], [64, 0.45]] as const) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = px;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(src, (w - side) / 2, (h - side) / 2, side, side, 0, 0, px, px);   // 가운데를 정사각으로 잘라 줄인다
    const url = canvas.toDataURL('image/jpeg', q);
    if (url.startsWith('data:image/jpeg') && url.length <= THUMB_MAX_CHARS) return url;
  }
  return null;
}

/**
 * 사진·영상에서 지도용 작은 썸네일(JPEG data URI, 약 3~6KB)을 만든다. 영상은 앞부분 한 장면을 쓴다.
 * 만들 수 없으면(지원하지 않는 형식·시간 초과) null — 그때는 지도에 그림 없이 아이콘만 보인다.
 */
export function makeThumb(blob: Blob): Promise<string | null> {
  const url = URL.createObjectURL(blob);
  const done = (v: string | null) => { URL.revokeObjectURL(url); return v; };
  if (blob.type.startsWith('image/')) {
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => resolve(done(drawThumb(img, img.naturalWidth, img.naturalHeight)));
      img.onerror = () => resolve(done(null));
      img.src = url;
    });
  }
  if (blob.type.startsWith('video/')) {
    return new Promise(resolve => {
      const v = document.createElement('video');
      let settled = false;
      const finish = (val: string | null) => { if (!settled) { settled = true; window.clearTimeout(timer); v.removeAttribute('src'); v.load(); resolve(done(val)); } };
      const timer = window.setTimeout(() => finish(null), 8000);
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.onloadeddata = () => { try { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); } catch { finish(null); } };
      v.onseeked = () => { try { finish(drawThumb(v, v.videoWidth, v.videoHeight)); } catch { finish(null); } };
      v.onerror = () => finish(null);
      v.src = url;
    });
  }
  return Promise.resolve(done(null));
}
