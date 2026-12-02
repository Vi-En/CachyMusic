import {store} from './state.js';
import {resolveTrackThumbUrl} from './artwork-loader.js';
import {confirmAction} from './notification-center.js';
import {exportListeningImage,formatActivityDay,formatActivityTime} from './listening-image.js';
import {pushModalState,popModalState} from './utils.js';
import {localDay,periodStart,createRankAccumulator,activityLevel,activityDates,recordingKey} from './listening-history-model.js';
export function bindListeningHistoryUI(api){
 const {openHistory,transactionDone,clearPending,enabled,hasNativeListening,syncNativeHistory,clearListeningHistory}=api;
 let rankTx=null,dialogEpoch=0;
function cancelRanks(){if(rankTx){try{rankTx.abort();}catch{}rankTx=null;}}
async function readRanks(period,epoch){
    const db=await openHistory();if(epoch!==dialogEpoch)return {items:[],count:0};
    const now=new Date(),start=periodStart(period,now),end=localDay(now),all=period==='all';
    const tx=db.transaction(all?['totals','days','activity']:['days','activity'],'readonly');rankTx=tx;
    const totals=all?null:new Map(),rank=createRankAccumulator(),recent=new Map();
    const artists=new Map(),durations=new Map();let plays=0,activeDays=0,lastDay=null;
    for(const day of activityDates(period,now))recent.set(day,0);
    const ar=tx.objectStore('activity').openCursor();ar.onsuccess=()=>{const c=ar.result;if(!c)return;if(recent.has(c.value.day))durations.set(c.value.day,c.value.ms);c.continue();};
    function addRank(row){rank.add(row);plays+=row.count;const name=row.artist||'Unknown artist';artists.set(name,(artists.get(name)||0)+row.count);}
    const days=tx.objectStore('days').openCursor(all?undefined:IDBKeyRange.bound([start],[end,'\uffff']));
    days.onsuccess=()=>{const c=days.result;if(!c)return;const row=c.value;
        if(row.day!==lastDay){activeDays++;lastDay=row.day;}
        if(recent.has(row.day))recent.set(row.day,recent.get(row.day)+row.count);
        if(totals){const old=totals.get(row.key);totals.set(row.key,{...row,count:(old?.count||0)+row.count});}c.continue();};
    if(all){const cursor=tx.objectStore('totals').openCursor();cursor.onsuccess=()=>{const c=cursor.result;if(!c)return;addRank(c.value);c.continue();};}
    try{await transactionDone(tx);if(totals)for(const row of totals.values())addRank(row);
        const topArtists=[...artists].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,5);
        return {...rank.result(),plays,activeDays,recent:[...recent].map(([day,count])=>({day,count,ms:durations.get(day)||0})),topArtists};
    }finally{if(rankTx===tx)rankTx=null;}
}
    const dialog=document.getElementById('listeningHistoryDialog'),trigger=document.getElementById('listeningHistoryBtn');if(!dialog||!trigger)return {open(){},syncInline(){}};
    const period=document.getElementById('listeningPeriod'),rows=document.getElementById('listeningRows'),status=document.getElementById('listeningStatus'),checkbox=document.getElementById('listeningEnabled'),clear=document.getElementById('listeningClear');
    const inline=document.getElementById('activityInline'),content=document.getElementById('listeningContent');
    const visible=()=>dialog.open||Boolean(inline&&content?.parentElement===inline&&document.body.classList.contains('view-settings')&&document.getElementById('settingsLayoutGrid')?.dataset.activeCat==='activity');
    const exportButton=document.getElementById('listeningExport');let exportData=null;
    exportButton?.addEventListener('click',async()=>{if(!exportData)return;exportButton.disabled=true;try{await exportListeningImage(exportData);}catch(e){status.textContent=e.message||'Image export failed.';}finally{exportButton.disabled=!exportData;}});
    async function render(){
        exportData=null;if(exportButton)exportButton.disabled=true;
        const epoch=++dialogEpoch;cancelRanks();rows.replaceChildren();status.textContent='Loading listening history…';
        const summary=document.getElementById('listeningSummary'),activity=document.getElementById('listeningActivity'),artistSection=document.getElementById('listeningArtists');
        for(const el of [summary,activity,artistSection])if(el)el.hidden=true;
        try{const {items,count:total,plays,activeDays,recent,topArtists}=await readRanks(period.value,epoch);if(epoch!==dialogEpoch||!visible())return;
            if(summary){document.getElementById('listeningTotal').textContent=plays.toLocaleString();document.getElementById('listeningUnique').textContent=total.toLocaleString();document.getElementById('listeningDays').textContent=activeDays.toLocaleString();summary.hidden=false;}
            if(activity){const bars=document.getElementById('listeningActivityBars'),detail=document.getElementById('listeningDayDetail');bars.replaceChildren();bars.style.removeProperty('grid-template-columns');
                let week=null;const cells=[];
                for(const entry of recent){const {day,count,ms}=entry,weekday=(new Date(day+'T12:00:00').getDay()+6)%7;
                    if(!week||weekday===0){week=document.createElement('div');week.className='activityWeek';bars.append(week);}
                    if(day.endsWith('-01')||!cells.length)week.dataset.month=new Date(day+'T12:00:00').toLocaleDateString(undefined,{month:'short'});
                    const cell=document.createElement('button');cell.type='button';cell.className='activityCell';cell.dataset.level=activityLevel(ms);cell.dataset.legacy=String(!ms&&count>0);cell.style.gridRow=String(weekday+1);
                    const lines=[formatActivityDay(day),formatActivityTime(ms,count),`${count} ${count===1?'play':'plays'}`];cell.title=lines.join('\n');cell.setAttribute('aria-label',lines.join(', '));cell.tabIndex=-1;
                    const select=()=>{for(const c of cells)c.tabIndex=c===cell?0:-1;detail.textContent=cell.title;};cell.addEventListener('focus',select);cell.addEventListener('click',select);cell.addEventListener('keydown',e=>{const step={ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1}[e.key];if(step===undefined)return;e.preventDefault();cells[Math.max(0,Math.min(cells.length-1,cells.indexOf(cell)+step))]?.focus();});week.append(cell);cells.push(cell);
                }bars.style.setProperty('--activity-week-count',String(bars.children.length));if(cells.length){cells.at(-1).tabIndex=0;detail.textContent=cells.at(-1).title;}
                document.getElementById('listeningActivityCaption').textContent=recent.length?`${formatActivityDay(recent[0].day)} – ${formatActivityDay(recent.at(-1).day)}${period.value==='all'?' · Last 365 days':''} · Monday–Sunday columns`:'';activity.hidden=false;}
            if(artistSection){const list=document.getElementById('listeningArtistRows');list.replaceChildren();for(const [name,count] of topArtists){const item=document.createElement('li'),label=document.createElement('strong'),value=document.createElement('span');label.textContent=name;value.textContent=`${count} ${count===1?'play':'plays'}`;item.append(label,value);list.append(item);}artistSection.hidden=!topArtists.length;}
            status.textContent=(clearPending()?'History deletion was not confirmed. Tracking is paused; retry Clear history.':api.error())||(!items.length?'No plays in this period yet.':`Showing ${items.length} of ${total} tracks.`);
            const fragment=document.createDocumentFragment();
            const wanted=new Set(items.slice(0,50).map(item=>item.key));const artwork=new Map();
            for(const track of store.state.allTracks||[]){if(!wanted.size)break;const key=recordingKey(track,{allowUnresolved:false});if(wanted.has(key)){artwork.set(key,resolveTrackThumbUrl(track));wanted.delete(key);}}

            for(const [i,item] of items.slice(0,50).entries()){
                const row=document.createElement('li'),rank=document.createElement('span'),meta=document.createElement('span'),title=document.createElement('strong'),artist=document.createElement('small'),count=document.createElement('span');
                rank.className='listeningTrackRank';meta.className='listeningTrackMeta';count.className='listeningTrackCount';rank.textContent=String(i+1);title.textContent=item.title;artist.textContent=item.artist+(!item.key.startsWith('recording:')?' · Unverified recording':'');meta.append(title,artist);const bar=document.createElement('span'),fill=document.createElement('i');bar.className='listeningRankBar';bar.setAttribute('aria-hidden','true');fill.style.width=`${item.count/Math.max(1,items[0].count)*100}%`;bar.append(fill);meta.append(bar);count.textContent=`${item.count} ${item.count===1?'play':'plays'}`;const cover=document.createElement('img');cover.className='listeningTrackCover';cover.alt='';cover.loading=i<6?'eager':'lazy';cover.fetchPriority=i<3?'high':'auto';cover.decoding='async';cover.width=40;cover.height=40;
                const fallback='resources/images/default.svg';cover.addEventListener('error',()=>{cover.src=fallback;},{once:true});cover.src=artwork.get(item.key)||fallback;row.append(rank,cover,meta,count);
                fragment.append(row);
            }rows.append(fragment);
            exportData={items,plays,total,activeDays,recent,topArtists,period:period.options[period.selectedIndex].text};if(exportButton)exportButton.disabled=false;
        }catch{if(epoch===dialogEpoch)status.textContent=api.error()||'Listening history is unavailable in this browser.';}
    }
    api.setRefresh(()=>{if(visible())void render();});
    let returnFocus=null;const open=()=>{if(dialog.open)return;if(visible()){content?.querySelector('select')?.focus();return;}if(content&&content.parentElement!==dialog)dialog.append(content);returnFocus=document.activeElement;checkbox.checked=enabled();dialog.showModal();pushModalState(dialog.id);if(hasNativeListening())void Promise.resolve(syncNativeHistory(true)).then(()=>{if(dialog.open)render();});else render();};
    
    let wasInline=false;const syncInline=()=>{const active=!!inline&&document.body.classList.contains('view-settings')&&document.getElementById('settingsLayoutGrid')?.dataset.activeCat==='activity';if(active===wasInline)return;wasInline=active;if(active&&!dialog.open){inline.append(content);checkbox.checked=enabled();if(hasNativeListening())void Promise.resolve(syncNativeHistory(true)).then(()=>{if(visible())render();});else void render();}else if(!active&&!dialog.open){++dialogEpoch;cancelRanks();rows.replaceChildren();exportData=null;dialog.append(content);}};
    syncInline();
    dialog.addEventListener('close',()=>{++dialogEpoch;cancelRanks();rows.replaceChildren();exportData=null;popModalState(dialog.id);if(wasInline&&inline){inline.append(content);void render();}(returnFocus||trigger).focus();});
    period.addEventListener('change',render);
    document.getElementById('listeningRefresh')?.addEventListener('click',async()=>{await api.flush();if(hasNativeListening())await syncNativeHistory(true);if(visible())await render();});
    checkbox.addEventListener('change',()=>{if(clearPending()){checkbox.checked=false;status.textContent='Retry Clear history before enabling tracking.';return;}try{if(!api.setEnabled(checkbox.checked)){status.textContent='Native tracking preference could not be confirmed.';}else if(enabled())void syncNativeHistory(true);}catch{checkbox.checked=enabled();status.textContent='Tracking preference could not be saved.';}});
    clear.addEventListener('click',async()=>{if(!await confirmAction('Clear all listening history in this app profile? Your music and playlists will not be deleted.'))return;
        clear.disabled=true;cancelRanks();try{await clearListeningHistory();await render();}catch{status.textContent=api.error()||'Could not confirm history deletion.';}finally{clear.disabled=false;checkbox.checked=enabled();}
    });

return {open,syncInline};
}
