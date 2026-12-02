// Bounded, recoverable in-app notices. Never require reading a toast to operate the player.
export function createNotificationCenter({doc = document, schedule = setTimeout, cancel = clearTimeout} = {}) {
    const entries = [];
    const view = doc.defaultView;
    let observer = null, modalObserver = null;
    const activeModal=()=>[...doc.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]')].filter(el=>el.getClientRects().length).at(-1)||null;
    const modalOpen=()=>Boolean(activeModal());
    let modalNotice = null;
    let modalNoticeTimer = null;
    function clearModalNotice() {
        cancel(modalNoticeTimer);
        modalNoticeTimer = null;
        modalNotice?.remove();
        modalNotice = null;
    }
    function inlineModalMessage(message, level = 'info', duration = 3200) {
        const modal = activeModal();
        if (!modal) return;
        const target = modal.matches('dialog')
            ? (modal.querySelector('.modalCard, form') || modal)
            : (modal.querySelector('.modalCard, .slskModalCard') || modal);
        if (!modalNotice || !target.contains(modalNotice)) {
            modalNotice?.remove();
            modalNotice = doc.createElement('p');
            modalNotice.className = 'modalInlineNotice';
            modalNotice.setAttribute('role', level === 'error' ? 'alert' : 'status');
            target.append(modalNotice);
        }
        modalNotice.textContent = message;
        cancel(modalNoticeTimer);
        modalNoticeTimer = null;
        if (level !== 'error') {
            const delay = Math.max(2800, Math.min(6000, Number.isFinite(duration) ? duration : 3200));
            modalNoticeTimer = schedule(() => {
                clearModalNotice();
                if (!entries.length) stopPosition();
            }, delay);
        }
    }
    function syncModal() {
        const hidden = modalOpen();
        if (modalNotice && (!hidden || !activeModal().contains(modalNotice))) clearModalNotice();
        if (!entries.length && !modalNotice) stopPosition();
        const container = doc.getElementById('cachyToastContainer');
        if (container) container.hidden = hidden;
        for (const e of entries) { if (hidden) pause(e); else arm(e); }
    }
    const hudEl=()=>doc.getElementById('debugHudContainer');
    function dockTop(el){const r=el.getBoundingClientRect().top;return el.offsetParent===null?Math.min(r,el.offsetTop):r;}
    function position() {
        const container = doc.getElementById('cachyToastContainer');
        if (!container || !view) return;
        const docks = [doc.getElementById('persistentMiniPlayer'), doc.querySelector('.mobileTabBar'), hudEl()];
        const top = Math.min(view.innerHeight, ...docks.filter(el=>el?.getClientRects().length).map(dockTop));
        container.style.setProperty('--toast-bottom', `${Math.max(12,view.innerHeight-top+8)}px`);
    }
    function watchPosition() {
        if ((!entries.length&&!modalNotice) || !view || modalObserver || observer) return;
        position();
        const hud=hudEl();
        if(view.MutationObserver){
            modalObserver=new view.MutationObserver(()=>{syncModal();position();});
            for(const el of [...doc.querySelectorAll('[role="dialog"][aria-modal="true"], dialog'), hud].filter(Boolean))
                modalObserver.observe(el,{attributes:true,attributeFilter:['style','class','hidden','open']});
        }
        hud?.addEventListener('animationend',position);
        view.addEventListener('resize',position);
        if (view.ResizeObserver) {
            observer = new view.ResizeObserver(position);
            for (const el of [doc.getElementById('persistentMiniPlayer'),doc.querySelector('.mobileTabBar'),hud]) if(el) observer.observe(el);
        }
    }
    function stopPosition() {
        hudEl()?.removeEventListener('animationend',position);
        observer?.disconnect();observer=null;modalObserver?.disconnect();modalObserver=null;
        view?.removeEventListener('resize',position);
    }
    const priority = entry => entry.action ? 3 : entry.level === 'error' ? 2 : entry.level === 'warning' ? 1 : 0;
    function remove(entry, restoreFocus = false) {
        const index = entries.indexOf(entry);
        if (index < 0) return;
        cancel(entry.timer); entries.splice(index, 1);
        const focused = entry.element.contains(doc.activeElement);
        entry.element.remove();
        if(!entries.length&&!modalNotice) stopPosition();
        if (restoreFocus && focused && entry.origin?.isConnected) entry.origin.focus({preventScroll:true});
    }
    function pause(entry) { cancel(entry.timer); entry.timer = null; }
    function arm(entry) {
        pause(entry);
        if (entry.level === 'error' || entry.hover || entry.element.contains(doc.activeElement) || modalOpen()) return;
        entry.timer = schedule(() => remove(entry), entry.duration);
    }
    return function notify(message, actionText = null, callback = null, duration = 3200, level = 'info') {
        const action = Boolean(actionText && typeof callback === 'function');
        level = ['success','warning','error'].includes(level) ? level : 'info';
        message = String(message ?? '').trim();
        if (!message) return;
        if(!action&&modalOpen()){inlineModalMessage(message, level, duration);watchPosition();return;}
        // Identical informational messages share one slot; separate Undo callbacks never coalesce.
        const duplicate = !action && entries.find(e => !e.action && e.message === message && e.level === level);
        if (duplicate) { arm(duplicate); return; }
        const entry = {message, level, action, timer:null, hover:false, origin:doc.activeElement,
            duration:Math.max(Number.isFinite(duration) ? duration : 3200, action ? 10000 : ['warning','error'].includes(level) ? 8000 : 2800)};
        if (entries.length >= 2) {
            const candidate = entries.filter(e => !e.element.contains(doc.activeElement) && !e.hover && priority(e) <= priority(entry)).sort((a,b)=>priority(a)-priority(b))[0];
            if (!candidate) return; // Keep a bounded stack; durable task state belongs in its own panel.
            remove(candidate);
        }
        let container = doc.getElementById('cachyToastContainer');
        if (!container) { container = doc.createElement('div'); container.id='cachyToastContainer'; container.className='toastContainer'; doc.body.append(container); }
        // Per-message live regions, not an announcing parent plus nested regions.
        container.removeAttribute('aria-live');
        container.setAttribute('role','region'); container.setAttribute('aria-label','Notifications');
        const toast = entry.element = doc.createElement('div'); toast.className=`cachyToast${level==='info'?'':' '+level}`;
        const msg = doc.createElement('span'); msg.className='toastMsg'; msg.setAttribute('role',level==='error'?'alert':'status');
        msg.setAttribute('aria-atomic','true');
        const actions = doc.createElement('div'); actions.className='toastActions';
        const button = (label, cls, handler) => { const b=doc.createElement('button'); b.type='button'; b.className=cls; b.textContent=label; b.addEventListener('click',handler); actions.append(b); return b; };
        if (action) button(actionText,'toastUndoBtn',()=>{ remove(entry,true); Promise.resolve().then(callback).catch(()=>notify('The requested action could not be completed.',null,null,8000,'error')); });
        const dismiss=button('×','toastDismissBtn',()=>remove(entry,true)); dismiss.setAttribute('aria-label','Dismiss notification');
        const heading=doc.createElement('span'); heading.className='toastHeading'; heading.textContent=({info:'Notice',success:'Success',warning:'Warning',error:'Error'})[level]; heading.setAttribute('aria-hidden','true');
        const copy=doc.createElement('div'); copy.className='toastCopy'; copy.append(heading,msg);
        toast.append(copy,actions); container.append(toast); entries.push(entry);
        watchPosition();position();syncModal();
        msg.textContent=message;
        toast.addEventListener('pointerenter',()=>{entry.hover=true;pause(entry)});
        toast.addEventListener('pointerleave',()=>{entry.hover=false;arm(entry)});
        toast.addEventListener('focusin',()=>pause(entry));
        toast.addEventListener('focusout',()=>queueMicrotask(()=>{if(entries.includes(entry))arm(entry)}));
        arm(entry);
    };
}

// Shared themed decision dialog. Fail closed if unavailable or another decision is active.
let decisionPending = false;
async function requestDecision(message, {title='Confirm action', initial=null, acceptLabel='Continue', validateInput=null} = {}) {
    const dialog = globalThis.document?.getElementById('appNoticeDialog');
    const isPrompt = initial !== null;
    const cancelled = isPrompt ? null : false;
    if (decisionPending || !dialog?.showModal) return cancelled;
    const doc = dialog.ownerDocument, trigger = doc.activeElement;
    const input = dialog.querySelector('#appNoticeInput');
    const label = dialog.querySelector('#appNoticeInputLabel');
    decisionPending = true;
    dialog.querySelector('#appNoticeTitle').textContent = title;
    dialog.querySelector('#appNoticeMessage').textContent = String(message);
    dialog.querySelector('button[value="accept"]').textContent = acceptLabel;
    label.hidden = !isPrompt;
    input.disabled = !isPrompt;
    input.value = isPrompt ? String(initial) : '';
    dialog.returnValue = 'cancel';
    const form = input.form;
    const accept = dialog.querySelector('button[value="accept"]');
    let error, sign;
    const clearError = () => { error?.remove(); error=null; input.removeAttribute('aria-invalid'); input.removeAttribute('aria-errormessage'); };
    const validate = event => {
        if (event.submitter !== accept) return;
        const message = validateInput(input.value);
        if (!message) return;
        event.preventDefault();
        clearError();
        error=doc.createElement('p'); error.id='appNoticeInputError'; error.setAttribute('role','alert'); error.textContent=message;
        label.after(error); input.setAttribute('aria-invalid','true'); input.setAttribute('aria-errormessage',error.id); input.focus();
    };
    const enter = event => { if(event.key==='Enter'&&!event.isComposing){event.preventDefault();form.requestSubmit(accept);} };
    if (isPrompt && validateInput) {
        input.inputMode='decimal';
        // Some mobile decimal keyboards omit a minus key.
        sign=doc.createElement('button'); sign.type='button'; sign.className='actionBtn'; sign.textContent='Change sign';
        sign.addEventListener('click',()=>{input.value=input.value.startsWith('-')?input.value.slice(1):'-'+input.value.replace(/^\+/,'');clearError();input.focus();});
        label.after(sign); form.addEventListener('submit',validate); input.addEventListener('input',clearError); input.addEventListener('keydown',enter);
    }
    try {
        return await new Promise(resolve => {
            const close = () => resolve(dialog.returnValue === 'accept' ? (isPrompt ? input.value : true) : cancelled);
            dialog.addEventListener('close',close,{once:true});
            try { dialog.showModal(); (isPrompt ? input : dialog.querySelector('button[value="cancel"]')).focus({preventScroll:true}); if(isPrompt && validateInput) input.select(); }
            catch (_) { dialog.removeEventListener('close',close); resolve(cancelled); }
        });
    } finally {
        if(isPrompt && validateInput){form.removeEventListener('submit',validate);input.removeEventListener('input',clearError);input.removeEventListener('keydown',enter);input.removeAttribute('inputmode');sign?.remove();clearError();}
        decisionPending=false; input.value=''; if(trigger?.isConnected) trigger.focus({preventScroll:true});
    }
}
export const confirmAction = (message, options) => requestDecision(message, options);
export const promptAction = (message, initial='', options={}) => requestDecision(message, {...options,initial});
