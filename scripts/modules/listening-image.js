export function formatActivityDay(day){return new Intl.DateTimeFormat('en-US',{month:'long',day:'2-digit',year:'numeric'}).format(new Date(`${day}T12:00:00`));}
export function formatActivityTime(ms,count=0){if(!ms&&count)return 'Playtime not recorded';const sec=Math.floor(Math.max(0,ms)/1000);return `${Math.floor(sec/3600)}h ${Math.floor(sec/60)%60}m ${sec%60}s of playtime`;}
export function renderListeningImage(data,doc=document){
 const canvas=doc.createElement('canvas');canvas.width=1600;canvas.height=2200;const c=canvas.getContext('2d');if(!c)throw Error('Image rendering unavailable');
 const ink='#f4f4f5',muted='#a1a1aa',accent='#a5e4ce';c.fillStyle='#141619';c.fillRect(0,0,1600,2200);
 function text(str,x,y,size=36,color=ink,weight=500,max=1400){c.font=`${weight} ${size}px system-ui, sans-serif`;c.fillStyle=color;let a=Array.from(String(str));if(c.measureText(a.join('')).width>max){while(a.length&&c.measureText(a.join('')+'…').width>max)a.pop();a.push('…');}c.fillText(a.join(''),x,y);}
 function rule(y){c.fillStyle='#35383c';c.fillRect(100,y,1400,2);}
 text('CACHYMUSIC / ACTIVITY',100,120,28,accent,700);text('Listening activity',100,235,84,ink,700);text(data.period,100,305,42,muted);
 const stats=[[data.plays,'Plays'],[data.total,'Unique tracks'],[data.activeDays,'Active days']];stats.forEach(([v,l],i)=>{text(Number(v).toLocaleString(),100+i*490,455,68,ink,700,455);text(l,100+i*490,515,30,muted);});rule(570);
 let y=650;text('Top artists',100,y,48,ink,700);y+=70;
 function rank(name,sub,count,index){text(String(index+1).padStart(2,'0'),100,y,32,accent,600,70);text(name,195,y,38,ink,600,1040);text(`${count} ${count===1?'play':'plays'}`,1290,y,30,muted,500,210);if(sub)text(sub,195,y+36,28,muted,400,1040);y+=sub?106:66;}
 if(!data.topArtists.length){text('No plays recorded',100,y,32,muted);y+=66;}else data.topArtists.slice(0,5).forEach(([name,count],i)=>rank(name,null,count,i));
 y=1100;rule(y-65);text('Top tracks',100,y,48,ink,700);y+=78;
 if(!data.items.length)text('No plays recorded',100,y,32,muted);else data.items.slice(0,8).forEach((r,i)=>rank(r.title,r.artist||'Unknown artist',r.count,i));
 rule(2075);text('Top 5 artists · Top 8 tracks · Local listening history',100,2140,28,muted,400);return canvas;
}
export async function exportListeningImage(data){const canvas=renderListeningImage(data);const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));if(!blob)throw Error('Could not encode PNG');if(typeof window.AndroidBridge?.saveActivityPng==='function'){
 const base64=canvas.toDataURL('image/png').split(',')[1];if(!window.AndroidBridge.saveActivityPng(base64))throw Error('Another export is pending or the image is too large.');return;
 }const file=new File([blob],'CachyMusic-activity.png',{type:'image/png'});if(navigator.canShare?.({files:[file]})){try{await navigator.share({files:[file],title:'Listening activity'});return;}catch(e){if(e.name==='AbortError')return;}}const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=file.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);}
