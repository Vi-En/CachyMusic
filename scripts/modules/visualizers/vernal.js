import {circle,drawDial,createDock,motionClock,pathFill,ellipse,bandLevel} from './record-dial.js';
const TAU=Math.PI*2,motion=motionClock();
// Botanical study: an asymmetrical flowering branch, individual opening blossoms.
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);drawDial(ctx,w,h,c=>{
 circle(c,.987,'#263c34','#a7b694',.008);c.save();c.beginPath();c.arc(0,0,.955,0,TAU);c.clip();const bg=c.createLinearGradient(-1,-1,1,1);bg.addColorStop(0,'#f0e9cf');bg.addColorStop(.62,'#c0c9af');bg.addColorStop(1,'#779587');c.fillStyle=bg;c.fillRect(-1,-1,2,2);
 // Negative space keeps the flowering branch readable.

 c.save();c.rotate(.06*m.low+.035*Math.sin(m.phase));// Tapered woody branch, fine bark line and attached side branches.
 c.beginPath();c.moveTo(-.86,1);c.bezierCurveTo(-.65,.36,-.34,-.23,.59,-.80);c.bezierCurveTo(-.27,-.14,-.55,.39,-.75,1);c.closePath();pathFill(c,'#675943','#4a4938',.006);
 c.strokeStyle='#ab9678';c.lineWidth=.009;c.beginPath();c.moveTo(-.80,.93);c.bezierCurveTo(-.59,.32,-.22,-.22,.48,-.70);c.stroke();c.lineCap='round';
 c.strokeStyle='#6b6248';c.lineWidth=.019;for(const [x,y,ex,ey] of [[-.53,.43,-.43,.29],[-.33,.05,-.24,-.07],[-.10,-.17,.10,-.35],[-.27,-.02,.17,.13],[.38,-.62,.48,-.65]]){c.beginPath();c.moveTo(x,y);c.quadraticCurveTo((x+ex)*.5,y-.05,ex,ey);c.stroke();}
 
 const leaves=[[-.49,.39,-1],[-.28,.12,1],[-.12,-.23,-1],[.31,-.46,1]];
 for(const [x,y,d] of leaves){c.beginPath();c.moveTo(x,y);c.bezierCurveTo(x+d*.18,y-.02,x+d*.32,y-.18,x+d*.28,y-.28);c.quadraticCurveTo(x+d*.04,y-.30,x,y);pathFill(c,'#57785d','#b0c49c',.005);}
 const blooms=[[-.43,.29,.21],[-.24,-.07,.30],[.10,-.35,.22],[.48,-.65,.15],[.17,.13,.22]];
 for(let i=0;i<blooms.length;i++){const [x,y,r]=blooms[i],b=bandLevel(bands,i,5,playing&&m.energy>.001,m.mid);c.strokeStyle='#58664f';c.lineWidth=.015;c.beginPath();c.moveTo(x-.19,y+.22);c.quadraticCurveTo(x-.12,y+.13,x,y);c.stroke();c.save();c.translate(x,y);c.rotate(i*.47+.10*Math.sin(m.phase+i));for(let j=0;j<5;j++){c.save();c.rotate(j*TAU/5);const size=r*(1+.16*m.kick+.12*b);c.scale(size,size);const grad=c.createLinearGradient(0,0,0,-1);grad.addColorStop(0,'#b77682');grad.addColorStop(.45,'#ecc5bf');grad.addColorStop(1,'#fff2d5');c.beginPath();c.moveTo(0,.03);c.bezierCurveTo(-.65,-.31,-.58,-.92,-.22,-1.01);c.quadraticCurveTo(-.06,-1.06,0,-.91);c.quadraticCurveTo(.08,-1.06,.23,-1.01);c.bezierCurveTo(.58,-.92,.65,-.31,0,.03);pathFill(c,grad,'#a9767a',.013);c.restore();}ellipse(c,0,0,r*.19,r*.19,'#b77b56');for(let j=0;j<12;j++){const a=j*TAU/12,len=r*(j%2?.31:.25),ex=Math.cos(a)*len,ey=Math.sin(a)*len;c.strokeStyle='#c59b69';c.lineWidth=.003;c.beginPath();c.moveTo(0,0);c.lineTo(ex,ey);c.stroke();ellipse(c,ex,ey,.006,.006,'#f7d57d');}c.restore();}
 c.restore();for(const [x,y,a] of [[.51,.21,-.7],[.65,.42,.4],[-.61,-.38,1.2]]){c.save();c.translate(x+.04*Math.sin(m.phase+a),y+.06*Math.sin(m.phase*.7+a));c.rotate(a+.24*Math.sin(m.phase));ellipse(c,0,0,.035,.014,'#f1c6b3');c.restore();}c.restore();});}
export const drawDockScene=createDock(drawCore);
