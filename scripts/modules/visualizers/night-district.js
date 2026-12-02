import {circle,ring,drawDial,createDock,motionClock,bandLevel,label} from './record-dial.js';
const clock=motionClock(),TAU=Math.PI*2,red='#ff5964',cyan='#55e4ec',ink='#080e17';
function line(c,points,color,width=.008){c.beginPath();for(const [i,p] of points.entries())i?c.lineTo(...p):c.moveTo(...p);c.strokeStyle=color;c.lineWidth=width;c.stroke();}
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){
 const m=clock(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);
 drawDial(ctx,w,h,c=>{
  const field=c.createLinearGradient(0,-1,0,1);field.addColorStop(0,'#34151e');field.addColorStop(.49,'#10121d');field.addColorStop(1,ink);circle(c,.99,field,red,.006);
  c.save();c.beginPath();c.arc(0,0,.97,0,TAU);c.clip();
  // Physical display: dim etched grid, red structural lines, cyan live data.
  for(let i=-8;i<=8;i++){const v=i*.105;line(c,[[-1,v],[1,v]],'#59303a',.0025);line(c,[[v,-1],[v,1]],'#302632',.002);}
  for(const side of [-1,1]){c.save();c.scale(side,1);line(c,[[.14,-.83],[.32,-.83],[.39,-.76],[.54,-.76],[.72,-.57],[.72,-.47]],red,.012);line(c,[[.80,.19],[.80,.39],[.62,.61],[.62,.69],[.31,.85]],red,.008);c.fillStyle='#54222c';c.fillRect(.65,-.36,.14,.065);c.fillStyle=cyan;c.fillRect(.65,-.36,.14*m.high,.065);c.restore();}
  ring(c,.66,'#74303d',.006);ring(c,.60,'#9a4750',.004);ring(c,.43,'#294954',.006);ring(c,.29,'#315b65',.004);
  // Arc groups separated into four fixed sectors; values are frequency bands, not fabricated diagnostics.
  for(let i=0;i<80;i++){const a=-Math.PI/2+i*TAU/80;if(i%20===0||i%20===19)continue;const v=m.energy*bandLevel(bands,i,80,playing,m.mid);const r=.69+.095*v;line(c,[[.69*Math.cos(a),.69*Math.sin(a)],[r*Math.cos(a),r*Math.sin(a)]],i%20<5?red:cyan,.015);}
  c.save();c.rotate(m.phase*.32);ring(c,.60,cyan,.016,-.72,.18);ring(c,.60,red,.012,2.05,2.56);c.restore();
  // Symmetric signal bars inside the scope. Static center marker remains readable at rest.
  for(let i=0;i<19;i++){const x=(i-9)*.038,v=.025+.19*m.energy*bandLevel(bands,i,19,playing,m.low);c.fillStyle=i===9?'#f5cb67':cyan;c.fillRect(x-.008,-v,.016,2*v);}
  line(c,[[-.38,0],[-.33,0]],red,.012);line(c,[[.33,0],[.38,0]],red,.012);
  const activeTheme=globalThis.document?.documentElement?.dataset?.theme;
  if(activeTheme!=='afterimage-runner'){
   label(c,'AUDIO / SIGNAL',-.48,'#f3a4a8',.062,'monospace');label(c,'SPECTRUM',.48,cyan,.058,'monospace');
  }
  for(let i=0;i<7;i++){c.fillStyle=i<2?'#d94d56':'#48232d';c.fillRect(-.19+i*.059,.755,.042,.018);}
  c.restore();ring(c,.955,'#77303c',.003);ring(c,.945,red,.013,-2.85,-2.18);ring(c,.945,cyan,.013,.3,.96);
 });
}
export const drawDockScene=createDock(drawCore);
