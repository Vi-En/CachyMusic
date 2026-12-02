// Immutable-by-replacement settings; shared by both audio routes.
export const limits={preamp:[-24,12,0],ampGain:[-20,20,3.6],bassGain:[-20,20,3.8],vocalGain:[-20,20,2.8],trebleGain:[-20,20,3],width:[0,200,135],threshold:[-60,0,-18],ratio:[1,20,3],attack:[1,200,15],release:[20,1000,150],makeup:[-12,12,0]};
export function normalizeDynamics(raw={}){const d={enabled:raw?.enabled===true};for(const [k,[lo,hi,def]] of Object.entries(limits)){const n=raw?.[k];d[k]=typeof n==='number'&&Number.isFinite(n)?Math.max(lo,Math.min(hi,n)):def;}return d;}
export function readDynamics(storage){try{return normalizeDynamics(JSON.parse(storage.getItem('cachymusic_dynamics')||'{}'));}catch{return normalizeDynamics();}}
