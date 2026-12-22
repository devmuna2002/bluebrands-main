(async () => {
    window.CODEXISOpenStudio(false);
    await new Promise(r => setTimeout(r, 2000));
    const g = s => {
        const e = document.querySelector(s);
        if (!e) return 'MISSING';
        const c = getComputedStyle(e), r = e.getBoundingClientRect();
        return { d: c.display, o: c.opacity, p: c.position, cls: e.className, r: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] };
    };
    return {
        body: document.body.className,
        chat: g('#chatSection'),
        cont: g('#chatContainer'),
        side: g('.chat-sidebar'),
        msgs: g('.chat-messages'),
        comp: g('.composer-box'),
        text: (document.querySelector('#chatSection') || {}).innerText ? document.querySelector('#chatSection').innerText.slice(0, 100) : ''
    };
})()
