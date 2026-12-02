import {store} from './state.js';
import {createListeningCounter,localDay,recordingKey,visitId} from './listening-history-model.js';

// One database per browser profile/origin. Generation is checked in the same
// transaction as an idempotent visit write, so an old tab cannot undo a clear.
const preference='cachymusic_listening_history_enabled', generationKey='cachymusic_listening_generation', clearKey='cachymusic_listening_clear_pending';
let dbPromise, storageError='',initialized=false,refreshOpenHistory=null;
function readEnabled(){try{return localStorage.getItem(preference)!=='false';}catch{return false;}}
function generation(){try{const value=localStorage.getItem(generationKey)||'0';return /^(0|[1-9]\d{0,14})$/.test(value)?value:null;}catch{return null;}}
function clearPending(){try{return Boolean(localStorage.getItem(clearKey));}catch{return true;}}
function publishGeneration(value){const old=generation();if(old===null||Number(value)>Number(old))localStorage.setItem(generationKey,value);}
let trackingEnabled=readEnabled(), currentVisit=null, nativeSync=null, nativePollAt=0;
const bridge=()=>typeof window!=='undefined'?window.AndroidBridge:null;
export function hasNativeListening(){return typeof bridge()?.nativeListeningPending==='function'&&typeof bridge()?.nativeListeningConfigure==='function'&&typeof bridge()?.nativeListeningAcknowledge==='function';}
function configureNativeHistory(erase=false){
    if(!hasNativeListening())return true;
    const gen=generation();if(gen===null){try{bridge().nativeListeningConfigure(false,'0',false);}catch{}return false;}
    try{return bridge().nativeListeningConfigure(enabled()&&!erase,gen,erase)===true;}catch{return false;}
}
// A blocked or malformed receipt must not prevent unrelated valid receipts from
// being imported. Retain failed receipts, and bound the work of each invocation.
export function syncNativeHistory(force=false){
    if(!hasNativeListening()||!enabled()||nativeSync||(!force&&Date.now()<nativePollAt))return nativeSync;
    nativePollAt=Date.now()+5000;
    const owner=bridge();
    nativeSync=(async()=>{
        await openHistory();
        let failed=false;
        for(let round=0;round<4;round++){
            if(!enabled()||bridge()!==owner)break;
            const raw=owner.nativeListeningPending();
            if(typeof raw!=='string'||raw.length>1000000)throw Error('Invalid native listening batch size.');
            const batch=JSON.parse(raw);
            if(!Array.isArray(batch)||batch.length>32)throw Error('Invalid native listening batch.');
            if(!batch.length)break;
            let acknowledged=0;
            for(const event of batch){
                if(!enabled()||bridge()!==owner)break;
                if(event?.kind==='duration'){if(typeof event.id!=='string'||!/^native-[a-zA-Z0-9-]{1,64}$/.test(event.id)){failed=true;continue;}try{if(await persistDuration(event)){if(owner.nativeListeningAcknowledge(event.id,event.generation))acknowledged++;else failed=true;}else failed=true;}catch{failed=true;}continue;}
                if(!event||typeof event.id!=='string'||!/^native-[a-zA-Z0-9-]{1,64}$/.test(event.id)||typeof event.key!=='string'||!(event.key.startsWith('native-source:')||event.key.startsWith('recording:'))||event.key.length>20000||typeof event.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(event.day)||typeof event.title!=='string'||typeof event.artist!=='string'){failed=true;continue;}
                if(event.generation!==generation()){failed=true;continue;}
                try{
                    if(await persistListeningVisit({...event,title:event.title.slice(0,512),artist:event.artist.slice(0,512)})){
                        if(owner.nativeListeningAcknowledge(event.id,event.generation))acknowledged++;else failed=true;
                    }else failed=true;
                }catch{failed=true;}
            }
            // Stop after any failure to avoid immediately retrying the same disk
            // write or receipt. A full successful batch may have more pending.
            if(failed||acknowledged!==batch.length||batch.length<32)break;
            await new Promise(resolve=>setTimeout(resolve,0));
        }
        const warning=owner.nativeListeningWarning?.();
        if(failed)storageError='Some native listening receipts could not be synchronized; they were retained for retry.';
        else if(warning)storageError=String(warning).slice(0,512);
        else if(storageError.startsWith('Some native listening receipts')||storageError==='Native listening history could not be synchronized.')storageError='';
    })().catch(()=>{storageError='Native listening history could not be synchronized.';}).finally(()=>{nativeSync=null;});
    return nativeSync;
}
const enabled=()=>trackingEnabled&&readEnabled()&&!clearPending();
export function openHistory(){
    if(dbPromise)return dbPromise;
    const opening=new Promise((resolve,reject)=>{
        const req=indexedDB.open('cachymusic-listening-history',3);
        let abandoned=false;
        const timeout=setTimeout(()=>{abandoned=true;reject(new Error('History database open timed out.'));},10000);
        req.onupgradeneeded=event=>{
            const db=req.result,tx=req.transaction;if(abandoned){tx.abort();return;}
            if(!db.objectStoreNames.contains('activity'))db.createObjectStore('activity',{keyPath:'day'});
            if(event.oldVersion>=2)return;
            if(!db.objectStoreNames.contains('days'))db.createObjectStore('days',{keyPath:['day','key']});
            db.createObjectStore('visits',{keyPath:'id'});
            const totals=db.createObjectStore('totals',{keyPath:'key'});
            db.createObjectStore('meta',{keyPath:'key'}).put({key:'generation',value:generation()||'0'});
            // v1 keys are not permanent recording identities. Preserve their counts
            // under the old key, never merge them with new recording identities.
            const cursor=tx.objectStore('days').openCursor();
            cursor.onsuccess=()=>{const c=cursor.result;if(!c)return;const row=c.value;
                const r=totals.get(row.key);r.onsuccess=()=>{totals.put({...row,count:(r.result?.count||0)+row.count,legacy:true});c.continue();};};
        };
        req.onblocked=()=>{storageError='Listening history is waiting for another app window to close.';};
        req.onerror=()=>{clearTimeout(timeout);reject(req.error);};
        req.onsuccess=()=>{const db=req.result;if(abandoned){db.close();return;}
            db.onversionchange=()=>{db.close();if(dbPromise===opening)dbPromise=null;};
            db.onclose=()=>{if(dbPromise===opening)dbPromise=null;};
            try{const r=db.transaction('meta','readonly').objectStore('meta').get('generation');r.onsuccess=()=>{clearTimeout(timeout);if(abandoned){db.close();return;}try{publishGeneration(r.result?.value||'0');}catch{}resolve(db);};r.onerror=()=>{clearTimeout(timeout);db.close();reject(r.error);};}catch(error){clearTimeout(timeout);db.close();reject(error);}};
    });
    dbPromise=opening;opening.catch(()=>{if(dbPromise===opening)dbPromise=null;});return opening;
}
function transactionDone(tx){return new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error('History transaction aborted.'));});}
// A receipt identifies exactly one immutable recording/day/generation. Do not
// acknowledge a conflicting reuse of an ID merely because the ID exists.
function validVisit(event){
    if(!event||typeof event.id!=='string'||event.id.length<1||event.id.length>128||typeof event.key!=='string'||!event.key||event.key.length>20000||typeof event.generation!=='string'||!/^(0|[1-9]\d{0,14})$/.test(event.generation)||typeof event.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(event.day)||typeof event.title!=='string'||typeof event.artist!=='string')return false;
    const date=new Date(event.day+'T00:00:00Z');
    return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===event.day;
}
export async function persistListeningVisit(event){
    if(!validVisit(event))return false;
    const db=await openHistory();
    if(!enabled()||event.generation!==generation())return false;
    const tx=db.transaction(['meta','visits','days','totals'],'readwrite',{durability:'strict'}),done=transactionDone(tx);
    let accepted=false;
    const meta=tx.objectStore('meta').get('generation');
    meta.onsuccess=()=>{
        if((meta.result?.value||'0')!==event.generation||!enabled()||event.generation!==generation())return;
        const visits=tx.objectStore('visits'),lookup=visits.get(event.id);
        lookup.onsuccess=()=>{
            if(lookup.result){
                const receipt=lookup.result;
                // Older receipts only stored their ID. Preserve idempotency for
                // those records; new receipts can detect conflicting payloads.
                accepted=receipt.kind!=='duration'&&(receipt.key===undefined||(receipt.key===event.key&&receipt.day===event.day&&receipt.generation===event.generation));
                return;
            }
            // Preferences may change while the asynchronous lookup is pending.
            if(!enabled()||event.generation!==generation())return;
            visits.add({id:event.id,key:event.key,day:event.day,generation:event.generation});
            for(const [name,key] of [['days',[event.day,event.key]],['totals',event.key]]){
                const rows=tx.objectStore(name),r=rows.get(key);
                r.onsuccess=()=>rows.put({day:event.day,key:event.key,title:event.title.slice(0,512),artist:event.artist.slice(0,512),count:(r.result?.count||0)+1});
            }
            accepted=true;
        };
    };
    await done;return accepted;
}
// Duration receipts are separate from qualified visits. The generation barrier
// and idempotent receipt transaction prevent resurrection or double counting.
export async function persistDuration(event){
    if(!event||event.kind!=='duration'||typeof event.id!=='string'||!event.id||event.id.length>128||!/^\d{4}-\d{2}-\d{2}$/.test(event.day)||!Number.isInteger(event.ms)||event.ms<=0||event.ms>120000||typeof event.generation!=='string'||!/^\d{1,15}$/.test(event.generation))return false;
    const date=new Date(event.day+'T00:00:00Z');if(!Number.isFinite(+date)||date.toISOString().slice(0,10)!==event.day)return false;
    const db=await openHistory();if(!enabled()||event.generation!==generation())return false;
    const tx=db.transaction(['meta','visits','activity'],'readwrite',{durability:'strict'}),done=transactionDone(tx);let accepted=false;
    const meta=tx.objectStore('meta').get('generation');meta.onsuccess=()=>{
        if((meta.result?.value||'0')!==event.generation||!enabled()||generation()!==event.generation)return;
        const receipts=tx.objectStore('visits'),r=receipts.get(event.id);r.onsuccess=()=>{
            if(r.result){accepted=r.result.kind==='duration'&&r.result.day===event.day&&r.result.ms===event.ms&&r.result.generation===event.generation;return;}
            if(!enabled()||generation()!==event.generation)return;
            const activity=tx.objectStore('activity'),row=activity.get(event.day);row.onsuccess=()=>{
                if(!enabled()||generation()!==event.generation)return;
                activity.put({day:event.day,ms:Math.min(90000000,(row.result?.ms||0)+event.ms)});receipts.add({id:event.id,kind:event.kind,generation:event.generation,day:event.day,ms:event.ms});accepted=true;
            };
        };
    };await done;return accepted;
}
let durationBatch=null;
function flushDuration(){const e=durationBatch;durationBatch=null;if(!e||e.ms<1||!enabled()||e.generation!==generation())return;return persistDuration({...e,ms:Math.round(e.ms)}).then(ok=>{if(!ok&&enabled()&&e.generation===generation())storageError='Some measured listening time could not be saved.';}).catch(()=>{storageError='Some measured listening time could not be saved.';});}
function measureDuration(seconds){
    const gen=generation(),day=localDay(new Date());if(!enabled()||gen===null)return;
    if(durationBatch&&(durationBatch.day!==day||durationBatch.generation!==gen))flushDuration();
    if(!durationBatch)durationBatch={kind:'duration',id:'duration-'+visitId(),day,generation:gen,ms:0};
    durationBatch.ms+=seconds*1000;if(durationBatch.ms>=30000)flushDuration();
}
async function record(track){
    if(!currentVisit||!enabled()||currentVisit.generation===null)return;
    const {track:ignored,...visit}=currentVisit;
    const event={...visit,day:localDay(new Date()),title:String(track.title||track.filename||'Unknown track').slice(0,512),artist:String(track.artist||'Unknown artist').slice(0,512)};
    // Retry the same id, never increment twice after an ambiguous commit.
    for(let attempt=0;attempt<3;attempt++){
        if(!enabled()||generation()!==event.generation)return;
        try{if(await persistListeningVisit(event))storageError='';else storageError='A listening visit was not saved (history changed).';return;}
        catch{if(attempt<2)await new Promise(r=>setTimeout(r,250*(attempt+1)));}
    }
    storageError='A qualified listening visit could not be saved in this app profile.';
}
const counter=createListeningCounter(track=>{void record(track);},measureDuration);
export function observeListening(track,position,duration,playing,rate){
    const key=recordingKey(track);if(!key){counter.breakSample();return;}
    if(!currentVisit||currentVisit.key!==key&&currentVisit.track!==track||(!currentVisit.nativeOwned&&currentVisit.generation!==generation())){currentVisit={key,id:visitId(),generation:generation(),track};counter.reset();}
    if(currentVisit.nativeOwned||!enabled()||currentVisit.generation!==generation()){counter.breakSample();return;}
    counter.sample(track,currentVisit.id,position,duration,playing,rate,performance.now());
}
export function interruptListening(){flushDuration();counter.breakSample();}
// Native journal owns its visit. Do not double count on a mid-track WebView handoff.
export function markNativeListening(track){
    if(!currentVisit||currentVisit.track!==track){currentVisit={key:recordingKey(track),id:visitId(),generation:generation(),track,nativeOwned:true};counter.reset();}
    else currentVisit.nativeOwned=true;
    flushDuration();counter.breakSample();
}
export function finishListeningVisit(){flushDuration();currentVisit=null;counter.reset();}
store.subscribe('track:change',e=>{if(e?.detail?.preserveListening)counter.breakSample();else finishListeningVisit();});
if(typeof window!=='undefined')window.addEventListener('pagehide',flushDuration);
if(typeof window!=='undefined')window.addEventListener('storage',e=>{
    if(e.key===preference||e.key===null){trackingEnabled=readEnabled();durationBatch=null;counter.breakSample();configureNativeHistory();const checkbox=document.getElementById('listeningEnabled');if(checkbox)checkbox.checked=enabled();}
    if(e.key===generationKey||e.key===clearKey||e.key===null){durationBatch=null;counter.breakSample();configureNativeHistory();const checkbox=document.getElementById('listeningEnabled');if(checkbox)checkbox.checked=enabled();refreshOpenHistory?.();}
});
let clearOperation=null;
export function clearListeningHistory(){
    if(clearOperation)return clearOperation;
    clearOperation=(async()=>{
        const db=await openHistory(), token=visitId();
        // Survives reload between the native erase and browser transaction.
        // Incomplete deletion must keep tracking disabled until explicitly retried.
        localStorage.setItem(clearKey,token);
        durationBatch=null;counter.breakSample();
        if(!configureNativeHistory(true)){
            configureNativeHistory();
            throw Error('Native history could not be cleared.');
        }
        const tx=db.transaction(['days','totals','visits','meta','activity'],'readwrite',{durability:'strict'}),done=transactionDone(tx);
        let next;const meta=tx.objectStore('meta'),r=meta.get('generation');
        r.onsuccess=()=>{
            const previous=String(r.result?.value||'0');
            if(!/^(0|[1-9]\d{0,14})$/.test(previous)||Number(previous)>=999999999999999){tx.abort();return;}
            const cached=generation();
            if(cached===null||Number(cached)>=999999999999999){tx.abort();return;}
            next=String(Math.max(Number(previous),Number(cached))+1);
            for(const name of ['days','totals','visits','activity'])tx.objectStore(name).clear();meta.put({key:'generation',value:next});
        };
        await done;publishGeneration(next);
        if(localStorage.getItem(clearKey)===token)localStorage.removeItem(clearKey);
        if(!configureNativeHistory()){
            // Keep the barrier if the bridge cannot confirm the new generation.
            if(!clearPending())localStorage.setItem(clearKey,token);
            configureNativeHistory();
            throw Error('Native history generation could not be synchronized.');
        }
        counter.breakSample();storageError='';
    })().catch(error=>{storageError=clearPending()?'History deletion was not confirmed. Tracking is paused; retry Clear history.':'History deletion was not confirmed; retry Clear history.';throw error;}).finally(()=>{clearOperation=null;});
    return clearOperation;
}
export function initListeningHistory({playTrack}={}){
    if(initialized)return;initialized=true;
    if(hasNativeListening()){
        // Disable until the database generation has been confirmed.
        try{bridge().nativeListeningConfigure(false,generation()||'0',false);}catch{}
        void openHistory().then(()=>{if(!configureNativeHistory())throw Error('Native privacy configuration failed.');return syncNativeHistory(true);}).catch(()=>{storageError='Native listening history initialization failed.';});
        document.addEventListener('visibilitychange',()=>{if(!document.hidden)void syncNativeHistory(true);});
    }
    let viewPromise;
    const load=()=>viewPromise||(viewPromise=import('./listening-history-ui.js').then(m=>m.bindListeningHistoryUI({openHistory,transactionDone,clearPending,enabled,hasNativeListening,syncNativeHistory,clearListeningHistory,error:()=>storageError,flush:flushDuration,setRefresh:fn=>{refreshOpenHistory=fn;},setEnabled:value=>{localStorage.setItem(preference,String(value));trackingEnabled=value;durationBatch=null;counter.breakSample();return configureNativeHistory();}},{playTrack})).catch(error=>{viewPromise=null;console.error('Listening dashboard unavailable',error);throw error;}));
    const fail=()=>{const status=document.getElementById('activityLoadStatus');if(status)status.textContent='Listening dashboard could not be loaded. Select another category and retry.';};
    for(const id of ['listeningHistoryBtn','settingsListeningBtn'])document.getElementById(id)?.addEventListener('click',()=>void load().then(v=>v.open()).catch(fail));
    const grid=document.getElementById('settingsLayoutGrid');let active=false;
    const sync=()=>{const next=!!grid&&document.body.classList.contains('view-settings')&&grid.dataset.activeCat==='activity';if(next===active)return;active=next;if(next||viewPromise)void load().then(v=>v.syncInline()).catch(fail);};
    if(grid){const watcher=new MutationObserver(sync);watcher.observe(document.body,{attributes:true,attributeFilter:['class']});watcher.observe(grid,{attributes:true,attributeFilter:['data-active-cat']});sync();}
}
