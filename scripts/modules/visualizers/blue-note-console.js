import {circle,ring,ellipse,drawDial,createDock,motionClock,bandLevel,pathFill} from './record-dial.js';
const motion=motionClock(),TAU=Math.PI*2;
function meter(c,x,m,level){c.save();c.translate(x,.47);c.fillStyle='#b38b54';c.fillRect(-.27,-.13,.54,.28);c.fillStyle='#efcf8d';c.fillRect(-.25,-.11,.5,.24);c.strokeStyle='#50391e';c.lineWidth=.006;for(let i=0;i<11;i++){const a=-2.42+i*.146;c.beginPath();c.moveTo(.19*Math.cos(a),.11+.19*Math.sin(a));c.lineTo(.16*Math.cos(a),.11+.16*Math.sin(a));c.stroke();}const a=-2.42+1.46*level;c.beginPath();c.moveTo(0,.11);c.lineTo(.18*Math.cos(a),.11+.18*Math.sin(a));c.strokeStyle='#98372b';c.lineWidth=.012;c.stroke();ellipse(c,0,.11,.021,.021,'#76562c');c.restore();}
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);drawDial(ctx,w,h,c=>{
 circle(c,.99,'#bc945b','#f0d7a0',.006);circle(c,.955,'#081d2a');c.save();c.beginPath();c.arc(0,0,.93,0,TAU);c.clip();
 // Deco club interior: fixed window and architectural gold inlays.
 c.fillStyle='#143546';c.fillRect(-1,-1,2,1.1);for(const x of [-.72,.72]){c.beginPath();c.moveTo(x-.16,.06);c.lineTo(x-.16,-.46);c.quadraticCurveTo(x,-.79,x+.16,-.46);c.lineTo(x+.16,.06);c.closePath();pathFill(c,'#0b2334','#b4905e',.008);for(let i=0;i<4;i++){c.fillStyle='#7e9aa0';c.fillRect(x-.12+i*.07,-.12-i*.037,.045,.15+i*.037);}}
 c.fillStyle='#eed4a3';c.textAlign='center';c.font='600 .105px Georgia,serif';c.fillText('BLUE NOTE',0,-.68);c.font='.051px Georgia,serif';c.fillText('CONSOLE',0,-.57);
 // A top-down spinning record is the focal point. No tonearm/needle.
 c.save();c.translate(0,-.085);c.scale(1,.65);c.rotate(m.phase*.85);circle(c,.65,'#c49a60','#e7c98f',.01);circle(c,.60,'#0a121b');for(let i=0;i<17;i++)ring(c,.58-i*.025,i%4===0?'#60747c':'#263e49',.004);ring(c,.51,'#a2b9bc',.011,.35,1.15);circle(c,.20,'#c4a274');ring(c,.17,'#1d3540',.008);circle(c,.023,'#0b1c28');c.restore();
 c.fillStyle='#16303c';c.fillRect(-.68,.31,1.36,.34);meter(c,-.31,m,m.low);meter(c,.31,m,Math.min(1,.5*m.mid+.5*m.high));
 // Real key groups, controlled by frequency bands; no random keys or duplicated instrument parts.
 for(let i=0;i<10;i++){const x=-.65+i*.13,b=m.energy*bandLevel(bands,i,10,playing,m.mid);c.fillStyle=b>.23?'#e9c686':'#e9dfc7';c.fillRect(x,.67,.122,.29);c.fillStyle='#162630';c.fillRect(x+.122,.67,.008,.29);if([0,1,3,4,5,7,8].includes(i)){c.fillStyle='#0b1820';c.fillRect(x+.088,.67,.077,.17);}}
 c.restore();ring(c,.968,'#f0d6a2',.005);
 });}
export const drawDockScene=createDock(drawCore);
