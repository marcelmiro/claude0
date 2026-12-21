// Makes portkey's text in a Linux Chrome screenshot set like iOS Safari sets it. Inject it into
// the page before the screenshot (docs/portkey-design-loop.md § Gotchas), e.g. with inspect-ui:
//   act <url> "eval:$(cat scripts/ios-text.js)" … --width 393 --height 852 --dpr 3
//
// iOS draws `-apple-system` text in SF Pro Text below 20pt and SF Pro Display from 20pt, and
// Core Text adds the font's size-dependent tracking (its `trak` table): looser below 12pt,
// tighter above. Chrome reads no `trak` table, so the system font's text came out 7–13% narrower
// than on the iPhone. With fontconfig mapping the system names to SF Pro Text, this script adds
// the tracking, and switches 20px+ text to SF Pro Display. Monospace text (SF Mono has no `trak`)
// keeps the author's spacing. Re-applied on every DOM change, so it holds across renders.
(() => {
  // The `trak` table of Apple's SF-Pro.ttf, normal track: [point size, 1/2048 em].
  const TRAK = [
    [6, 82],
    [9, 38],
    [10, 24],
    [11, 12],
    [12, 0],
    [13, -12],
    [14, -22],
    [15, -32],
    [16, -40],
    [17, -52],
    [20, -46],
    [22, -24],
    [24, 6],
    [28, 28],
    [32, 26],
    [36, 21],
    [50, 14],
    [64, 7],
    [80, 0],
  ];
  const trackEm = (size) => {
    if (size <= TRAK[0][0]) return TRAK[0][1] / 2048;
    for (let i = 1; i < TRAK.length; i++) {
      const [a, va] = TRAK[i - 1];
      const [b, vb] = TRAK[i];
      if (size <= b) return (va + ((vb - va) * (size - a)) / (b - a)) / 2048;
    }
    return 0;
  };
  const SYSTEM = /^\s*(-apple-system|BlinkMacSystemFont|system-ui|"SF Pro (Text|Display)")\b/;
  const touched = new Set();
  const apply = () => {
    // Clear ours first, so every read below is the author's value, not one we set.
    for (const e of touched) {
      e.style.removeProperty("letter-spacing");
      e.style.removeProperty("font-family");
    }
    touched.clear();
    const plan = [];
    for (const e of document.querySelectorAll("body, body *")) {
      const cs = getComputedStyle(e);
      const size = parseFloat(cs.fontSize);
      const base = cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing);
      const system = SYSTEM.test(cs.fontFamily);
      plan.push([e, system ? base + trackEm(size) * size : base, system && size >= 20 ? `"SF Pro Display", ${cs.fontFamily}` : null]);
    }
    for (const [e, spacing, family] of plan) {
      e.style.setProperty("letter-spacing", `${spacing}px`);
      if (family) e.style.setProperty("font-family", family);
      touched.add(e);
    }
  };
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      observer.disconnect();
      apply();
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class"],
      });
    });
  });
  apply();
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class"] });
  return "ios-text on";
})();
