// Only while the signal inspector is visible; sample the existing pre-DSP mono analyser.
export function startSignalMeter(store,modal){
    let samples=null,timer=null;
    const stop=()=>{clearInterval(timer);timer=null;samples=null;};
    const update=()=>{if(modal?.style.display!=='flex'){stop();return;}
        const s=store.state,el=document.getElementById('auditLiveInput'),a=s.analyser;
        if(!el)return;if(document.hidden||!s.isPlaying||s.isNativePlaybackActive?.()||!a||a.context!==s.audioContext||a.context.state!=='running'){el.textContent='Unavailable / paused';return;}
        try{if(samples?.length!==a.fftSize)samples=new Float32Array(a.fftSize);a.getFloatTimeDomainData(samples);let peak=0,sum=0,count=0;for(const x of samples){if(!Number.isFinite(x))continue;peak=Math.max(peak,Math.abs(x));sum+=x*x;count++;}
        const db=v=>v>0?`${(20*Math.log10(v)).toFixed(1)} dBFS`:'−∞ dBFS';el.textContent=count?`Peak ${db(peak)} · RMS ${db(Math.sqrt(sum/count))}`:'Unavailable';store.emit('ui:sync-signal-path');}catch(_){el.textContent='Unavailable';}
    };
    update();timer=setInterval(update,250);return stop;
}
