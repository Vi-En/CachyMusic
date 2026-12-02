import {circle,ring,drawDial,createDock,motionClock,bandLevel,pathFill} from './record-dial.js';
const T=2*Math.PI,motion=motionClock();
// Carbon: a layered, optical iris study. Moving blades reveal a spectral core.
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){
 const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity),live=playing&&m.energy>.001;
 drawDial(ctx,w,h,c=>{
 const metal=c.createLinearGradient(-.9,-.9,.9,.9);[[0,'#a8b8b5'],[.13,'#394e54'],[.36,'#101b22'],[.58,'#56686e'],[.8,'#172b30'],[1,'#899e9b']].forEach(([p,s])=>metal.addColorStop(p,s));
 circle(c,.99,metal,'#b4c9c4',.004);circle(c,.958,'#14252c','#060e13',.012);ring(c,.94,'#526c72',.006);circle(c,.897,'#0b161d','#6a8282',.006);
 for(let i=0;i<120;i++){const a=i*T/120;ring(c,.925,i%10===0?'#c1d3ca':'#43595e',i%10===0?.025:.008,a,a+.009);}
 c.save();c.rotate(-m.phase*.35);for(let i=0;i<8;i++){c.save();c.rotate(i*T/8);const b=bandLevel(bands,i,8,live,m.mid);ring(c,.855,'#253a44',.065,.08,.63);ring(c,.855,`rgba(116,236,205,${.32+.62*b})`,.026,.10,.10+.48*(.2+.8*b));for(let j=0;j<3;j++){c.fillStyle='#75948e';c.fillRect(.79,-.06+j*.04,.045,.012);}c.restore();}c.restore();
 c.save();c.rotate(.045*m.low);for(let i=0;i<9;i++){c.save();c.rotate(i*T/9);const r=.25+.14*m.kick+.10*m.mid;c.rotate((r-.25)*.6);const g=c.createLinearGradient(-.5,-.72,.35,-.28);g.addColorStop(0,'#829b9a');g.addColorStop(.2,'#304d55');g.addColorStop(.57,'#12242b');g.addColorStop(1,'#57777c');c.beginPath();c.moveTo(-.26,-.78);c.lineTo(.14,-.79);c.quadraticCurveTo(.49,-.54,.37,-.30);c.lineTo(.08,-r);c.quadraticCurveTo(-.25,-r-.05,-.32,-.48);c.lineTo(-.26,-.78);pathFill(c,g,'#75938f',.005);c.beginPath();c.moveTo(-.22,-.72);c.lineTo(.13,-.74);c.quadraticCurveTo(.38,-.55,.28,-.32);c.strokeStyle='#a7c1b3';c.lineWidth=.006;c.stroke();for(let j=0;j<5;j++){c.fillStyle='#0b191e';c.fillRect(-.20+j*.052,-.69,.032,.06);}c.restore();}c.restore();
 const glow=c.createRadialGradient(0,0,.02,0,0,.44);glow.addColorStop(0,'#d8fff0');glow.addColorStop(.23,'#63c4b3');glow.addColorStop(.65,'#183e42');glow.addColorStop(1,'#08161d');circle(c,.35+.07*m.kick,glow,'#a1c9bb',.009);
 c.save();c.rotate(-m.phase*.35);for(let i=0;i<48;i++){const b=bandLevel(bands,i,48,live,m.high);ring(c,.27,'#0c272d',.022,i*T/48,i*T/48+.07);ring(c,.27+.045*b,'#b3f5dd',.006,i*T/48,i*T/48+.075);}c.restore();
 c.save();c.beginPath();c.arc(0,0,.215,0,T);c.clip();for(let i=0;i<24;i++){const b=bandLevel(bands,i,24,live,m.mid),x=-.21+i*.018;const a=.025+.34*b;c.fillStyle=i%4===0?'#e8fff4':'#7de3cd';c.fillRect(x,-a/2,.011,a);}c.restore();ring(c,.215,'#93d9c8',.006);ring(c,.974,'#d8e8df',.002);
 });}
export const drawDockScene=createDock(drawCore);
