import {clearChannelStage} from './audio-feature-routing.js';


export function createGraphLifecycle({ current, create, clear, ready = () => true, onError = console.warn, closeTimeoutMs=2500 }) {
    let replacement = null;
    let closing = null, closeWait=null;
    function init() {
        if (replacement) return null;
        const ctx = current();
        if (ctx && ctx.state !== 'closed') return ready(ctx) ? ctx : null;
        try { if (ctx) clear(ctx); const next = create(); return next && ready(next) ? next : null; }
        catch (error) { onError(error); return null; }
    }
    function ensure(force = false) {
        if (replacement) return closeWait;
        const ctx = current();
        if (!ctx || ctx.state === 'closed' || (!force && ready(ctx))) return Promise.resolve(init());

        closing = ctx;
        replacement = Promise.resolve().then(async () => {
            try { await ctx.close(); }
            catch (error) {
                onError(error);
                if (ctx.state !== 'closed') return current() === ctx && ready(ctx) ? ctx : null;
            }
            if (ctx.state !== 'closed') {
                onError(new Error('AudioContext close completed without closing'));
                return null;
            }

            if (current() !== ctx) return null;
            clear(ctx);
            if (current()) return null;
            const next = create(); return next && ready(next) ? next : null;
        }).catch(error => { onError(error); return null; })
          .finally(() => { replacement = null; closing = null; closeWait=null; });


        let timer;
        closeWait=Promise.race([replacement,new Promise(resolve=>{timer=setTimeout(()=>{
            onError(new Error('AudioContext close timed out; existing graph remains owned'));
            resolve(null);
        },closeTimeoutMs);})]).finally(()=>clearTimeout(timer));
        return closeWait;
    }
    return { init, ensure, isClosing: ctx => closing === ctx, get replacing() { return replacement !== null; } };
}


export function createWorkletLoader({ current, isCurrent, install, failed, timeoutMs=4000 }) {
    const attempts = new WeakMap();
    return function load() {
        const ctx = current();
        if (!ctx?.audioWorklet || ctx.state === 'closed') return Promise.resolve();
        if (attempts.has(ctx)) return attempts.get(ctx);
        const task = Promise.resolve().then(async () => {
            if (!isCurrent(ctx)) return;
            let timer;
            try{await Promise.race([ctx.audioWorklet.addModule('scripts/dsp-worklet-processor.js?v=3.0.0-dev.7.55'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('DSP module load timed out')),timeoutMs);})]);}
            finally{clearTimeout(timer);}
            if (isCurrent(ctx)) install(ctx);
        }).catch(error => { if (isCurrent(ctx)) failed(error); });
        attempts.set(ctx, task);
        return task;
    };
}


const NODE_KEYS = ['audioSourceNode', 'softwareSourceNode', 'softwareSourceGainNode',
    'outputGate', 'analyser', 'subsonicFilter', 'replayGainNode', 'preAmpGainNode', 'bassFilter',
    'vocalFilter', 'trebleFilter', 'ampGainNode', 'userCompressor', 'userMakeup', 'dspLimiter', 'ceilingTrimGain', 'ampSoftClipper'];
export function clearGraphNodes(state) {
    clearChannelStage(state.channelStage);state.channelStage=null;
    const disconnect = node => { try { node?.disconnect(); } catch (_) {} };
    if (state.softwareSourceNode) {
        state.softwareSourceNode.onended = null;
        try { state.softwareSourceNode.stop(); } catch (_) {}
    }
    for (const key of NODE_KEYS) { disconnect(state[key]); state[key] = null; }
    for (const node of state.peqNodes || []) disconnect(node);
    state.peqNodes = [];
    for (const node of state.xfeedNetwork?.nodes || []) disconnect(node);
    state.xfeedNetwork = null;

    for (const media of [state.audio, state.secondaryAudio]) {
        if (!media) continue;
        disconnect(media._mediaSourceNode);


        if (media._mediaSourceNode) media._wasGraphBound = true;
        media._mediaSourceNode = null;
        media._mediaSourceContext = null;
    }
}
