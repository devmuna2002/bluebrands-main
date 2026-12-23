(async () => {
  if (window.CODEXISOpenStudio) window.CODEXISOpenStudio(false);
  await new Promise(r => setTimeout(r, 500));
  if (typeof showStudioPanel === 'function') showStudioPanel('business');
  await new Promise(r => setTimeout(r, 600));
  const tile = document.querySelector('.biz-card-ic');
  const icon = tile ? tile.querySelector('i') : null;
  if (!tile || !icon) return { err: 'not found', hasBiz: !!tile };
  const tr = tile.getBoundingClientRect(), ir = icon.getBoundingClientRect();
  const cs = getComputedStyle(icon), cb = getComputedStyle(icon, '::before');
  return {
    tile: [Math.round(tr.width), Math.round(tr.height)],
    iconBox: [Math.round(ir.width), Math.round(ir.height), Math.round(ir.x - tr.x), Math.round(ir.y - tr.y)],
    iconFontSize: cs.fontSize, iconDisplay: cs.display, iconFontFamily: cs.fontFamily.slice(0, 40),
    beforeContent: cb.content, beforeFontSize: cb.fontSize, beforeFontFamily: cb.fontFamily.slice(0, 40)
  };
})()
