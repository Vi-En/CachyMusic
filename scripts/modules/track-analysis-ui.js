import {store} from './state.js';
import {resolveLocalFile} from './local-source.js';
import {PcmRangeSource} from './pcm-range.js';
let worker=null,generation=0,timeout=null,attached=false;
export function bindTrackAnalysis(){
 if(attached)return;attached=true;
 const button=document.getElementById('analyzeTrackDynamics'),value=document.getElementById('statDynamicRange');if(!button||!value)return;
 const s=store.state;let analyzed=null,resultText='';
 const stop=()=>{generation++;clearTimeout(timeout);worker?.terminate();worker=null;};
 const reset=()=>{stop();analyzed=null;resultText='';value.textContent='—';value.removeAttribute('title');button.textContent='Analyze';button.disabled=!s.currentInspectedTrack;};
 store.subscribe('track:change',()=>{reset();});
 const playbackChanged=()=>{if(s.isPlaying&&worker){stop();value.textContent='Analysis canceled for playback';button.textContent='Analyze';button.disabled=false;}};
 store.subscribe('playback:state',playbackChanged);store.subscribe('audio:spectrum-refresh',playbackChanged);
 window.addEventListener('pagehide',()=>{if(worker){stop();value.textContent='Analysis canceled';button.textContent='Analyze';button.disabled=false;}});reset();
 button.addEventListener('click',async()=>{
  if(worker){stop();value.textContent='Canceled';button.textContent='Analyze';return;}
  const track=s.currentInspectedTrack;if(!track)return;
  if(s.isPlaying||s.isPlayPending){value.textContent='Pause playback to analyze';return;}
  if(analyzed===track){value.textContent=resultText;return;}
  const id=++generation;value.textContent='Opening…';button.disabled=true;
  try{
   let source=await resolveLocalFile(track);
   if(!source){const url=/^\d+$/.test(String(track.tid||''))&&/php\/api\/stream\.php\?/.test(track.src||'')?`php/api/stream.php?tid=${track.tid}`:track.src;source=(await PcmRangeSource.open(url)).descriptor();}
   if(id!==generation||s.currentInspectedTrack!==track)return;
   if(s.isPlaying||s.isPlayPending){value.textContent='Pause playback to analyze';return;}
   worker=new Worker(new URL('./track-analysis-worker.js',import.meta.url),{type:'module'});button.disabled=false;button.textContent='Cancel';
   const finish=(text,success=false)=>{if(id!==generation)return;stop();value.textContent=text;button.textContent='Analyze';button.disabled=false;if(success){analyzed=track;resultText=text;button.textContent='Analyzed';}};
   worker.onmessage=({data})=>{if(id!==generation||s.currentInspectedTrack!==track)return;if(data.error)finish('Unavailable: '+data.error);else if(data.result){const r=data.result;finish(r.crestDb===null?'Silent track':`${r.crestDb.toFixed(1)} dB crest${r.rmsSpreadDb===null?'':` · ${r.rmsSpreadDb.toFixed(1)} dB RMS spread`}`,true);value.title=r.peakDb===null?'Silent track':`Sample peak ${r.peakDb.toFixed(2)} dBFS · RMS ${r.rmsDb.toFixed(2)} dBFS`; }else value.textContent=`Analyzing ${data.progress}%`;};
   worker.onerror=()=>finish('Analysis unavailable');timeout=setTimeout(()=>finish('Analysis timed out'),180000);worker.postMessage({source});
  }catch(e){if(id===generation)value.textContent='Analysis unavailable for this file';}finally{if(id===generation&&!worker){button.disabled=false;button.textContent='Analyze';}}
 });
}
