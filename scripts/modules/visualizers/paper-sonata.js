import {circle,ring,drawDial,createDock,motionClock,pathFill,ellipse,bandLevel} from './record-dial.js';
const motion=motionClock();
// Letterpress medallion: folded paper ribbons, an original engraved rosette and ink lines.
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){
 const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);
 drawDial(ctx,w,h,c=>{
  circle(c,.99,'#702b39','#b99469',.009);circle(c,.94,'#f1dfb9');ring(c,.915,'#ad845e',.005);
  c.save();c.beginPath();c.arc(0,0,.89,0,Math.PI*2);c.clip();
  const stock=c.createRadialGradient(-.35,-.55,.02,0,0,1);stock.addColorStop(0,'#fff2d6');stock.addColorStop(1,'#d5ba91');circle(c,.91,stock);
  // A single folded ribbon winds around the center; the embossed rosette opens in response to music.
  c.save();c.translate(0,.06);c.scale(.85,.85);c.rotate(-.18+.05*Math.sin(m.phase)*m.energy);
  for(let i=0;i<8;i++){c.save();c.rotate(i*Math.PI/4);const lift=.025+.085*m.kick+.055*m.energy*bandLevel(bands,i,8,playing,m.mid);const g=c.createLinearGradient(-.28,0,.24,-.52);g.addColorStop(0,'#9c7259');g.addColorStop(.45,'#f5dfb6');g.addColorStop(1,'#fff4db');c.beginPath();c.moveTo(0,0);c.bezierCurveTo(-.37,-.12,-.30,-.48,-.10,-.67-lift);c.bezierCurveTo(.22,-.51,.32,-.20,0,0);c.closePath();pathFill(c,g,'#af8867',.004);c.beginPath();c.moveTo(0,0);c.quadraticCurveTo(-.13,-.28,-.10,-.67-lift);c.strokeStyle='#997457';c.lineWidth=.006;c.stroke();c.restore();}
  circle(c,.20,'#773342','#e7c89a',.012);ring(c,.151,'#d9b481',.004);circle(c,.044,'#edce9d');c.restore();
  c.fillStyle='#6b2939';c.font='italic .135px Georgia, serif';c.textAlign='center';c.fillText('Sonata',0,-.69);c.font='.047px Georgia, serif';c.fillText('LETTERPRESS EDITION',0,.77);
  // Fixed printed measure marks, not claimed to transcribe the playing track.
  for(let j=0;j<2;j++){const x=j? .58:-.58;c.save();c.translate(x,.43);c.rotate(j?-.46:.46);for(let k=0;k<5;k++){c.beginPath();c.moveTo(-.14,k*.026);c.lineTo(.14,k*.026);c.lineWidth=.003;c.strokeStyle='#986b58';c.stroke();}for(let i=0;i<3;i++){const nx=-.10+i*.086,ny=.08-i*.026;ellipse(c,nx,ny,.016,.011,'#703342');c.beginPath();c.moveTo(nx+.012,ny);c.lineTo(nx+.012,ny-.08);c.strokeStyle='#703342';c.stroke();}c.restore();}
  c.restore();ring(c,.962,'#e4c99a',.005);
 });
}
export const drawDockScene=createDock(drawCore);
