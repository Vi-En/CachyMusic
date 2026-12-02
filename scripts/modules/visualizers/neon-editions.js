import {getCapriArtwork,drawCapriArtwork} from './capri-artwork.js';
import {circle,ring,ellipse,drawDial,createDock,motionClock,bandLevel,pathFill,radialBars} from './record-dial.js';
const TAU=Math.PI*2;
const palettes={district:['#08161d','#f3ed29','#45dce5','#ef4c91'],runner:['#160f25','#ffdb42','#f04e91','#45dce5'],signal:['#0d0914','#ff094a','#27f577','#308cff']};
function polygon(c,pts,fill,stroke){c.beginPath();c.moveTo(...pts[0]);for(const p of pts.slice(1))c.lineTo(...p);c.closePath();pathFill(c,fill,stroke,.007);}
function trace(c,pts,color,width=.012){c.beginPath();c.moveTo(...pts[0]);for(const p of pts.slice(1))c.lineTo(...p);c.strokeStyle=color;c.lineWidth=width;c.stroke();}
const towers=[[-.91,-.28,.21],[-.68,-.52,.21],[-.44,-.19,.15],[-.25,-.65,.20],[-.025,-.34,.15],[.15,-.44,.18],[.36,-.72,.22],[.61,-.31,.15],[.79,-.51,.20]];
function city(c,p,m,bands,playing,runner){const [bg,a,b,d]=p;circle(c,.92,bg);ellipse(c,.18,-.30,.42,.42,a);for(let k=0;k<6;k++){c.fillStyle=bg;c.fillRect(-.23,-.15+k*.035,.83,.007+k*.002);}
 for(let i=0;i<towers.length;i++){const [x,y,w]=towers[i],l=m.energy*bandLevel(bands,i,towers.length,playing,m.mid);polygon(c,[[x,.79],[x,y],[x+w*.72,y-.055],[x+w,y-.015],[x+w,.79]],i%2?'#152a35':'#1d263d');trace(c,[[x+w*.72,y-.055],[x+w*.72,.76]],i%2?b:d,.006);for(let j=0;j<5;j++)for(let k=0;k<2;k++){const yy=y+.11+j*.09;if(yy<.60){c.globalAlpha=.35+.6*l;c.fillStyle=(i+j)%3===0?d:b;c.fillRect(x+.026+k*w*.32,yy,w*.18,.032);c.globalAlpha=1;}}if(i%3===0)trace(c,[[x+w*.5,y],[x+w*.5,y-.18]],b,.009);}
 // Perspective elevated road: original architectural illustration, not a franchise asset.
 c.beginPath();c.moveTo(-1,.55);c.bezierCurveTo(-.45,.78,.15,.11,1,.09);c.lineTo(1,.26);c.bezierCurveTo(.18,.27,-.36,.93,-1,.72);c.closePath();pathFill(c,'#101420',b,.008);
 c.beginPath();c.moveTo(-1,.6);c.bezierCurveTo(-.45,.83,.15,.17,1,.15);c.strokeStyle=d;c.lineWidth=.014;c.stroke();
 if(runner){c.save();c.translate(.17+.25*Math.sin(m.phase*.9),.32);c.rotate(-.27);polygon(c,[[-.36,.02],[-.31,-.09],[.19,-.09],[.34,-.02],[.34,.05],[-.36,.05]],'#293745',b);for(let k=0;k<5;k++){c.fillStyle=b;c.fillRect(-.28+k*.10,-.065,.075,.05);}c.fillStyle=a;c.fillRect(.27,-.015,.05,.023);c.restore();}
 else {c.save();c.translate(-.12+.17*Math.sin(m.phase),-.16-.06*m.kick);polygon(c,[[-.17,0],[-.08,-.06],[.11,-.045],[.18,.015],[.06,.052],[-.12,.04]],'#15222d',b);trace(c,[[-.11,.035],[.07,.035]],a,.012);c.restore();}
}
// Bass transient envelope, independent per canvas. Snap the supplied mouth
// pose; never crossfade two mouth shapes. Scale only inside the platter clip.
const unit=v=>Math.max(0,Math.min(1,Number.isFinite(v)?v:0));
export function smileStep(state,playing,dt,beat,reduced=false){
 if(reduced||!playing)return {smile:0,hold:0,pulse:0,previous:0,cooldown:0};
 const step=Math.max(0,Math.min(.1,Number.isFinite(dt)?dt:0));
 const b=unit(beat);
 let {hold=0,pulse=0,previous=0,cooldown=0}=state||{};
 hold=Math.max(0,hold-step);cooldown=Math.max(0,cooldown-step);
 pulse*=Math.exp(-step/.105);
 // Respond to the rising edge, not the sustained level or its decay.
 // The supplied pulse is already a bass-onset estimate, not a BPM clock.
 if(b>=.25&&b-previous>=.035){
  const strength=unit((b-.20)/.80);
  pulse=Math.max(pulse,.18+.82*strength);
  if(b>=.48&&cooldown<=0){hold=.16+.16*strength;cooldown=.34;}
 }
 return {smile:hold>0?1:0,hold,pulse:pulse<.001?0:pulse,previous:b,cooldown};
}
// A quiet signal emblem while local portrait assets decode or if unavailable.
// Do not show an invented character face as a fallback.
function head(c,p,m){circle(c,.92,p[0]);ring(c,.54,p[1],.008);ring(c,.46,p[2],.008);radialBars(c,null,false,32,.58,.04,p[2],0,.009);}
export function makeNeonRenderer(kind){const p=palettes[kind],motion=motionClock(),faces=new WeakMap();function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);const reduced=globalThis.document?.documentElement?.dataset?.reducedMotion==='true'||(globalThis.document?.documentElement?.dataset?.reducedMotion!=='false'&&globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);let face=faces.get(ctx);if(kind==='signal'){face=smileStep(face,playing,dt,beat,reduced);faces.set(ctx,face);}drawDial(ctx,w,h,c=>{if(kind==='signal'){const scale=.94+.06*face.pulse;c.scale(scale,scale);}circle(c,.99,p[0],p[1],.008);ring(c,.961,p[2],.005);c.save();c.beginPath();c.arc(0,0,.88,0,TAU);c.clip();if(kind==='signal'){if(!drawCapriArtwork(c,getCapriArtwork(),face.smile))head(c,p,m,face.smile);}else city(c,p,m,bands,playing,kind==='runner');c.restore();radialBars(c,bands,playing&&!reduced,60,.90,.055,p[1],m.energy,.009);ring(c,.98,p[2],.013,m.phase*.25,m.phase*.25+.65);});}return {drawCore,drawDockScene:createDock(drawCore)};}
