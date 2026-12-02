import {circle,ring,ellipse,drawDial,createDock,motionClock,pathFill,bandLevel} from './record-dial.js';
const T=Math.PI*2,motion=motionClock();
// Art nouveau botanical glass: three flowers on a single articulated stem.
function flower(c,x,y,size,angle,m,b){c.save();c.translate(x,y);c.rotate(angle);c.scale(size*(1+.12*m.kick+.06*b),size*(1+.12*m.kick+.06*b));
 // Three narrow sepals behind two broad lateral petals; bilateral symmetry
 // and a separate labellum are essential to the Phalaenopsis silhouette.
 const petals=[[-2.48,.34,.89], [2.48,.34,.89],[0,.40,1.06],[-1.14,.67,.93],[1.14,.67,.93]];
 for(let index=0;index<petals.length;index++){
  const [a,width,length]=petals[index];c.save();c.rotate(a+.065*m.mid*Math.sin(a+m.phase));
  const g=c.createLinearGradient(0,-length,0,.06);g.addColorStop(0,index<3?'#c0a7d0':'#f0d9e7');g.addColorStop(.43,'#b49bc9');g.addColorStop(1,'#644078');
  c.beginPath();c.moveTo(0,.08);c.bezierCurveTo(-width*.52,-.10,-width*1.08,-length*.72,-width*.56,-length*.88);c.quadraticCurveTo(0,-length*1.12,width*.56,-length*.88);c.bezierCurveTo(width*1.08,-length*.72,width*.52,-.10,0,.08);pathFill(c,g,'#bda2ca',.012);
  // Curved veins emanate from the throat and terminate within the petal.
  for(const d of [-.64,-.32,0,.32,.64]){c.beginPath();c.moveTo(0,.005);c.quadraticCurveTo(d*width*.8,-length*.40,d*width*.55,-length*.81);c.strokeStyle=d===0?'#f4dfea88':'#6f4b8660';c.lineWidth=d===0?.012:.007;c.stroke();}c.restore();
 }
 // The orchid labellum: dark throat, rose lip, gold reproductive column.
 c.beginPath();c.moveTo(-.22,.03);c.bezierCurveTo(-.60,.12,-.35,.58,0,.42);c.bezierCurveTo(.35,.58,.60,.12,.22,.03);c.quadraticCurveTo(0,.25,-.22,.03);pathFill(c,'#b74779','#f3c7de',.018);ellipse(c,0,.015,.095,.13,'#f8e0a4','#8f527b',.014);ellipse(c,0,.20,.055,.05,'#633154');c.restore();}
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity),live=playing&&m.energy>.001;drawDial(ctx,w,h,c=>{
 const bg=c.createRadialGradient(-.32,-.44,.03,0,0,1);bg.addColorStop(0,'#665479');bg.addColorStop(.63,'#2d2347');bg.addColorStop(1,'#181329');circle(c,.99,'#8f729e','#e4cfe2',.006);circle(c,.956,bg);ring(c,.915,'#b394bb',.004);
 c.save();c.beginPath();c.arc(0,0,.905,0,T);c.clip();
 // Decorative arch stays fixed; the floral subject alone moves with the audio.
 c.strokeStyle='#a68ca966';c.lineWidth=.008;for(const x of [-.67,.67]){c.beginPath();c.moveTo(x,.84);c.bezierCurveTo(x*1.2,.01,x*.65,-.72,0,-.83);c.stroke();}
 c.save();c.rotate(.055*Math.sin(m.phase)+.05*m.low);c.beginPath();c.moveTo(-.40,.96);c.bezierCurveTo(-.34,.43,-.31,-.22,.26,-.70);c.strokeStyle='#8c9a83';c.lineWidth=.021;c.stroke();
 // Pedicels connect each bloom to the main inflorescence.
 c.strokeStyle='#a2a78b';c.lineWidth=.013;for(const [x,y,ex,ey] of [[-.28,.28,.29,.37],[-.20,-.03,-.38,-.12],[-.05,-.29,.24,-.48]]){c.beginPath();c.moveTo(x,y);c.quadraticCurveTo((x+ex)/2,y-.1,ex,ey);c.stroke();}
 for(const [x,y,d] of [[-.35,.55,-1],[-.27,.34,1],[-.18,.08,-1]]){c.beginPath();c.moveTo(x,y);c.bezierCurveTo(x+d*.14,y-.32,x+d*.41,y-.29,x+d*.36,y-.02);c.quadraticCurveTo(x+d*.13,y+.06,x,y);pathFill(c,'#6e638f','#bba5cd',.005);}
 flower(c,.24,-.48,.35,-.14,m,bandLevel(bands,2,3,live,m.high));flower(c,-.38,-.12,.39,.27,m,bandLevel(bands,1,3,live,m.mid));flower(c,.29,.37,.31,-.25,m,bandLevel(bands,0,3,live,m.low));c.restore();
 c.restore();ring(c,.972,'#e0cee4',.004);
 });}
export const drawDockScene=createDock(drawCore);
