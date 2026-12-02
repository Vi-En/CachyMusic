import {PcmReader,inspectPcm} from './pcm-reader.js';
import {FlacReader,inspectFlac} from './flac-reader.js';
import {PcmRangeSource} from './pcm-range.js';
export async function analyzeTrack(source, progress=()=>{}) {
    const file=source.kind==='local-range'?new PcmRangeSource(source.url,source.size,source.prefix,source.version):source;
    const magic=new Uint8Array(await file.slice(0,4).arrayBuffer());
    const sig=String.fromCharCode(...magic);
    const flac=sig==='fLaC'||sig.startsWith('ID3');
    const format=await (flac?inspectFlac:inspectPcm)(file);
    if(format.duration>7200||format.frames*format.channels>1.5e9)throw Error('Analysis exceeds the duration or sample budget.');
    const reader=new (flac?FlacReader:PcmReader)(file,format,format.sampleRate);
    let peak=0,sum=0,n=0,last=-1,blockSum=0,blockSamples=0;const levels=[];
    const chunk=Math.floor(format.sampleRate/2);
    for(let first=0;first<format.frames;first+=chunk){
        const count=Math.min(chunk,format.frames-first);
        const channels=await reader.readFrames(first,count);
        for(let i=0;i<count;i++){
            for(const ch of channels){const x=ch[i];if(!Number.isFinite(x))throw Error('Invalid decoded sample');peak=Math.max(peak,Math.abs(x));const square=x*x;sum+=square;blockSum+=square;n++;blockSamples++;}
            if(blockSamples===format.sampleRate*format.channels*3){const db=10*Math.log10(blockSum/blockSamples);if(db>=-70)levels.push(db);blockSum=0;blockSamples=0;}
        }
        const pct=Math.floor((first+count)*100/format.frames);if(pct!==last){last=pct;progress(pct);}
    }
    if(n!==format.frames*format.channels)throw Error('Incomplete track analysis');
    const peakDb=peak?20*Math.log10(peak):null,rmsDb=sum?10*Math.log10(sum/n):null;
    levels.sort((a,b)=>a-b);const quantile=q=>{const x=(levels.length-1)*q,i=Math.floor(x);return levels[i]+(levels[Math.ceil(x)]-levels[i])*(x-i);};
    const rmsSpreadDb=levels.length>=4?quantile(.95)-quantile(.10):null;
    return {peakDb,rmsDb,crestDb:peakDb===null?null:peakDb-rmsDb,rmsSpreadDb,frames:format.frames,rate:format.sampleRate};
}
if(typeof self!=='undefined'&&typeof document==='undefined')self.onmessage=async({data})=>{try{const result=await analyzeTrack(data.source,p=>self.postMessage({progress:p}));self.postMessage({result});}catch(e){self.postMessage({error:e.message});}};
