import {circle,ring,ellipse,drawDial,createDock,motionClock,pathFill,bandLevel} from './record-dial.js';
const T=Math.PI*2,motion=motionClock();
// Copper: articulated tape transport, co-rotating reels and a sprung tape guide.
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity),live=playing&&m.energy>.001;drawDial(ctx,w,h,c=>{
 const brass=c.createLinearGradient(-1,-1,1,1);[[0,'#f4cf9f'],[.18,'#6d422d'],[.39,'#c6976b'],[.58,'#7a4c35'],[.78,'#f0bb82'],[1,'#906044']].forEach(([p,s])=>brass.addColorStop(p,s));circle(c,.99,brass,'#eac29d',.004);circle(c,.949,'#211b19','#583b2f',.012);
 c.save();c.beginPath();c.arc(0,0,.937,0,T);c.clip();const chassis=c.createLinearGradient(0,-.9,0,.9);chassis.addColorStop(0,'#513c30');chassis.addColorStop(.5,'#302621');chassis.addColorStop(1,'#171617');c.fillStyle=chassis;c.fillRect(-1,-1,2,2);for(let i=0;i<58;i++){c.fillStyle=i%4?'#eed2a30b':'#eed2a320';c.fillRect(-1,-.9+i*.032,2,.003);}
 function spool(x,y,r,angle){c.save();c.translate(x,y);c.rotate(angle);c.scale(r,r);circle(c,1,'#171517','#d2a47e',.012);for(let j=0;j<23;j++)ring(c,.95-j*.028,j%4?'#65452e':'#a07550',.006);c.beginPath();c.arc(0,0,.96,0,T);for(let j=0;j<5;j++){const a=j*T/5+.14;c.moveTo(Math.cos(a)*.82,Math.sin(a)*.82);c.arc(0,0,.82,a,a+.78);c.arc(0,0,.33,a+.78,a,true);c.closePath();}c.fillStyle=brass;c.fill('evenodd');ring(c,.95,'#f4c79e',.017);ring(c,.87,'#593a2c',.014);circle(c,.30,brass,'#eec49b',.02);circle(c,.21,'#50392e');for(let j=0;j<5;j++){c.save();c.rotate(j*T/5);ellipse(c,0,-.24,.025,.025,'#372b23','#edc69f',.008);c.restore();}circle(c,.085,'#130f10','#f2caa0',.018);c.restore();}
 spool(-.28,-.25,.59,m.phase*1.5);spool(.48,.14,.35,m.phase*2.53);const y=.55+.022*m.kick+.018*m.low;
 // The tape is routed from the lower edge of the supply reel, around a guide,
 // across the head block, past the capstan/pinch pair, into the take-up reel.
 c.beginPath();c.moveTo(-.80,.03);c.quadraticCurveTo(-.77,.42,-.62,y);c.lineTo(.46,y);c.quadraticCurveTo(.72,y,.79,.29);
 c.strokeStyle='#100c0c';c.lineWidth=.042;c.stroke();c.strokeStyle='#b77f51';c.lineWidth=.019;c.stroke();c.strokeStyle='#e6bb8b';c.lineWidth=.004;c.stroke();
 for(const [x,r] of [[-.62,.055],[.46,.049]])ellipse(c,x,y-r,r,r,brass,'#e4bb88',.006);
 for(const x of [-.25,-.08,.09]){c.beginPath();c.roundRect(x-.055,y-.075,.11,.071,.014);pathFill(c,'#9d8a75','#d0b28d',.005);c.fillStyle='#302c27';c.fillRect(x-.007,y-.06,.014,.054);}
 ellipse(c,.31,y-.035,.032,.032,'#c5a989','#f3cda2',.006);ellipse(c,.31,y+.041,.043,.043,'#242426','#7a6858',.006);
 c.beginPath();c.moveTo(-.58,.72);c.lineTo(.59,.72);c.lineTo(.52,.84);c.lineTo(-.51,.84);c.closePath();pathFill(c,'#121516','#9b7657',.006);for(let i=0;i<23;i++){const b=bandLevel(bands,i,23,live,m.mid);c.fillStyle=i%4?'#c49867':'#f6d4a2';c.fillRect(-.51+i*.045,.82-(.018+.072*b),.028,.018+.072*b);}
 c.restore();for(let i=0;i<8;i++){c.save();c.rotate(i*T/8);ellipse(c,0,-.968,.015,.015,'#4d362c','#e4b887',.004);c.restore();}
 });}
export const drawDockScene=createDock(drawCore);
