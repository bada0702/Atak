/**
 * 내 위치 방위 원(나침반): 내 위치를 중심으로 1° 눈금, 10° 마다 숫자, 동서남북 글자를 그린다.
 * 지도 마커(rotationAlignment 'map')로 붙여 지도를 돌려도 진북에 맞춰 함께 돈다.
 * 가운데 바늘(id="rose-needle")은 내가 향한 방위로 돌리고, 그 방위 숫자(id="rose-hdg")를 아래에 쓴다.
 */
const C = 200; // viewBox 중심 (0..400)
const R = 196; // 눈금 바깥 반지름

const at = (deg: number, r: number) => {
  const t = (deg * Math.PI) / 180;
  return [+(C + r * Math.sin(t)).toFixed(1), +(C - r * Math.cos(t)).toFixed(1)] as const;
};

export function compassRoseSvg(): string {
  let ticks = '';
  for (let d = 0; d < 360; d++) {
    const len = d % 10 === 0 ? 18 : d % 5 === 0 ? 12 : 7;
    const [x0, y0] = at(d, R), [x1, y1] = at(d, R - len);
    ticks += `M${x0} ${y0}L${x1} ${y1}`;
  }
  let nums = '';
  for (let d = 0; d < 360; d += 10) {
    nums += `<text x="${C}" y="${C - R + 34}" transform="rotate(${d} ${C} ${C})">${d === 0 ? 360 : d}</text>`;
  }
  const cards = ([['N', 0, '#ff3b30'], ['E', 90, '#fff'], ['S', 180, '#5aa9ff'], ['W', 270, '#fff']] as const)
    .map(([k, d, c]) => { const [x, y] = at(d, R - 62); return `<text x="${x}" y="${y}" fill="${c}">${k}</text>`; }).join('');
  return `<svg viewBox="0 0 400 400" xmlns="http://www.w3.org/2000/svg">
<path d="${ticks}" stroke="#000" stroke-opacity=".55" stroke-width="3.2"/>
<path d="${ticks}" stroke="#fff" stroke-width="1.4"/>
<g class="rose-num">${nums}</g>
<g class="rose-card">${cards}</g>
<g id="rose-needle"><path d="M${C} ${C - 22}L${C} ${C - R + 22}" stroke="#ff3b30" stroke-width="2.4"/><path d="M${C} ${C - R + 14}l-6 16h12z" fill="#ff3b30"/></g>
<text id="rose-hdg" class="rose-hdg" x="${C}" y="${C + 44}"></text>
</svg>`;
}
