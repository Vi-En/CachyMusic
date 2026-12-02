import {store} from '../state.js';
// Bundled local reference assets. See provenance for redistribution restrictions.
export const capriArtwork = Object.freeze({"neutral":"resources/images/capri/neutral-7e69bfdabc367bbe.webp","smile":"resources/images/capri/smile-7bc970b8e54ad957.webp","size":860}); // CAPRI_ARTWORK_MANIFEST
let entry;
export function getCapriArtwork(){
 if(entry)return entry.ready?entry:null;
 if(!capriArtwork||typeof Image==='undefined')return null;
 entry={ready:false};
 const load=async(path)=>{
  if(!/^resources\/images\/capri\/(neutral|smile)-[a-f0-9]{16}\.webp$/.test(path))throw Error('Invalid artwork path');
  const url=new URL(path,document.baseURI);if(url.origin!==location.origin)throw Error('Invalid artwork origin');
  const image=new Image();image.decoding='async';image.src=url.href;await image.decode();
  if(image.naturalWidth!==capriArtwork.size||image.naturalHeight!==capriArtwork.size)throw Error('Invalid artwork dimensions');return image;
 };
 Promise.all([load(capriArtwork.neutral),load(capriArtwork.smile)]).then(([neutral,smile])=>{
  entry={ready:true,neutral,smile};store.emit('visualizer:resume');
 }).catch(()=>{entry={ready:false};});
 return null;
}
// Both frames use exactly the same coordinate system. Smile is a transparent
// expression-only patch: the hair, silhouette and rest of the portrait never move.
export function drawCapriArtwork(c,art,amount){
 if(!art?.ready)return false;
 c.save();try{c.drawImage(art.neutral,-.88,-.88,1.76,1.76);const s=Math.max(0,Math.min(1,Number.isFinite(amount)?amount:0));if(s>=.5){c.drawImage(art.smile,-.88,-.88,1.76,1.76);}}finally{c.restore();}return true;
}
