/**
 * 관리자 대시보드 안(/?embed=admin)에서만: 화면에 걸린 스타일의 작은 글씨(14px 이하)를 1px 키운다.
 * PC 큰 화면에서 단말용 작은 글씨가 잘 안 보이기 때문. 단말 화면에는 쓰지 않는다.
 * 스타일 파일을 고치지 않고 불러온 규칙을 한 번씩만 고친다 (나중에 붙는 스타일도 붙을 때 고친다).
 */
const done = new WeakSet<CSSStyleSheet>();

function bumpRules(rules: CSSRuleList, by: number, maxPx: number) {
  for (const r of Array.from(rules)) {
    if (r instanceof CSSStyleRule) {
      const v = r.style.getPropertyValue('font-size').trim();
      const m = /^(\d+(?:\.\d+)?)px$/.exec(v);
      if (m && Number(m[1]) <= maxPx) r.style.setProperty('font-size', `${Number(m[1]) + by}px`, r.style.getPropertyPriority('font-size'));
    } else if ('cssRules' in r && (r as CSSGroupingRule).cssRules) {
      bumpRules((r as CSSGroupingRule).cssRules, by, maxPx); // @media · @supports 안쪽
    }
  }
}

function bumpSheet(sheet: CSSStyleSheet, by: number, maxPx: number) {
  if (done.has(sheet)) return;
  try {
    bumpRules(sheet.cssRules, by, maxPx);
    done.add(sheet);
  } catch { /* 다른 출처 스타일은 읽을 수 없다 — 건너뛴다 */ }
}

export function bumpFonts(by = 1, maxPx = 14) {
  const all = () => { for (const s of Array.from(document.styleSheets)) bumpSheet(s, by, maxPx); };
  all();
  // 나중에 붙는 스타일(지연 로드 화면 등)도
  new MutationObserver(muts => {
    for (const m of muts) for (const n of Array.from(m.addedNodes)) {
      if (n instanceof HTMLLinkElement && n.rel === 'stylesheet') n.addEventListener('load', all, { once: true });
      else if (n instanceof HTMLStyleElement) queueMicrotask(all);
    }
  }).observe(document.head, { childList: true });
  window.addEventListener('load', all, { once: true });
}
