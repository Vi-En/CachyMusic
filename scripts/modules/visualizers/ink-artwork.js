import {store} from '../state.js';
// Build-time manifest. No third-party network calls from the player.
export const artwork = Object.freeze({}); // populated by tools/provision-print-art.py
// One active image, never decoded merely by prewarming the theme gallery.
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
 }catch{/* The authored fallback remains visible. */}
 return null;
}
