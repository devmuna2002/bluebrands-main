(async () => {
  const acc = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Accept');
  if (acc) acc.click();
  window.CODEXISOpenStudio(false);
  await new Promise(r => setTimeout(r, 700));
  const out = await generateImageSmart('a single red apple on white background, product photo', { width: 1024, height: 1024 });
  addMessage('', false, { img: { t: 'img', title: 'Library Test Apple', url: out.url, prompt: 'apple', model: out.model, ext: out.ext } });
  await new Promise(r => setTimeout(r, 900));
  const mediaCount = collectLibrary().media.length;
  showStudioPanel('library');
  await new Promise(r => setTimeout(r, 1600));
  return {
    urlKind: out.url.slice(0, 5),
    mediaCount,
    libThumbs: document.querySelectorAll('#libMedia .lib-thumb img').length,
    stripThumbs: document.querySelectorAll('#sbLibraryStrip .sb-lib-thumb img').length,
    stripCount: document.getElementById('sbLibraryCount')?.textContent,
    docsCards: document.querySelectorAll('#libDocs .lib-doc-card').length,
    libraryVisible: (() => { const p = document.getElementById('libraryPanel'); return p ? !p.hidden : null; })()
  };
})()
