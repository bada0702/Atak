import { useEffect, useRef, useState } from 'react';
import { bearingDeg, distanceNm, dms, mgrs, pad3, type GeoState } from '../geo';
import { type Reference } from '../estimate';
import { statusOf, targetLabel, type MediaReport, type Target, type TeamMember } from '../types';

function getAuthToken(explicitToken?: string): string {
  if (explicitToken) return explicitToken;
  try {
    const s = localStorage.getItem('athena_mobile_session');
    if (s) {
      const parsed = JSON.parse(s);
      if (parsed.token) return parsed.token;
    }
  } catch {}
  return localStorage.getItem('athena_mobile_token') || '';
}

export interface MarkerPin {
  id: string;
  lat: number;
  lon: number;
  label: string;
  type: 'hostile' | 'lz' | 'rp' | 'danger' | 'poi';
  createdAt: number;
}

export interface MedevacReport {
  line1_location: string;
  line2_callsign: string;
  line3_precedence: string;
  line4_equipment: string;
  line5_type: string;
  line6_security: string;
  line7_marking: string;
  line8_nationality: string;
  line9_terrain: string;
}

/** ATAK 블러드하운드 (Bloodhound) 인터셉트 네비게이터 바 */
export function BloodhoundBar({
  target,
  reference,
  onClose,
}: {
  target: Target;
  reference: Reference | null;
  onClose(): void;
}) {
  const refLat = reference?.lat ?? 37.4;
  const refLon = reference?.lon ?? 125.9;
  const brg = Math.round(bearingDeg(refLat, refLon, target.latitude, target.longitude));
  const dist = distanceNm(refLat, refLon, target.latitude, target.longitude);
  const distKm = (dist * 1.852).toFixed(1);

  // 예상 소요 시간 (자함 20knots 기준)
  const speed = (reference?.speed && reference.speed > 1) ? reference.speed : 20;
  const etaMinutes = Math.round((dist / speed) * 60);
  const etaText = etaMinutes < 1 ? '1분 이내' : etaMinutes >= 60 ? `${Math.floor(etaMinutes / 60)}시간 ${etaMinutes % 60}분` : `${etaMinutes}분`;

  return (
    <div className="bloodhound-bar glass">
      <div className="bh-indicator">
        {/* 실시간 유도 화살표 */}
        <div className="bh-arrow" style={{ transform: `rotate(${brg}deg)` }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path d="M12 2L19 21L12 17L5 21L12 2Z" fill="#38bdf8" stroke="#0284c7" strokeWidth="1.5" />
          </svg>
        </div>
        <div className="bh-nav-text">
          <span className="bh-tag">BLOODHOUND</span>
          <b className="mono">{pad3(brg)}°</b>
        </div>
      </div>

      <div className="bh-target-info">
        <div className="bh-name">
          <span className="mono bold">{targetLabel(target)}</span>
          <span className="status-tag" style={{ color: statusOf(target).color }}>{statusOf(target).ko}</span>
        </div>
        <div className="bh-dist mono">
          <b>{dist.toFixed(2)} NM</b> <small className="muted">({distKm} km)</small>
        </div>
      </div>

      <div className="bh-eta mono">
        <small className="muted">ETA</small>
        <b>{etaText}</b>
      </div>

      <button type="button" className="bh-close-btn" onClick={onClose} aria-label="블러드하운드 종료">
        ✕
      </button>
    </div>
  );
}

/** ATAK 팀 비상 비콘 (Emergency Beacon) 배너 & 오버레이 */
export function EmergencyBeaconOverlay({
  active,
  geo,
  onDeactivate,
}: {
  active: boolean;
  geo: GeoState;
  onDeactivate(): void;
}) {
  if (!active) return null;
  const fix = geo.fix;
  const posText = fix ? mgrs(fix.lat, fix.lon) : '위치 파악 중';

  return (
    <>
      <div className="beacon-pulse-border" />
      <div className="beacon-banner glass">
        <div className="beacon-icon">🚨</div>
        <div className="beacon-content">
          <div className="beacon-title">EMERGENCY BEACON ACTIVE (TIC / 사상자 발생)</div>
          <div className="beacon-sub mono">위치: MGRS {posText} · 팀 전체 경보 브로드캐스트 중</div>
        </div>
        <button type="button" className="beacon-cancel-btn" onClick={onDeactivate}>
          비콘 해제
        </button>
      </div>
    </>
  );
}

/** ATAK 9-Line MEDEVAC 서식 모달 */
export function MedevacModal({
  geo,
  onClose,
  onSubmit,
}: {
  geo: GeoState;
  onClose(): void;
  onSubmit(report: MedevacReport): void;
}) {
  const fix = geo.fix;
  const defaultLoc = fix ? `MGRS ${mgrs(fix.lat, fix.lon)}` : '37°24′N 125°58′E';

  const [form, setForm] = useState<MedevacReport>({
    line1_location: defaultLoc,
    line2_callsign: '해송 (FLAG) / CH1',
    line3_precedence: 'A - 긴급 (Urgent, 2시간 이내)',
    line4_equipment: 'A - 없음 (None)',
    line5_type: 'L - 들것 환자 (Litter) 1명',
    line6_security: 'X - 적 위협 없음 (No troops)',
    line7_marking: 'A - 형광 패널 (Panels)',
    line8_nationality: 'A - 아군 군인 (ROK Military)',
    line9_terrain: '해상 / 함정 비행갑판',
  });

  return (
    <div className="modal-veil" onClick={onClose}>
      <div className="modal-card glass medevac-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <span className="eyebrow red">ATAK TACTICAL TOOL</span>
          <div className="modal-title">9-LINE MEDEVAC 요청서</div>
          <button type="button" className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="medevac-body scroll">
          <div className="form-row">
            <label>Line 1: 픽업 지점 (Grid / Location)</label>
            <input value={form.line1_location} onChange={e => setForm({ ...form, line1_location: e.target.value })} className="mono" />
          </div>
          <div className="form-row">
            <label>Line 2: 무전 주파수 및 호출부호</label>
            <input value={form.line2_callsign} onChange={e => setForm({ ...form, line2_callsign: e.target.value })} />
          </div>
          <div className="form-row">
            <label>Line 3: 환자 후송 우선순위</label>
            <select value={form.line3_precedence} onChange={e => setForm({ ...form, line3_precedence: e.target.value })}>
              <option>A - 긴급 (Urgent, 2시간 이내)</option>
              <option>B - 긴급수술 (Urgent-Surg)</option>
              <option>C - 우선 (Priority, 4시간 이내)</option>
              <option>D - 통상 (Routine, 24시간 이내)</option>
            </select>
          </div>
          <div className="form-row">
            <label>Line 4: 필요 특수 장비</label>
            <select value={form.line4_equipment} onChange={e => setForm({ ...form, line4_equipment: e.target.value })}>
              <option>A - 없음 (None)</option>
              <option>B - 호이스트 (Hoist)</option>
              <option>C - 들것 추출 장비 (Extraction)</option>
              <option>D - 인공호흡기 (Ventilator)</option>
            </select>
          </div>
          <div className="form-row">
            <label>Line 5: 사상자 유형 및 인원</label>
            <input value={form.line5_type} onChange={e => setForm({ ...form, line5_type: e.target.value })} />
          </div>
          <div className="form-row">
            <label>Line 6: 픽업 지역 보안 상태</label>
            <select value={form.line6_security} onChange={e => setForm({ ...form, line6_security: e.target.value })}>
              <option>X - 적 위협 없음 (No enemy)</option>
              <option>P - 적 출현 가능성 (Possible enemy)</option>
              <option>E - 적군 교전 중 (Enemy in area)</option>
            </select>
          </div>
          <div className="form-row">
            <label>Line 7: 착륙 유도 방식</label>
            <input value={form.line7_marking} onChange={e => setForm({ ...form, line7_marking: e.target.value })} />
          </div>
          <div className="form-row">
            <label>Line 8: 환자 신분 및 국적</label>
            <input value={form.line8_nationality} onChange={e => setForm({ ...form, line8_nationality: e.target.value })} />
          </div>
          <div className="form-row">
            <label>Line 9: 지형 및 특이사항</label>
            <input value={form.line9_terrain} onChange={e => setForm({ ...form, line9_terrain: e.target.value })} />
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>취소</button>
          <button type="button" className="btn btn-danger" onClick={() => onSubmit(form)}>
            9-Line MEDEVAC 긴급 타전
          </button>
        </div>
      </div>
    </div>
  );
}

export type SupportCategory = 'personnel' | 'drone' | 'bomber' | 'supply';

export interface SupportReport {
  id: string;
  category: SupportCategory;
  categoryName: string;
  subType: string;
  scaleOrCount: string;
  method: string;
  location: string;
  lat?: number;
  lon?: number;
  priority: string;
  callsign: string;
  remarks: string;
  createdAt: number;
}

/** ATAK 전술 지원 요청 모달 (지원인력, 드론, 폭격기, 보급) */
export function SupportModal({
  geo,
  target,
  callsign,
  onClose,
  onSubmit,
}: {
  geo: GeoState;
  target?: Target | null;
  callsign?: string | null;
  onClose(): void;
  onSubmit(report: SupportReport): void;
}) {
  const [category, setCategory] = useState<SupportCategory>('personnel');

  const myFix = geo.fix;
  const defaultLoc = target
    ? `MGRS ${mgrs(target.latitude, target.longitude)} (${target.latitude.toFixed(4)}, ${target.longitude.toFixed(4)})`
    : myFix
      ? `MGRS ${mgrs(myFix.lat, myFix.lon)} (${myFix.lat.toFixed(4)}, ${myFix.lon.toFixed(4)})`
      : '37°24.500′N 125°58.200′E';

  const [locText, setLocText] = useState(defaultLoc);
  const [activeLat, setActiveLat] = useState<number | undefined>(target?.latitude ?? myFix?.lat);
  const [activeLon, setActiveLon] = useState<number | undefined>(target?.longitude ?? myFix?.lon);

  // 1. 지원인력 세부 항목
  const [personnelType, setPersonnelType] = useState('기동타격대 (QRF - Quick Reaction Force)');
  const [personnelScale, setPersonnelScale] = useState('1개 분대 (8~10명, 완전무장)');
  const [personnelMethod, setPersonnelMethod] = useState('UH-60 / 수리온 헬기 패스트로프 침투');

  // 2. 드론 세부 항목
  const [droneType, setDroneType] = useState('정찰·감시 드론 (ISR - EO/IR 주야간 열영상)');
  const [droneAltitude, setDroneAltitude] = useState('중고도 500m (선단·해안 전술감시)');
  const [droneMission, setDroneMission] = useState('표적 구역 360° 선회 감시 (Orbit)');

  // 3. 폭격기 세부 항목
  const [bomberType, setBomberType] = useState('근접항공지원 (CAS - FA-50 / F-15K / KF-21)');
  const [bomberGuidance, setBomberGuidance] = useState('GPS 좌표 지정 유도 (JDAM / SDB)');
  const [bomberPayload, setBomberPayload] = useState('정밀 유도폭탄 2발 (Point Strike)');

  // 4. 보급 세부 항목
  const [supplyType, setSupplyType] = useState('탄약 긴급 재보급 (5.56mm / 7.62mm / 40mm 유탄)');
  const [supplyMethod, setSupplyMethod] = useState('저고도 낙하산 공중투하 (CDS Airdrop)');
  const [supplyMarking, setSupplyMarking] = useState('연막탄 표식 (오렌지/적색 연막)');

  // 공통
  const [priority, setPriority] = useState('A - 긴급 (FLASH - 5분 이내 즉각 지원)');
  const [myCallsign, setMyCallsign] = useState(callsign ? `${callsign} / CH1` : '해송 (FLAG) / CH1');
  const [remarks, setRemarks] = useState('');

  const CATEGORIES: { key: SupportCategory; label: string; icon: string; desc: string }[] = [
    { key: 'personnel', label: '지원인력', icon: '🪖', desc: '기동타격대·수색팀·의무팀 등 지상 병력 증원 및 침투 요청' },
    { key: 'drone', label: '드론', icon: '🛸', desc: '정찰감시·정밀타격·통신중계 드론(UAS) 전술 파견' },
    { key: 'bomber', label: '폭격기', icon: '✈️', desc: 'CAS 근접항공지원·정밀유도폭격·함포 사격지원 요청' },
    { key: 'supply', label: '보급', icon: '📦', desc: '탄약·전투식량·의료물자·통신배터리 공중재보급(Airdrop)' },
  ];

  function handleSubmit() {
    let categoryName = '';
    let subType = '';
    let scaleOrCount = '';
    let method = '';

    if (category === 'personnel') {
      categoryName = '지원인력';
      subType = personnelType;
      scaleOrCount = personnelScale;
      method = personnelMethod;
    } else if (category === 'drone') {
      categoryName = '드론';
      subType = droneType;
      scaleOrCount = droneAltitude;
      method = droneMission;
    } else if (category === 'bomber') {
      categoryName = '폭격기';
      subType = bomberType;
      scaleOrCount = bomberPayload;
      method = bomberGuidance;
    } else if (category === 'supply') {
      categoryName = '보급';
      subType = supplyType;
      scaleOrCount = supplyMarking;
      method = supplyMethod;
    }

    const report: SupportReport = {
      id: `sup-${Date.now()}`,
      category,
      categoryName,
      subType,
      scaleOrCount,
      method,
      location: locText,
      lat: activeLat,
      lon: activeLon,
      priority,
      callsign: myCallsign,
      remarks,
      createdAt: Date.now(),
    };

    onSubmit(report);
  }

  return (
    <div className="modal-veil" onClick={onClose}>
      <div className="modal-card glass support-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <span className="eyebrow red">ATAK TACTICAL TOOL</span>
          <div className="modal-title">전술 지원 요청 (Tactical Support Request)</div>
          <button type="button" className="modal-close" onClick={onClose}>✕</button>
        </div>

        {/* 4대 지원 항목 탭 선택: 지원인력, 드론, 폭격기, 보급 */}
        <div className="support-tabs">
          {CATEGORIES.map(c => (
            <button
              key={c.key}
              type="button"
              className={`support-tab ${category === c.key ? 'active' : ''}`}
              onClick={() => setCategory(c.key)}
            >
              <span className="tab-icon">{c.icon}</span>
              <span className="tab-lbl">{c.label}</span>
            </button>
          ))}
        </div>

        <div className="support-cat-desc">
          <span>{CATEGORIES.find(c => c.key === category)?.desc}</span>
        </div>

        <div className="medevac-body scroll">
          {/* 지원인력 폼 */}
          {category === 'personnel' && (
            <>
              <div className="form-row">
                <label>지원 부대 유형</label>
                <select value={personnelType} onChange={e => setPersonnelType(e.target.value)}>
                  <option>기동타격대 (QRF - Quick Reaction Force)</option>
                  <option>수색·정찰팀 (Recon Team)</option>
                  <option>특수작전조 (SOF - 해상/공중 침투)</option>
                  <option>의무지원반 (MEDEVAC Support)</option>
                  <option>폭발물처리반 (EOD)</option>
                </select>
              </div>
              <div className="form-row">
                <label>요청 병력 규모</label>
                <select value={personnelScale} onChange={e => setPersonnelScale(e.target.value)}>
                  <option>1개 조 (2~4명, 기동/정찰)</option>
                  <option>1개 분대 (8~10명, 완전무장)</option>
                  <option>1개 소대 (30명 내외, 중화기 지원)</option>
                </select>
              </div>
              <div className="form-row">
                <label>투입 기동 수단</label>
                <select value={personnelMethod} onChange={e => setPersonnelMethod(e.target.value)}>
                  <option>UH-60 / 수리온 헬기 패스트로프 침투</option>
                  <option>고속단정 (RIB) 해상 고속접근</option>
                  <option>차륜형 장갑차 / 전술차량</option>
                  <option>은밀 도보 기동</option>
                </select>
              </div>
            </>
          )}

          {/* 드론 폼 */}
          {category === 'drone' && (
            <>
              <div className="form-row">
                <label>드론 임무 유형</label>
                <select value={droneType} onChange={e => setDroneType(e.target.value)}>
                  <option>정찰·감시 드론 (ISR - EO/IR 주야간 열영상)</option>
                  <option>자폭·정밀타격 드론 (Loitering Munition / Kamikaze)</option>
                  <option>전술 통신중계 드론 (Tactical Mesh Relay)</option>
                  <option>소형 화물투하 드론 (Cargo Drop UAS)</option>
                </select>
              </div>
              <div className="form-row">
                <label>운용 고도 및 반경</label>
                <select value={droneAltitude} onChange={e => setDroneAltitude(e.target.value)}>
                  <option>저고도 150m (도심·근접 전술 감시)</option>
                  <option>중고도 500m (선단·해안 전술감시)</option>
                  <option>고고도 1,500m (원거리 광역 정찰)</option>
                </select>
              </div>
              <div className="form-row">
                <label>작전 임무 지침</label>
                <select value={droneMission} onChange={e => setDroneMission(e.target.value)}>
                  <option>표적 구역 360° 선회 감시 (Orbit)</option>
                  <option>지정 표적 핀포인트 자폭 타격</option>
                  <option>아군 이동로 상공 호위 (Overwatch)</option>
                </select>
              </div>
            </>
          )}

          {/* 폭격기 폼 */}
          {category === 'bomber' && (
            <>
              <div className="form-row">
                <label>폭격 / 항공 화력지원 유형</label>
                <select value={bomberType} onChange={e => setBomberType(e.target.value)}>
                  <option>근접항공지원 (CAS - FA-50 / F-15K / KF-21)</option>
                  <option>정밀유도폭격 (JDAM / GBU-39 SDB)</option>
                  <option>벙커버스터 / 종심시설 타격</option>
                  <option>함포 사격지원 (Call for Fire - 76mm / 127mm)</option>
                </select>
              </div>
              <div className="form-row">
                <label>투하 무장 규모</label>
                <select value={bomberPayload} onChange={e => setBomberPayload(e.target.value)}>
                  <option>정밀 유도폭탄 2발 (Point Strike)</option>
                  <option>단발 핀포인트 타격 (1발)</option>
                  <option>집중 폭격 (다목적 유도폭탄 4발)</option>
                  <option>광역 제압 사격</option>
                </select>
              </div>
              <div className="form-row">
                <label>종말 유도 방식</label>
                <select value={bomberGuidance} onChange={e => setBomberGuidance(e.target.value)}>
                  <option>GPS 좌표 지정 유도 (JDAM / SDB)</option>
                  <option>JTAC 지상 레이저 조사 유도</option>
                  <option>EO/IR 광학 영상 대조 유도</option>
                </select>
              </div>
            </>
          )}

          {/* 보급 폼 */}
          {category === 'supply' && (
            <>
              <div className="form-row">
                <label>보급 물자 유형</label>
                <select value={supplyType} onChange={e => setSupplyType(e.target.value)}>
                  <option>탄약 긴급 재보급 (5.56mm / 7.62mm / 40mm 유탄)</option>
                  <option>전투식량 및 청정식수 (MRE / 식수 정수제)</option>
                  <option>전술 응급의료 키트 (IFAK / 지혈대 / 수액 세트)</option>
                  <option>통신 배터리 및 예비 전원 (BB-2590 / 충전기)</option>
                  <option>화생방 방호 물자 및 정화통</option>
                </select>
              </div>
              <div className="form-row">
                <label>보급 전달 방식</label>
                <select value={supplyMethod} onChange={e => setSupplyMethod(e.target.value)}>
                  <option>저고도 낙하산 공중투하 (CDS Airdrop)</option>
                  <option>헬기 호버링 호이스트 투하</option>
                  <option>무인지상차량 (UGV) 육상 전달</option>
                </select>
              </div>
              <div className="form-row">
                <label>투하 지점 표식 방식</label>
                <select value={supplyMarking} onChange={e => setSupplyMarking(e.target.value)}>
                  <option>연막탄 표식 (오렌지/적색 연막)</option>
                  <option>적외선 스트로브 (야간 IR Marker)</option>
                  <option>GPS 자동유도 낙하산 지정 착지</option>
                </select>
              </div>
            </>
          )}

          {/* 공통 입력란: 위치, 우선순위, 무전호출부호, 비고 */}
          <div className="form-row">
            <label>지원 / 투하 목표 지점 (Grid / MGRS / 위경도)</label>
            <input
              value={locText}
              onChange={e => setLocText(e.target.value)}
              className="mono"
              placeholder="예: MGRS 52S DE 1234 5678"
            />
            <div className="loc-quick-row">
              {myFix && (
                <button
                  type="button"
                  className="btn-loc-quick"
                  onClick={() => {
                    setLocText(`MGRS ${mgrs(myFix.lat, myFix.lon)} (${myFix.lat.toFixed(4)}, ${myFix.lon.toFixed(4)})`);
                    setActiveLat(myFix.lat);
                    setActiveLon(myFix.lon);
                  }}
                >
                  📍 내 GPS 위치로 설정
                </button>
              )}
              {target && (
                <button
                  type="button"
                  className="btn-loc-quick"
                  onClick={() => {
                    setLocText(`MGRS ${mgrs(target.latitude, target.longitude)} (${target.latitude.toFixed(4)}, ${target.longitude.toFixed(4)})`);
                    setActiveLat(target.latitude);
                    setActiveLon(target.longitude);
                  }}
                >
                  🎯 선택 표적 ({targetLabel(target)}) 좌표로 설정
                </button>
              )}
            </div>
          </div>

          <div className="form-row">
            <label>요청 우선순위 (Priority)</label>
            <select value={priority} onChange={e => setPriority(e.target.value)}>
              <option>A - 긴급 (FLASH - 5분 이내 즉각 지원)</option>
              <option>B - 우선 (PRIORITY - 15분 이내 지원)</option>
              <option>C - 통상 (ROUTINE - 1시간 이내 지원)</option>
            </select>
          </div>

          <div className="form-row">
            <label>무전 주파수 및 호출부호</label>
            <input value={myCallsign} onChange={e => setMyCallsign(e.target.value)} />
          </div>

          <div className="form-row">
            <label>상세 요청 사항 / 특이사항 (Remarks)</label>
            <input
              value={remarks}
              onChange={e => setRemarks(e.target.value)}
              placeholder="예: 적 고속단정 1척 차단 요망 / 아군 4명 탄약 고갈 직전"
            />
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>취소</button>
          <button type="button" className="btn-support-submit" onClick={handleSubmit}>
            🚨 [{CATEGORIES.find(c => c.key === category)?.label}] 지원 요청 타전
          </button>
        </div>
      </div>
    </div>
  );
}

/** ATAK 지도 전술 핀(POI / LZ / 위험) 추가 모달 */
export function DropPinModal({
  lat,
  lon,
  onClose,
  onAdd,
}: {
  lat: number;
  lon: number;
  onClose(): void;
  onAdd(pin: MarkerPin): void;
}) {
  const [label, setLabel] = useState('관심 지점');
  const [type, setType] = useState<MarkerPin['type']>('poi');

  const submit = () => {
    onAdd({
      id: `pin-${Date.now()}`,
      lat,
      lon,
      label: label.trim() || 'POI',
      type,
      createdAt: Date.now(),
    });
  };

  return (
    <div className="modal-veil" onClick={onClose}>
      <div className="modal-card glass drop-pin-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <span className="eyebrow">ATAK TACTICAL MARKER</span>
          <div className="modal-title">전술 지점 마킹</div>
          <button type="button" className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="drop-pin-body">
          <div className="form-row">
            <label>위치 좌표</label>
            <div className="mono coord-preview">{dms(lat, true)} {dms(lon, false)} (MGRS {mgrs(lat, lon)})</div>
          </div>
          <div className="form-row">
            <label>마커 유형</label>
            <div className="type-chips">
              {(['poi', 'hostile', 'lz', 'rp', 'danger'] as MarkerPin['type'][]).map(t => (
                <button
                  key={t}
                  type="button"
                  className={`type-chip ${type === t ? 'active' : ''} ${t}`}
                  onClick={() => setType(t)}
                >
                  {t === 'poi' ? '관심지점(POI)' : t === 'hostile' ? '적 출현' : t === 'lz' ? '착륙지점(LZ)' : t === 'rp' ? '집결지(RP)' : '위험구역'}
                </button>
              ))}
            </div>
          </div>
          <div className="form-row">
            <label>명칭 / 부호 라벨</label>
            <input value={label} onChange={e => setLabel(e.target.value)} autoFocus />
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>취소</button>
          <button type="button" className="btn btn-primary" onClick={submit}>
            마커 등록
          </button>
        </div>
      </div>
    </div>
  );
}

/** 적 표적 지도 수동 등록 모달 (ATAK 적 위치 마킹) */
export function CreateHostileModal({
  lat,
  lon,
  token,
  onClose,
  onCreated,
}: {
  lat: number;
  lon: number;
  token?: string;
  onClose(): void;
  onCreated(t: Target): void;
}) {
  const [type, setType] = useState<'ship' | 'submarine' | 'aircraft' | 'land'>('ship');
  const [name, setName] = useState('적 경비정 382호');
  const [speed, setSpeed] = useState('18');
  const [heading, setHeading] = useState('210');
  const [weapons, setWeapons] = useState('85mm 함포, 37mm 쌍열기관포');
  const [notes, setNotes] = useState('[권고] ROE-3 격파사격 / 차단기동');
  const [submitting, setSubmitting] = useState(false);

  const handleTypeChange = (tp: 'ship' | 'submarine' | 'aircraft' | 'land') => {
    setType(tp);
    if (tp === 'ship') {
      setName('적 경비정 (초도급)');
      setWeapons('85mm 함포, 37mm 쌍열기관포');
      setSpeed('18');
    } else if (tp === 'submarine') {
      setName('적 잠수함 (상어급)');
      setWeapons('533mm 어뢰발사관 2문');
      setSpeed('8');
    } else if (tp === 'aircraft') {
      setName('적 전술기 (MiG-29)');
      setWeapons('R-27 공대공 유도탄, 30mm 기관포');
      setSpeed('450');
    } else {
      setName('적 해안포대/미사일 진지');
      setWeapons('76.2mm 해안포, 실크웜 지대함 유도탄');
      setSpeed('0');
    }
  };

  const submit = async () => {
    setSubmitting(true);
    try {
      const res = await fetch('/api/targets/manual', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAuthToken(token)}`,
        },
        body: JSON.stringify({
          name: name.trim() || '적 미식별 접촉',
          type,
          status: 'enemy',
          latitude: lat,
          longitude: lon,
          speed: parseFloat(speed) || 0,
          heading: parseFloat(heading) || 0,
          weapons,
          notes,
        }),
      });
      const data = await res.json();
      if (data.target) {
        onCreated(data.target);
        onClose();
      }
    } catch (e) {
      alert(`적 표적 등록 실패: ${e}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-veil" onClick={onClose}>
      <div className="modal-card glass hostile-modal-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <span className="eyebrow red">ATAK HOSTILE MARKING</span>
          <div className="modal-title">적(Hostile) 위치 수동 등록</div>
          <button type="button" className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body scroll">
          <div className="form-row">
            <label>지정 위치 (좌표)</label>
            <div className="mono coord-preview">{dms(lat, true)} {dms(lon, false)} (MGRS {mgrs(lat, lon)})</div>
          </div>

          <div className="form-row">
            <label>적 표적 영역/유형</label>
            <div className="type-chips">
              {(['ship', 'submarine', 'aircraft', 'land'] as const).map(tp => (
                <button
                  key={tp}
                  type="button"
                  className={`type-chip hostile ${type === tp ? 'active' : ''}`}
                  onClick={() => handleTypeChange(tp)}
                >
                  {tp === 'ship' ? '함정/수상' : tp === 'submarine' ? '잠수함/수중' : tp === 'aircraft' ? '항공기' : '지상/해안포'}
                </button>
              ))}
            </div>
          </div>

          <div className="form-row">
            <label>표적 명칭</label>
            <input value={name} onChange={e => setName(e.target.value)} />
          </div>

          <div className="form-row-grid">
            <div className="form-row">
              <label>속력 (knots)</label>
              <input type="number" value={speed} onChange={e => setSpeed(e.target.value)} className="mono" />
            </div>
            <div className="form-row">
              <label>침로 (heading °)</label>
              <input type="number" value={heading} onChange={e => setHeading(e.target.value)} className="mono" />
            </div>
          </div>

          <div className="form-row">
            <label>예상 무장</label>
            <input value={weapons} onChange={e => setWeapons(e.target.value)} />
          </div>

          <div className="form-row">
            <label>전술 조치 / 지휘 권고</label>
            <input value={notes} onChange={e => setNotes(e.target.value)} />
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>취소</button>
          <button type="button" className="btn btn-danger" disabled={submitting} onClick={submit}>
            {submitting ? '등록 중…' : '적 표적으로 전술망 등록'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 현장 사진 / 동영상 촬영 및 상대방(아테나/팀원) 전송 모달 */
export function MediaCaptureModal({
  geo,
  token,
  onClose,
  onUploaded,
}: {
  geo: GeoState;
  token?: string;
  onClose(): void;
  onUploaded(report: MediaReport): void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [mediaType, setMediaType] = useState<'photo' | 'video'>('photo');
  const [note, setNote] = useState('');
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const fix = geo.fix;
  const lat = fix?.lat ?? 37.4;
  const lon = fix?.lon ?? 125.9;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) {
      setFile(f);
      const isVid = f.type.startsWith('video');
      setMediaType(isVid ? 'video' : 'photo');
      setPreviewUrl(URL.createObjectURL(f));
    }
  };

  const submit = async () => {
    if (!file) {
      alert('촬영한 사진 또는 동영상을 선택해주세요.');
      return;
    }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('lat', String(lat));
      fd.append('lon', String(lon));
      fd.append('note', note.trim() || '현장 촬영 보고');
      fd.append('media_type', mediaType);

      const res = await fetch('/api/media/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${getAuthToken(token)}`,
        },
        body: fd,
      });
      const data = await res.json();
      if (data.report) {
        onUploaded(data.report);
        alert('현장 정보가 상대방 및 아테나에 전송되었습니다!');
        onClose();
      }
    } catch (e) {
      alert(`미디어 전송 실패: ${e}`);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="modal-veil" onClick={onClose}>
      <div className="modal-card glass media-capture-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <span className="eyebrow">ATAK FIELD MEDIA SENSOR</span>
          <div className="modal-title">현장 사진·동영상 전송</div>
          <button type="button" className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body scroll">
          <div className="form-row">
            <label>촬영 위치 (내 위치 GPS 자동 태그)</label>
            <div className="mono coord-preview">{dms(lat, true)} {dms(lon, false)} (MGRS {mgrs(lat, lon)})</div>
          </div>

          <div className="form-row">
            <label>카메라 촬영 / 파일 선택</label>
            <div className="media-capture-actions">
              <button
                type="button"
                className="btn-capture photo"
                onClick={() => {
                  if (fileInputRef.current) {
                    fileInputRef.current.accept = 'image/*';
                    fileInputRef.current.capture = 'environment';
                    fileInputRef.current.click();
                  }
                }}
              >
                📸 사진 촬영
              </button>
              <button
                type="button"
                className="btn-capture video"
                onClick={() => {
                  if (fileInputRef.current) {
                    fileInputRef.current.accept = 'video/*';
                    fileInputRef.current.capture = 'environment';
                    fileInputRef.current.click();
                  }
                }}
              >
                🎥 동영상 촬영
              </button>
              <input
                ref={fileInputRef}
                type="file"
                style={{ display: 'none' }}
                onChange={handleFileChange}
              />
            </div>
          </div>

          {previewUrl && (
            <div className="media-preview-box">
              {mediaType === 'photo' ? (
                <img src={previewUrl} alt="현장 미리보기" className="media-preview-img" />
              ) : (
                <video src={previewUrl} controls className="media-preview-video" />
              )}
              <div className="media-preview-tag">{file?.name} ({(file?.size! / 1024).toFixed(0)}KB)</div>
            </div>
          )}

          <div className="form-row">
            <label>현장 설명 / 전술 메모</label>
            <textarea
              rows={3}
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="예: NLL 1.5NM 남하 의심 어선 1척 포착, 침로 180도 기동 중"
            />
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>취소</button>
          <button type="button" className="btn btn-primary" disabled={uploading || !file} onClick={submit}>
            {uploading ? '전송 중…' : '상대방에게 현장 정보 전송'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 지도 미디어 핀 터치 시 사진/동영상 상세 뷰어 */
export function MediaViewerModal({
  report,
  token,
  onClose,
  onDeleted,
}: {
  report: MediaReport;
  token?: string;
  onClose(): void;
  onDeleted?(id: string): void;
}) {
  const [deleting, setDeleting] = useState(false);

  const handleDelete = async () => {
    if (!confirm('이 현장 미디어 보고를 삭제하시겠습니까?')) return;
    setDeleting(true);
    try {
      await fetch(`/api/media/${report.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${getAuthToken(token)}` },
      });
      if (onDeleted) onDeleted(report.id);
      onClose();
    } catch (e) {
      alert(`삭제 실패: ${e}`);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="modal-veil" onClick={onClose}>
      <div className="modal-card glass media-viewer-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <span className="eyebrow">FIELD SITUATION REPORT</span>
          <div className="modal-title">현장 미디어 보고 ({report.author_name})</div>
          <button type="button" className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body scroll">
          <div className="viewer-media-wrapper">
            {report.media_type === 'photo' ? (
              <img src={report.url} alt="현장 사진" className="viewer-media-img" />
            ) : (
              <video src={report.url} controls autoPlay className="viewer-media-video" />
            )}
          </div>

          <div className="viewer-meta-box">
            <div className="viewer-note">{report.note || '현장 설명 없음'}</div>
            <div className="viewer-details">
              <span>보고자: <b>{report.author_name} ({report.callsign || '-'})</b></span>
              <span>위치: <b className="mono">MGRS {mgrs(report.lat, report.lon)}</b></span>
              <span>시각: <span className="mono">{report.created_at}</span></span>
            </div>
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={handleDelete} disabled={deleting}>
            {deleting ? '삭제 중…' : '미디어 삭제'}
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose}>확인</button>
        </div>
      </div>
    </div>
  );
}

/** ATAK 팀원 추가/삭제 관리 모달 */
export function TeamModal({
  token,
  currentUserId,
  onClose,
}: {
  token?: string;
  currentUserId?: string;
  onClose(): void;
}) {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddForm, setShowAddForm] = useState(false);

  // 폼 상태
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [callsign, setCallsign] = useState('');
  const [password, setPassword] = useState('admin');
  const [role, setRole] = useState<'member' | 'leader'>('member');
  const [saving, setSaving] = useState(false);

  const fetchMembers = async () => {
    try {
      const res = await fetch('/api/team/members', {
        headers: { Authorization: `Bearer ${getAuthToken(token)}` },
      });
      const data = await res.json();
      if (Array.isArray(data)) setMembers(data);
    } catch { /* 무시 */ } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchMembers();
  }, []);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !displayName.trim()) {
      alert('아이디와 대원 이름을 입력해주세요.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/team/members', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAuthToken(token)}`,
        },
        body: JSON.stringify({
          username: username.trim(),
          display_name: displayName.trim(),
          callsign: callsign.trim() || null,
          role,
          password: password || 'admin',
        }),
      });
      if (res.ok) {
        setUsername('');
        setDisplayName('');
        setCallsign('');
        setShowAddForm(false);
        fetchMembers();
      } else {
        const err = await res.json();
        alert(`팀원 추가 실패: ${err.detail || '오류'}`);
      }
    } catch (e) {
      alert(`추가 실패: ${e}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (currentUserId && id === currentUserId) {
      alert('현재 로그인된 본인 계정은 삭제할 수 없습니다.');
      return;
    }
    if (!confirm(`대원 [${name}]을(를) 팀에서 삭제하시겠습니까?`)) return;
    try {
      const res = await fetch(`/api/team/members/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${getAuthToken(token)}` },
      });
      if (res.ok) {
        fetchMembers();
      } else {
        const err = await res.json();
        alert(`삭제 실패: ${err.detail || '오류'}`);
      }
    } catch (e) {
      alert(`삭제 오류: ${e}`);
    }
  };

  return (
    <div className="modal-veil" onClick={onClose}>
      <div className="modal-card glass team-modal-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <span className="eyebrow">ATAK TEAM ROSTER</span>
          <div className="modal-title">팀원 명단 및 대원 관리</div>
          <button type="button" className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body scroll">
          <div className="team-toolbar">
            <span className="team-count">등록 대원 총 <b>{members.length}명</b></span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setShowAddForm(s => !s)}
            >
              {showAddForm ? '닫기' : '＋ 신규 팀원 추가'}
            </button>
          </div>

          {showAddForm && (
            <form className="add-member-form glass" onSubmit={handleAdd}>
              <div className="form-title">신규 대원 등록</div>
              <div className="form-row-grid">
                <div className="form-row">
                  <label>로그인 아이디 *</label>
                  <input value={username} onChange={e => setUsername(e.target.value)} placeholder="예: scout2" required />
                </div>
                <div className="form-row">
                  <label>대원 이름 *</label>
                  <input value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="예: 김정찰 하사" required />
                </div>
              </div>
              <div className="form-row-grid">
                <div className="form-row">
                  <label>호출부호 (Callsign)</label>
                  <input value={callsign} onChange={e => setCallsign(e.target.value)} placeholder="예: 솔개 2" />
                </div>
                <div className="form-row">
                  <label>초기 비밀번호</label>
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="기본: admin" />
                </div>
              </div>
              <div className="form-row">
                <label>직책 / 권한</label>
                <div className="type-chips">
                  <button type="button" className={`type-chip ${role === 'member' ? 'active' : ''}`} onClick={() => setRole('member')}>
                    일반 대원 (member)
                  </button>
                  <button type="button" className={`type-chip ${role === 'leader' ? 'active' : ''}`} onClick={() => setRole('leader')}>
                    조장 / 지휘관 (leader)
                  </button>
                </div>
              </div>
              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? '등록 중…' : '대원 등록 완료'}
                </button>
              </div>
            </form>
          )}

          <div className="team-list">
            {loading ? (
              <div className="center pad muted">팀원 명단 로딩 중…</div>
            ) : members.map(m => (
              <div key={m.id} className="team-member-item glass">
                <div className="member-avatar">{m.display_name.slice(0, 1)}</div>
                <div className="member-info">
                  <div className="member-name">
                    <b>{m.display_name}</b>
                    <span className="mono muted">({m.username})</span>
                    {m.role === 'leader' && <span className="leader-badge">LEADER</span>}
                  </div>
                  <div className="member-sub">
                    호출부호: <span className="mono accent">{m.callsign || '-'}</span> · 제대: {m.unit_name}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-del-member"
                  title="팀원 삭제"
                  onClick={() => handleDelete(m.id, m.display_name)}
                >
                  삭제
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-primary" onClick={onClose}>닫기</button>
        </div>
      </div>
    </div>
  );
}

/** ATAK 상단 전술 액션 툴바 (지도 제어: 확대/축소/위성/측정/내위치 + 전술 기능: 추적/적등록/카메라/마킹/팀원/구호/비콘) */
export function TakQuickbar({
  base,
  measuring,
  followingMe,
  canLocate,
  onZoomIn,
  onZoomOut,
  onToggleBase,
  onToggleMeasure,
  onLocate,
  hasTarget,
  bloodhoundOn,
  beaconOn,
  droppingPin,
  droppingHostile,
  onToggleBloodhound,
  onToggleBeacon,
  onToggleDropPin,
  onToggleDropHostile,
  onOpenMediaCapture,
  onOpenTeamModal,
  onOpenSupportModal,
  onOpenMedevac,
}: {
  base?: 'sat' | 'vector';
  measuring?: boolean;
  followingMe?: boolean;
  canLocate?: boolean;
  onZoomIn?(): void;
  onZoomOut?(): void;
  onToggleBase?(): void;
  onToggleMeasure?(): void;
  onLocate?(): void;
  hasTarget: boolean;
  bloodhoundOn: boolean;
  beaconOn: boolean;
  droppingPin: boolean;
  droppingHostile: boolean;
  onToggleBloodhound(): void;
  onToggleBeacon(): void;
  onToggleDropPin(): void;
  onToggleDropHostile(): void;
  onOpenMediaCapture(): void;
  onOpenTeamModal(): void;
  onOpenSupportModal?(): void;
  onOpenMedevac(): void;
}) {
  return (
    <div className="tak-quickbar glass">
      {/* 1. 지도 제어 도구 (왼쪽 도구 모음 통합) */}
      {onZoomIn && (
        <button
          type="button"
          className="tak-tool-btn tak-map-btn"
          title="지도 확대 (+)"
          onClick={onZoomIn}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <span className="tak-btn-lbl">확대</span>
        </button>
      )}

      {onZoomOut && (
        <button
          type="button"
          className="tak-tool-btn tak-map-btn"
          title="지도 축소 (-)"
          onClick={onZoomOut}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path d="M5 12h14" />
          </svg>
          <span className="tak-btn-lbl">축소</span>
        </button>
      )}

      {onToggleBase && (
        <button
          type="button"
          className={`tak-tool-btn tak-map-btn ${base === 'sat' ? 'on-sat' : ''}`}
          title={base === 'sat' ? '일반 지도로 전환' : '위성 영상 지도로 전환 (데이터 주의)'}
          onClick={onToggleBase}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path d="M12 3l9 5-9 5-9-5 9-5z" />
            <path d="M3 13l9 5 9-5" />
          </svg>
          <span className="tak-btn-lbl">위성</span>
        </button>
      )}

      {onToggleMeasure && (
        <button
          type="button"
          className={`tak-tool-btn tak-map-btn ${measuring ? 'on-measure' : ''}`}
          title="거리·방위 측정 도구"
          onClick={onToggleMeasure}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path d="M3 17L17 3l4 4L7 21z" />
            <path d="M7 13l2 2M10 10l2 2M13 7l2 2" />
          </svg>
          <span className="tak-btn-lbl">측정</span>
        </button>
      )}

      {onLocate && (
        <button
          type="button"
          className={`tak-tool-btn tak-map-btn ${followingMe ? 'on-locate' : ''}`}
          disabled={!canLocate}
          title={canLocate ? '내 위치 / 자함 중심으로 이동' : 'GPS 또는 자함 위치 없음'}
          onClick={onLocate}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <circle cx="12" cy="12" r="7" />
            <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
          </svg>
          <span className="tak-btn-lbl">내위치</span>
        </button>
      )}

      {/* 지도 도구와 ATAK 전술 도구 사이 구분선 */}
      <div className="tak-sep" aria-hidden />

      {/* 2. ATAK 전술 도구 */}
      {/* 블러드하운드 추적 버튼 */}
      <button
        type="button"
        className={`tak-tool-btn ${bloodhoundOn ? 'on' : ''}`}
        disabled={!hasTarget}
        title={hasTarget ? '블러드하운드 유도 추적' : '표적을 먼저 선택하세요'}
        onClick={onToggleBloodhound}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 3v4M12 17v4M3 12h4M17 12h4" />
          <path d="M12 8L15 12L12 11L9 12L12 8Z" fill="currentColor" />
        </svg>
        <span className="tak-btn-lbl">추적</span>
      </button>

      {/* 적 위치 등록 (Hostile Marking) */}
      <button
        type="button"
        className={`tak-tool-btn hostile-btn ${droppingHostile ? 'on-hostile' : ''}`}
        title="지도 클릭하여 적(Hostile) 위치 수동 등록"
        onClick={onToggleDropHostile}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M12 2L2 12l10 10 10-10L12 2z" />
          <path d="M12 8v5M12 16h.01" />
        </svg>
        <span className="tak-btn-lbl">적등록</span>
      </button>

      {/* 현장 사진 / 동영상 카메라 촬영 및 전송 */}
      <button
        type="button"
        className="tak-tool-btn media-btn"
        title="스마트폰 카메라로 현장 사진·동영상 촬영 및 상대방 전송"
        onClick={onOpenMediaCapture}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z" />
          <circle cx="12" cy="13" r="4" />
        </svg>
        <span className="tak-btn-lbl">카메라</span>
      </button>

      {/* 일반 핀 드롭 마킹 */}
      <button
        type="button"
        className={`tak-tool-btn ${droppingPin ? 'on' : ''}`}
        title="지도 클릭하여 관심지점(POI) 마커 핀 꽂기"
        onClick={onToggleDropPin}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z" />
          <circle cx="12" cy="10" r="3" />
        </svg>
        <span className="tak-btn-lbl">마킹</span>
      </button>

      {/* 팀원 추가 / 삭제 관리 */}
      <button
        type="button"
        className="tak-tool-btn team-btn"
        title="팀원 추가 / 삭제 명단 관리"
        onClick={onOpenTeamModal}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" />
        </svg>
        <span className="tak-btn-lbl">팀원</span>
      </button>

      {/* 전술 지원 요청 (지원인력, 드론, 폭격기, 보급) */}
      {onOpenSupportModal && (
        <button
          type="button"
          className="tak-tool-btn support-btn"
          title="전술 지원 요청 (지원인력·드론·폭격기·보급)"
          onClick={onOpenSupportModal}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z" />
          </svg>
          <span className="tak-btn-lbl">지원요청</span>
        </button>
      )}

      {/* 9-Line MEDEVAC */}
      <button
        type="button"
        className="tak-tool-btn medevac"
        title="9-Line 긴급 사상자 대피 서식"
        onClick={onOpenMedevac}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M12 8v8M8 12h8" />
        </svg>
        <span className="tak-btn-lbl">구호</span>
      </button>

      {/* 비상 비콘 (911) */}
      <button
        type="button"
        className={`tak-tool-btn beacon ${beaconOn ? 'beacon-active' : ''}`}
        title="팀 비상 비콘 (SOS / TIC)"
        onClick={onToggleBeacon}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M18.36 5.64a9 9 0 11-12.72 0M12 2v10" />
        </svg>
        <span className="tak-btn-lbl">비콘</span>
      </button>
    </div>
  );
}
