import {circle,drawDial,createDock,motionClock,pathFill,ellipse,bandLevel} from './record-dial.js';
const TAU=Math.PI*2,motion=motionClock();
// Original vector landscape: a low sun above a winding river. The solar disc
// responds to onsets; the water responds to sustained spectral energy.
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){
 const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);
 drawDial(ctx,w,h,c=>{
  circle(c,.987,'#d5a56d');circle(c,.978,'#38251f');c.save();c.beginPath();c.arc(0,0,.959,0,TAU);c.clip();
  const sky=c.createLinearGradient(0,-1,0,.38);sky.addColorStop(0,'#38283f');sky.addColorStop(.5,'#a85b52');sky.addColorStop(1,'#f2b37b');c.fillStyle=sky;c.fillRect(-1,-1,2,2);
  const r=.29+.10*m.kick+.025*m.low,sy=-.35;
  const glow=c.createRadialGradient(.05,sy,r*.4,.05,sy,.68);glow.addColorStop(0,'rgba(255,224,153,.64)');glow.addColorStop(.6,`rgba(245,153,85,${.12+.22*m.kick})`);glow.addColorStop(1,'rgba(245,153,85,0)');ellipse(c,.05,sy,.68,.68,glow);
  const sun=c.createLinearGradient(0,sy-r,0,sy+r);sun.addColorStop(0,'#ffebbd');sun.addColorStop(.65,'#ffc785');sun.addColorStop(1,'#f5a267');ellipse(c,.05,sy,r,r,sun);
  // Distant ridge silhouettes, varied contour rather than a repeated sinusoid.
  c.beginPath();c.moveTo(-1,.05);c.bezierCurveTo(-.8,-.14,-.66,-.03,-.45,-.23);c.quadraticCurveTo(-.23,-.12,-.12,.02);c.quadraticCurveTo(.19,-.14,.36,.025);c.quadraticCurveTo(.67,-.25,1,-.09);c.lineTo(1,1);c.lineTo(-1,1);c.closePath();pathFill(c,'#695064');
  c.beginPath();c.moveTo(-1,.04);c.quadraticCurveTo(-.57,-.01,-.19,.17);c.quadraticCurveTo(-.02,.24,.25,.16);c.quadraticCurveTo(.75,-.03,1,.14);c.lineTo(1,1);c.lineTo(-1,1);c.closePath();pathFill(c,'#363c4c');
  c.beginPath();c.moveTo(.06,.12);c.bezierCurveTo(.38,.29,-.46,.43,-.15,.65);c.quadraticCurveTo(.05,.83,.75,1.05);c.lineTo(-.58,1.05);c.bezierCurveTo(-.92,.72,-.45,.5,-.35,.37);c.quadraticCurveTo(-.14,.17,.06,.12);c.closePath();
  const water=c.createLinearGradient(0,.12,0,1);water.addColorStop(0,'#e8b68a');water.addColorStop(.4,'#986b71');water.addColorStop(1,'#415d70');pathFill(c,water);c.save();c.clip();
  // Short reflection shapes follow perspective; no detached spectrum bars.
  for(let i=0;i<26;i++){const t=i/25,y=.15+.84*t,x=.06-.40*Math.sin(t*2.9)+.16*t*t,b=bandLevel(bands,i,26,playing&&m.energy>.001,m.mid);const width=(.018+.28*t)*(.5+.45*b+.16*m.high);ellipse(c,x+.016*Math.sin(t*9-m.phase*1.5),y,width,.002+.004*t+.004*m.mid,'rgba(255,224,170,.36)');}c.restore();
  c.beginPath();c.moveTo(-1,.38);c.bezierCurveTo(-.78,.29,-.63,.45,-.51,.58);c.lineTo(-.6,1);c.lineTo(-1,1);c.closePath();pathFill(c,'#222e3a');
  c.beginPath();c.moveTo(1,.36);c.bezierCurveTo(.69,.34,.51,.49,.42,.59);c.quadraticCurveTo(.67,.83,.93,1);c.lineTo(1,1);c.closePath();pathFill(c,'#242d36');
  // Foreground rock shelves make the river bank a physical landform.
  const ledges=[['#41505a',[[-.96,.52],[-.76,.46],[-.64,.57],[-.78,.61],[-1,.65]]],['#35424e',[[-.86,.72],[-.70,.61],[-.61,.65],[-.67,.83],[-.94,.88]]],['#46535a',[[.65,.53],[.84,.47],[1,.54],[.93,.65],[.71,.62]]],['#36434a',[[.76,.78],[.96,.71],[1,.80],[1,.93],[.87,.91]]]];
  for(const [fill,points] of ledges){c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();pathFill(c,fill);}
  // Deliberately grouped reeds, anchored to the foreground banks.
  for(const [x,y,h] of [[-.72,.65,.16],[-.79,.70,.19],[-.85,.73,.12],[.75,.64,.18],[.81,.68,.14],[.89,.76,.19]]){const sway=.018*Math.sin(m.phase+x*2)+.023*m.mid;c.beginPath();c.moveTo(x-.007,y);c.quadraticCurveTo(x-.03,y-h*.55,x+sway,y-h);c.quadraticCurveTo(x+.025,y-h*.42,x+.008,y);c.closePath();pathFill(c,'#a38c6e');}
  c.restore();
 });
}
export const drawDockScene=createDock(drawCore);
