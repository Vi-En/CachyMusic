import {promptAction} from './notification-center.js';
import {normalizeDynamics} from './dynamics-settings.js';
import {showToast, safeStorage} from './utils.js';
import {PEQ_FREQS,store} from './state.js';
// Fixed-band gains use one decimal place, matching the slider's 0.1 dB step.
export function validateBandGain(raw){
    const value=String(raw).trim();
    if(!/^[+-]?(?:[0-9]+(?:\.[0-9])?|\.[0-9])$/.test(value))return 'Enter a signed number with up to one decimal place.';
    return '';
}
export function bindPeqExtras({s,peqGrid,peqModal,autoEqDrawer,autoEqInput,editAudioControl,updateWorkletParams,updatePreAmpGain,updateAudioRouting,updateLimiterState,drawPeqCurve,getConfirmedAudioRoute=()=>null}){
    [...peqGrid.querySelectorAll('.peqFaderCol')].forEach((col,i)=>{const slider=col.querySelector('.peqSlider'),freq=PEQ_FREQS[i],hzText=freq>=1000?`${freq/1000}k`:String(freq);
            const exact=col.querySelector('.peqFaderDb');
            let hold=null, editing=false, start=null, lastTap=-Infinity;
            async function editExact(){
                if(editing)return;editing=true;
                try{
                    const raw=await promptAction(`Gain at ${hzText} Hz (limited to ±20 dB)`,String(s.peqGains[i]),{title:'Exact band gain',acceptLabel:'Apply',validateInput:validateBandGain});
                    if(raw===null||raw===false||raw===undefined)return;
                    if(validateBandGain(raw))return;
                    slider.value=String(Math.max(-20, Math.min(20,Number(raw))));slider.dispatchEvent(new Event('input',{bubbles:true}));
                }finally{editing=false;}
            }
            const cancelHold=()=>{clearTimeout(hold);hold=null;start=null;};
            exact.addEventListener('pointerdown',e=>{if(e.pointerType==='mouse')return;start=[e.clientX,e.clientY];hold=setTimeout(()=>{hold=null;lastTap=-Infinity;void editExact();},500);});
            exact.addEventListener('pointermove',e=>{if(start&&Math.hypot(e.clientX-start[0],e.clientY-start[1])>10)cancelHold();});
            for(const type of ['pointerup','pointercancel','pointerleave'])exact.addEventListener(type,cancelHold);
            exact.addEventListener('click',e=>{if(e.detail===0||!matchMedia('(pointer:coarse)').matches){void editExact();return;}const now=performance.now();if(now-lastTap<350)void editExact();lastTap=now;});
    });
    const advanced=document.getElementById('peqAdvancedToggle'), panel=document.getElementById('peqDynamics');
    const refresh=()=>{const sr=s.audioContext?.sampleRate||48000;const native=Boolean(s.isNativePlaybackActive?.());const route=getConfirmedAudioRoute();const enabled=sr*.45>=24000&&!native;const dsp=!native&&(!route||route!=='direct'||Boolean(s.audioContext));
        [...peqGrid.children].forEach((col,i)=>{const ok=dsp&&PEQ_FREQS[i]<=sr*.45;col.querySelectorAll('button,input').forEach(e=>e.disabled=!ok);col.title=ok?'':`${PEQ_FREQS[i]} Hz requires a higher-rate graph`;});
        panel.querySelectorAll('[data-dynamics]').forEach(el=>{el.disabled=!dsp||(['threshold','ratio','attack','release','makeup'].includes(el.dataset.dynamics)&&!s.dynamics.enabled);});
        document.getElementById('peqHighRate').disabled=native||!(window.AudioContext||window.webkitAudioContext);
        document.getElementById('peqRateStatus').textContent=`${s.audioContext?sr/1000+' kHz graph':'Graph not initialized'} · ${enabled?'24 kHz available':'24 kHz unavailable at this rate'}${s.isNativePlaybackActive?.()?' · Android native output bypasses these controls':''}`;};
    const update=()=>{peqModal.classList.toggle('peq-advanced',advanced.checked);panel.hidden=!advanced.checked;refresh();};advanced.addEventListener('change',update);update();
    const fields=[...panel.querySelectorAll('[data-dynamics]')];const sync=()=>fields.forEach(el=>{const v=s.dynamics[el.dataset.dynamics];if(el.type==='checkbox')el.checked=v;else el.value=v;});sync();
    for(const el of fields)el.addEventListener('change',async()=>{if(el.type!=='checkbox'&&(el.value===''||!Number.isFinite(el.valueAsNumber))){sync();return;}await editAudioControl(()=>{s.dynamics=normalizeDynamics({...s.dynamics,[el.dataset.dynamics]:el.type==='checkbox'?el.checked:el.valueAsNumber});const now=s.audioContext?.currentTime||0;for(const [node,flag,key] of [[s.bassFilter,s.isBassBoost,"bassGain"],[s.vocalFilter,s.isVocalBoost,"vocalGain"],[s.trebleFilter,s.isTrebleBoost,"trebleGain"]])node?.gain?.setTargetAtTime(flag?s.dynamics[key]:0,now,.04);if(s.ampGainNode&&s.audioContext){const over=!s.isHardwareGain?Math.max(0,Math.min(1,(s.currentVolumeValue-1)/.5))*3:0;s.ampGainNode.gain.setTargetAtTime(Math.pow(10,((s.isAmpBoost?s.dynamics.ampGain:0)+over)/20),now,.04);}updatePreAmpGain(now);updateLimiterState(now);updateWorkletParams();updateAudioRouting();drawPeqCurve();});sync();refresh();});
    const high=document.getElementById('peqHighRate');high.checked=s.highRateGraph;high.addEventListener('change',()=>{s.highRateGraph=high.checked;safeStorage.setItem('cachymusic_high_rate_graph',String(high.checked));});
    document.getElementById('playerPeqBtn')?.addEventListener('click',refresh);peqModal.addEventListener('focusin',refresh);store.subscribe('ui:sync-dac-status',()=>{if(peqModal.style.display==='flex'){refresh();drawPeqCurve();}});
    const fileInput=document.getElementById('peqAutoEqFile'),name=document.getElementById('peqProfileName');let generation=0;
    async function loadProfile(file){const token=++generation;autoEqInput.value='';name.textContent='No profile selected';if(!file||! /\.txt$/i.test(file.name)||file.size>262144){showToast('Choose one AutoEQ text profile (up to 256 KiB).');return;}try{const text=await file.text();if(token===generation){autoEqInput.value=text;name.textContent=file.name;}}catch(_){if(token===generation)showToast('Unable to read profile.');}}
    fileInput.addEventListener('change',()=>void loadProfile(fileInput.files[0]));
    autoEqDrawer.addEventListener('dragover',e=>{if(e.dataTransfer?.types.includes('Files'))e.preventDefault();});
    autoEqDrawer.addEventListener('drop',e=>{if(!e.dataTransfer?.types.includes('Files'))return;e.preventDefault();const items=[...e.dataTransfer.items];if(e.dataTransfer.files.length!==1||items.some(i=>i.webkitGetAsEntry?.()?.isDirectory)){showToast('Choose a single profile file, not a folder.');return;}void loadProfile(e.dataTransfer.files[0]);});
    return refresh;
}
