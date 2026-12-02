import {circle,drawDial,createDock,motionClock,pathFill,ellipse,bandLevel} from './record-dial.js';
const TAU=Math.PI*2,motion=motionClock();
// Alpine night: sloping snow ridges, a wind-bent pine and drifting snowfall.
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);drawDial(ctx,w,h,c=>{
 circle(c,.987,'#142c42','#accbd3',.008);c.save();c.beginPath();c.arc(0,0,.956,0,TAU);c.clip();const sky=c.createLinearGradient(0,-1,0,1);sky.addColorStop(0,'#17243d');sky.addColorStop(.7,'#7599a8');sky.addColorStop(1,'#c8d8da');c.fillStyle=sky;c.fillRect(-1,-1,2,2);
 ellipse(c,.42,-.47,.16,.16,'#ebeee3');
 for(let j=0;j<3;j++){const y=-.5+j*.11;c.beginPath();c.moveTo(-1,y+.08);c.bezierCurveTo(-.55,y-.29-.15*m.mid,.1,y+.22,.98,y-.31);c.bezierCurveTo(.1,y+.36,-.55,y-.1,-1,y+.21);c.closePath();pathFill(c,`rgba(${j===1?'142,165,224':'129,213,192'},${.07+.13*m.high})`);}
 // Snow lies on connected ridges. Shadow planes follow the same crest;
 // the distant silhouettes are quieter and paler than the foreground.
 const distant=[[-1,.08],[-.77,-.13],[-.62,-.07],[-.38,-.36],[-.22,-.14],[.02,-.23],[.21,-.10],[.49,-.38],[.64,-.13],[.82,-.19],[1,.03]];
 c.beginPath();distant.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.lineTo(1,.66);c.lineTo(-1,.66);c.closePath();pathFill(c,'#829eae');
 const crest=[[-1,.37],[-.86,.12],[-.75,-.04],[-.66,-.08],[-.54,-.44],[-.48,-.37],[-.39,-.22],[-.32,-.18],[-.24,-.25],[-.10,-.60],[-.03,-.49],[.06,-.35],[.16,-.30],[.27,-.09],[.39,-.18],[.54,-.07],[.73,.17],[1,.25]];
 c.beginPath();crest.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.lineTo(1,.83);c.lineTo(-1,.83);c.closePath();pathFill(c,'#d3e0df');
 // Hand-drawn gullies and lee-side planes, attached to the principal peaks.
 const faces=[['#7895a4',[[-.54,-.44],[-.48,-.37],[-.39,-.22],[-.32,-.18],[-.24,-.25],[-.34,.12],[-.26,.26],[-.48,.12],[-.47,-.09]]],['#668797',[[-.10,-.60],[-.03,-.49],[.06,-.35],[.16,-.30],[.27,-.09],[.18,.18],[.31,.35],[.11,.28],[-.01,.05],[-.04,-.18]]],['#92acb6',[[.39,-.18],[.54,-.07],[.73,.17],[.57,.18],[.46,.07]]],['#afc7cc',[[-.74,.04],[-.64,-.12],[-.61,.06],[-.68,.21],[-.83,.26]]],['#b2c9cd',[[-.21,-.20],[-.12,-.41],[-.11,-.17],[-.19,.04],[-.28,.12]]]];
 for(const [fill,pts] of faces){c.beginPath();pts.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();pathFill(c,fill);}
 c.beginPath();c.moveTo(-1,.29);c.bezierCurveTo(-.56,.14,-.22,.30,.13,.43);c.quadraticCurveTo(.60,.53,1,.27);c.lineTo(1,1);c.lineTo(-1,1);c.closePath();pathFill(c,'#e9efea');
 c.beginPath();c.moveTo(-1,.73);c.bezierCurveTo(-.60,.50,-.30,.49,-.02,.65);c.quadraticCurveTo(.46,.85,1,.62);c.lineTo(1,1);c.lineTo(-1,1);c.closePath();pathFill(c,'#a9c3cc');
 // Small trees describe distance and direct the eye towards the mountain pass.
 for(const [x,y,h] of [[.46,.46,.18],[.52,.48,.23],[.60,.48,.16],[.70,.44,.20],[.77,.43,.13]]){c.fillStyle='#6d8a95';c.fillRect(x-.006,y-h*.17,.012,h*.17);for(let i=0;i<3;i++){const yy=y-h+i*h*.23,span=h*(.15+i*.055);c.beginPath();c.moveTo(x,yy);c.lineTo(x-span,yy+h*.42);c.lineTo(x+span,yy+h*.42);c.closePath();c.fill();}}
 c.save();c.translate(-.48,.67);c.transform(1,0,.045*Math.sin(m.phase*1.5)+.09*m.low,1,0,0);c.fillStyle='#253b46';c.fillRect(-.021,-.87,.042,.87);for(let i=0;i<7;i++){const y=-.83+i*.105,span=.055+i*.035;c.beginPath();c.moveTo(0,y-.16);c.quadraticCurveTo(-span*.45,y,-span,y+.14);c.quadraticCurveTo(0,y+.09,span,y+.12);c.quadraticCurveTo(span*.25,y,0,y-.16);pathFill(c,'#2b4957');c.beginPath();c.moveTo(-span,y+.13);c.quadraticCurveTo(-span*.35,y+.015,0,y-.03);c.quadraticCurveTo(span*.4,y+.07,span,y+.12);c.quadraticCurveTo(0,y+.08,-span,y+.13);pathFill(c,'#d9e6e6');}c.restore();
 // Sparse flurries travel on coherent wind paths; no unrelated particles.
 const flakes=[[-.78,-.53],[-.53,-.72],[-.25,-.43],[-.09,-.81],[.15,-.57],[.68,-.28],[.42,.05],[.72,.33],[-.22,.26],[.16,.62],[-.64,.48]];
 for(let i=0;i<flakes.length;i++){const [x,y]=flakes[i],b=bandLevel(bands,i,flakes.length,playing&&m.energy>.001,m.high),dy=.07*Math.sin(m.phase*.65+y*2);ellipse(c,x+.10*Math.sin(m.phase*.55+y),y+dy,.005+.007*b,.005+.007*b,'rgba(241,250,249,.74)');}c.restore();});}
export const drawDockScene=createDock(drawCore);
