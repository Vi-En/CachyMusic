// One fixed logarithmic frequency axis for every spectrum presentation.
// Fractional FFT-cell overlaps avoid counting a whole bin in multiple bands.
export const MIN_HZ=20, MAX_HZ=24000;
export const frequencyPosition=f=>Math.log(f/MIN_HZ)/Math.log(MAX_HZ/MIN_HZ);
export const frequencyAt=x=>MIN_HZ*(MAX_HZ/MIN_HZ)**x;
// Bound the analysis window and avoid changing audio transport or DSP rates.
export const spectrumFftSize=rate=>rate<=48000?8192:16384;
export function makeLogBands(rate,bins,count){
    const step=rate/(2*bins),limit=rate/2;
    return Array.from({length:count},(_,i)=>{
        const lo=frequencyAt(i/count),hi=Math.min(limit,frequencyAt((i+1)/count));
        if(bins<2||hi<=lo)return null;
        const weights=[];
        // Sub-bin bands cannot resolve independent tones; interpolate the
        // neighbouring measured bins instead of repeating a whole-bin peak.
        if(hi-lo<step){
            const p=Math.max(1,Math.min(bins-1,Math.sqrt(lo*hi)/step));
            const k=Math.floor(p),t=p-k;
            weights.push([k,1-t]);if(t)weights.push([k+1,t]);
        }else{
            for(let k=Math.max(1,Math.floor(lo/step-.5));k<bins&&k*step-step/2<hi;k++){
                const overlap=Math.max(0,Math.min(hi,(k+.5)*step)-Math.max(lo,(k-.5)*step));
                if(overlap)weights.push([k,overlap]);
            }
        }
        const total=weights.reduce((s,w)=>s+w[1],0);
        if(!total)return null;
        return {lo,hi,weights:weights.map(([k,w])=>[k,w/total])};
    });
}
export function weightedBand(data,band,convert=v=>v){
    if(!band)return 0;
    let sum=0;for(const [k,w] of band.weights)sum+=w*convert(data[k]);
    return sum;
}
export function domainMean(values,bands,lo,hi){
    let sum=0,weight=0;
    for(let i=0;i<bands.length;i++){
        const b=bands[i];if(!b)continue;
        const w=Math.max(0,Math.log(Math.min(hi,b.hi)/Math.max(lo,b.lo)));
        sum+=w*values[i];weight+=w;
    }
    return weight?sum/weight:0;
}
// Area resampling for a renderer with fewer columns than analysis bands.
export function displayBand(values,i,count){
    const a=i*values.length/count,b=(i+1)*values.length/count;
    let sum=0;for(let k=Math.floor(a);k<Math.ceil(b)&&k<values.length;k++)sum+=(values[k]||0)*(Math.min(b,k+1)-Math.max(a,k));
    return b>a?sum/(b-a):0;
}
