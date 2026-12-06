import {store} from '../state.js';

export const artwork = Object.freeze({});

let active=null;
export function getPrintArtwork(id){
 if(active?.id===id)return active.ready?active.image:null;
 if(active?.image&&!active.ready)active.image.removeAttribute('src');
 active=null;
 const asset=artwork[id];
 if(!asset || typeof Image==='undefined' || !/^resources\/images\/historical-art\/[a-z-]+-[a-f0-9]{16}\.webp$/.test(asset.path))return null;
 try{
  const url=new URL(asset.path,document.baseURI);
  if(url.origin!==location.origin)return null;
  const image=new Image();image.decoding='async';
  const entry={id,image,ready:false};active=entry;
  image.src=url.href;
  image.decode().then(()=>{
   if(active!==entry)return;
   if(image.naturalWidth!==asset.width||image.naturalHeight!==asset.height){entry.image=null;return;}
   entry.ready=true;store.emit('visualizer:resume');
  }).catch(()=>{if(active===entry)entry.image=null;});
 }catch{}
 return null;
}
