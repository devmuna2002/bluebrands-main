(async () => {
  const acc = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Accept');
  if (acc) acc.click();
  window.CODEXISOpenStudio(false);
  await new Promise(r => setTimeout(r, 600));
  showStudioPanel('business');
  await new Promise(r => setTimeout(r, 700));
  const strip = document.querySelectorAll('#sbLibraryStrip .sb-lib-thumb img').length;
  const breakdown = [];
  sessions.forEach(s => (s.msgs || []).forEach(m => { if (m.t === 'img') breakdown.push(String(m.url || '').slice(0, 5) + '|' + (m.title || '').slice(0, 22)); }));
  return {
    imgRecords: breakdown,
    bizPrompts: document.querySelectorAll('#bizPromptList .biz-prompt-row').length,
    bizCards: document.querySelectorAll('.biz-card').length,
    bizShortcuts: document.querySelectorAll('.biz-shortcuts button').length,
    stripThumbsAfterReload: strip,
    stripPersistedDataUrls: [...document.querySelectorAll('#sbLibraryStrip .sb-lib-thumb img')].every(i => i.src.indexOf('data:') === 0)
  };
})()
