(async () => {
  const out = {};
  try { out.biFontLoaded = document.fonts.check('16px "bootstrap-icons"'); } catch (e) { out.biFontLoaded = String(e); }
  const probe = ['bi-grid', 'bi-construct', 'bi-palette2', 'bi-graph-up-arrow', 'bi-megaphone', 'bi-stars', 'bi-image', 'bi-window', 'bi-phone', 'bi-camera', 'bi-play-btn', 'bi-file-earmark'];
  for (const cls of probe) {
    const i = document.createElement('i');
    i.className = 'bi ' + cls;
    i.style.cssText = 'position:absolute;left:-9999px;font-size:20px;';
    document.body.appendChild(i);
    const r = i.getBoundingClientRect();
    const cs = getComputedStyle(i);
    out[cls] = { w: Math.round(r.width), h: Math.round(r.height), font: cs.fontFamily.slice(0, 30), before: cs.content };
    i.remove();
  }
  return out;
})()
