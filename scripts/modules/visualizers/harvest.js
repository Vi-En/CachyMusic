import {circle,drawDial,createDock,motionClock,pathFill,ellipse,bandLevel} from './record-dial.js';
const TAU=Math.PI*2,motion=motionClock();
// A late-autumn field, rendered as original engraved curves and seed heads.
export function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const m=motion(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);drawDial(ctx,w,h,c=>{
 circle(c,.987,'#432b24','#d5a074',.008);c.save();c.beginPath();c.arc(0,0,.955,0,TAU);c.clip();
 const sky=c.createLinearGradient(0,-1,0,1);sky.addColorStop(0,'#3f3042');sky.addColorStop(.55,'#c48562');sky.addColorStop(1,'#e3b381');c.fillStyle=sky;c.fillRect(-1,-1,2,2);ellipse(c,-.31,-.39,.23+.045*m.kick,.23+.045*m.kick,'#efc698');
 // Contours converge at the distant farm: broad fields rather than equal stripes.
 const fields=[['#ae7b58',[[-1,.03],[-.50,-.13],[.10,.09],[.64,-.09],[1,-.01]]],['#b18a50',[[-1,.20],[-.47,.04],[.17,.14],[.57,.08],[1,.17]]],['#85623b',[[-1,.47],[-.45,.21],[.18,.31],[.73,.14],[1,.31]]],['#514431',[[-1,.78],[-.46,.38],[.12,.53],[.73,.30],[1,.51]]]];
 for(const [fill,points] of fields){c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.lineTo(1,1);c.lineTo(-1,1);c.closePath();pathFill(c,fill);}
 // A small distant barn with coherent roof planes and a winding harvest path.
 c.beginPath();c.moveTo(.18,.13);c.bezierCurveTo(.31,.37,-.43,.46,-.18,1);c.lineTo(.04,1);c.bezierCurveTo(-.20,.52,.39,.38,.22,.13);c.closePath();pathFill(c,'#c19c6f');
 c.fillStyle='#b59468';c.fillRect(.12,.035,.19,.105);c.fillStyle='#775046';c.beginPath();c.moveTo(.088,.044);c.lineTo(.202,-.034);c.lineTo(.34,.044);c.closePath();c.fill();c.fillStyle='#64493b';c.fillRect(.19,.085,.045,.056);
 // Directional engraved marks describe the land and recede with distance.
 for(const [x0,y0,x1,y1,n] of [[-.85,.21,-.12,.20,13],[.35,.22,.93,.20,11],[-.83,.41,-.35,.31,12],[.27,.46,.88,.29,16],[-.81,.63,-.42,.48,10]]){c.strokeStyle='#d0a36488';c.lineWidth=.004;for(let i=0;i<n;i++){const t=i/(n-1),x=x0+(x1-x0)*t,y=y0+(y1-y0)*t;c.beginPath();c.moveTo(x,y);c.lineTo(x+.018,y-.017);c.stroke();}}
 const stalks=[[-.94,.53,.97],[-.79,.75,.98],[-.63,.61,.96],[-.47,.79,1.04],[-.30,.44,1.04],[-.15,.58,1.02],[.09,.42,1.02],[.30,.58,1.02],[.49,.74,1.03],[.65,.62,1.01],[.79,.84,.99],[.91,.65,.98]];
 for(let i=0;i<stalks.length;i++){const [x,h,root]=stalks[i],b=bandLevel(bands,i,stalks.length,playing&&m.energy>.001,m.mid),lean=.08*Math.sin(m.phase*2-x*1.8)+.16*m.low+.10*m.kick;const tip=x+lean;
  c.strokeStyle=i%3===0?'#d99b61':'#b47b4f';c.lineWidth=.008+.004*h;c.beginPath();c.moveTo(x,root);c.bezierCurveTo(x-.03,root-h*.3,tip-.06,root-h*.7,tip,root-h);c.stroke();
  c.save();c.translate(tip,root-h);c.rotate(-.12-.32*m.mid-.22*Math.sin(i+m.phase));for(let k=0;k<6;k++){const y=-k*.036;for(const side of [-1,1]){c.beginPath();c.moveTo(0,y+.025);c.quadraticCurveTo(side*.067,y-.02,side*.041,y-.056-.02*b);c.quadraticCurveTo(side*.007,y-.047,0,y+.025);pathFill(c,side<0?'#e5b674':'#bf8b50');c.beginPath();c.moveTo(side*.032,y-.036);c.lineTo(side*.061,y-.092);c.strokeStyle='#e4bd80';c.lineWidth=.003;c.stroke();}}c.restore();}
 for(const [x,y,a] of [[-.55,-.08,.5],[.16,-.19,-.3],[.59,.03,.8]]){c.save();c.translate(x+.10*Math.sin(m.phase+a),y+.035*Math.sin(m.phase*.7+a));c.rotate(a+.4*Math.sin(m.phase));ellipse(c,0,0,.018+.008*m.high,.006,'#f1c892');c.restore();}c.restore();});}
export const drawDockScene=createDock(drawCore);
