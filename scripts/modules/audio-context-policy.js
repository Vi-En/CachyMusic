export function createPlaybackAudioContext(AudioCtor, latencyHint, highRate=false, requestedRate=null) {
    const rate=requestedRate || (highRate?96000:null);
    if(rate){try{return new AudioCtor({latencyHint,sampleRate:rate});}catch(_){}}
    try { return new AudioCtor({latencyHint}); }
    catch (_) { return new AudioCtor(); }
}


export async function requireRunningGraph({context, current, confirmed, resume, timeoutMs=1200}) {
    const check=()=>context&&current()===context&&confirmed();
    if(!check())throw Error('Audio output route is not connected.');
    if(context.state==='running')return context;
    if(context.state==='closed')throw Error('Audio output is closed.');
    let timer;
    try{
        await Promise.race([Promise.resolve(resume()),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Audio output did not resume. Press Play to retry.')),timeoutMs);})]);
    }finally{clearTimeout(timer);}
    if(!check()||context.state!=='running')throw Error('Audio output is not running. Check the output device and press Play to retry.');
    return context;
}


export function canActivatePreparedWorklet({configured,previousRoute,audible,held}){
    return Boolean(configured&&(previousRoute==='worklet'||!audible||held));
}


export async function startMediaWithDeadline(media,{timeoutMs=8000}={}){
    let timer;
    try{return await Promise.race([Promise.resolve(media.play()),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Media playback did not start. Press Play to retry.')),timeoutMs);})]);}
    finally{clearTimeout(timer);}
}
