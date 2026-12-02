// Desktop-only interaction choreography. Final layout is committed synchronously;
// short compositor animations describe the change without resizing live canvases each frame.
const compactQuery = '(max-width: 768px), (max-height: 500px) and (orientation: landscape)';
const duration = 240;
const easing = 'cubic-bezier(.22, 1, .36, 1)';
const moving = new Map();
const leaving = new Map();
const compact = () => window.matchMedia(compactQuery).matches;
const motionAllowed = () => !compact() && !window.matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.dataset.reducedMotion !== 'true';
const playerView = () => document.body.classList.contains('view-player');

function setInert(element, inert, fallback) {
    if (!element) return;
    if (inert && element.contains(document.activeElement)) {
        if (fallback?.getClientRects().length && getComputedStyle(fallback).visibility !== 'hidden') fallback.focus({preventScroll:true});
        else document.activeElement?.blur?.();
    }
    element.inert = inert;
}

export function syncDesktopChrome() {
    const desktop = !compact();
    const body = document.body;
    const search = document.getElementById('headerSearchContainer');
    const details = document.getElementById('infoPanel');
    const library = document.querySelector('.trackListPanel');
    const libraryClosed = body.classList.contains('tracklist-collapsed');
    const searchable = document.getElementById('tabLibrary')?.getAttribute('aria-selected') === 'true' ||
        (document.getElementById('tabPlaylists')?.getAttribute('aria-selected') === 'true' &&
            document.getElementById('tabPlaylists')?.dataset.searchable === 'true');
    body.classList.toggle('library-search-hidden', desktop && (!playerView() || libraryClosed || !searchable));
    const detailsClosed = body.classList.contains('metadata-collapsed');
    const fallback = playerView() ? document.getElementById('tracklistToggleBtn') : document.querySelector('.topBar [aria-current="page"]');
    setInert(search, body.classList.contains('library-search-hidden'), fallback);
    setInert(details, desktop && detailsClosed, document.getElementById('metadataToggleBtn'));
    setInert(library, desktop && libraryClosed, document.getElementById('tracklistToggleBtn'));
    if (!desktop || !playerView()) cancelDesktopMotion();
}

function clearExit(panel) {
    delete panel.dataset.desktopLeaving;
    for (const name of ['--exit-x','--exit-y','--exit-w','--exit-h']) panel.style.removeProperty(name);
}

function cancelExit(panel) {
    const animation = leaving.get(panel);
    if (animation) {
        leaving.delete(panel);
        animation.cancel();
    }
    clearExit(panel);
}

export function cancelDesktopMotion() {
    for (const [element, animation] of moving) { animation.cancel(); moving.delete(element); }
    for (const panel of leaving.keys()) cancelExit(panel);
}

function play(element, keyframes, options = {}) {
    if (typeof element.animate !== 'function') return;
    let animation;
    try { animation = element.animate(keyframes, {duration, easing, ...options}); }
    catch (_) { return; } // Motion is optional; never reject a functional state change.
    moving.set(element, animation);
    const done = () => { if (moving.get(element) === animation) moving.delete(element); };
    animation.finished.then(done, done);
}

export function animateDesktopPanelChange(panel, willCollapse, commit, animate = true) {
    if (!panel || !animate || !motionAllowed() || !playerView() || typeof panel.animate !== 'function') {
        cancelDesktopMotion();
        commit();
        syncDesktopChrome();
        return;
    }
    // Read the currently painted positions before cancelling an interrupted transition.
    const grid = document.querySelector('.gridContainer');
    if (!grid) { commit(); syncDesktopChrome(); return; }
    const elements = [...document.querySelectorAll('.playerDeck :is(.turntableCon,.lyricsCon,.deckTopControls,.playerEmptyPrompt), .playerDeck > :is(.trackMeta,.timelineCon,.mediaCon,.deckAudioControls)')];
    const first = new Map(elements.map(el => [el,el.getBoundingClientRect()]));
    const old = panel.getBoundingClientRect();
    const base = grid.getBoundingClientRect();
    const visible = old.width > 0 && old.height > 0;
    const exitWasPending = leaving.has(panel);
    const oldOpacity = visible ? Number(getComputedStyle(panel).opacity) : 0;
    cancelDesktopMotion();
    // Preserve the departing panel as an inert, absolutely positioned visual only.
    // It has no grid track and no cloned controls, IDs, or event handlers.
    if (willCollapse && visible && !exitWasPending) {
        panel.dataset.desktopLeaving = 'true';
        for (const [name,value] of [['--exit-x',old.left-base.left],['--exit-y',old.top-base.top],['--exit-w',old.width],['--exit-h',old.height]]) panel.style.setProperty(name,`${value}px`);
    }
    commit();
    syncDesktopChrome();
    // Batch geometry reads before starting animations; no read/write interleaving.
    const final = new Map(elements.map(el => [el,el.getBoundingClientRect()]));
    for (const element of elements) {
        const a=first.get(element), b=final.get(element);
        if (!a.width || !a.height || !b.width || !b.height) continue;
        const dx=(a.left+a.right-b.left-b.right)/2, dy=(a.top+a.bottom-b.top-b.bottom)/2;
        const scale=element.classList.contains('turntableCon') ? Math.min(2,Math.max(.5,a.width/b.width)) : 1;
        if (Math.abs(dx)+Math.abs(dy)<.5 && Math.abs(scale-1)<.005) continue;
        play(element,[{translate:`${dx}px ${dy}px`,scale:String(scale)},{translate:'0px 0px',scale:'1'}]);
    }
    const side=panel.id==='infoPanel' ? -1 : 1;
    if (panel.dataset.desktopLeaving === 'true') {
        let animation;
        try { animation=panel.animate([{opacity:oldOpacity,translate:'0px 0px'},{opacity:0,translate:`${side*18}px 0px`}],{duration:180,easing,fill:'both'}); }
        catch (_) { clearExit(panel); return; }
        leaving.set(panel,animation);
        const done=()=>{if(leaving.get(panel)===animation){leaving.delete(panel);clearExit(panel);animation.cancel();}};
        animation.finished.then(done,done);
    } else if (!willCollapse) {
        const end = panel.getBoundingClientRect();
        const startX = exitWasPending && visible ? old.left-end.left : side*14;
        play(panel,[{opacity:exitWasPending ? oldOpacity : 0,translate:`${startX}px 0px`},{opacity:1,translate:'0px 0px'}]);
    }
}
