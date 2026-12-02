import {makePlateScene,gradients} from './ink-scenes.js';
import {motionClock,drawDial,createDock,circle,bandLevel} from './record-dial.js';
import {getPrintArtwork} from './ink-artwork.js';
const paths=new WeakMap(),TAU=2*Math.PI;
function draw(c,item){let path=paths.get(item);if(!path){path=new Path2D(item.d);paths.set(item,path);}if(item.fill!=='none'){const id=item.fill.match(/^url\(#([a-zA-Z]+)\)$/)?.[1],spec=gradients[id];if(spec){const g=c.createLinearGradient(...spec.slice(0,4));for(const [offset,color] of spec[4])g.addColorStop(offset,color);c.fillStyle=g;}else c.fillStyle=item.fill;c.fill(path);}if(item.stroke!=='none'){c.strokeStyle=item.stroke;c.lineWidth=item.width;c.stroke(path);}}
function perimeter(c,m,scene,bands,playing){
 // Fixed artwork opening; audio never stretches a historical print. Outer band is an instrument.
 circle(c,.989,scene.rim);circle(c,.882,scene.paper);
 c.strokeStyle=scene.paper;c.lineCap='round';c.lineWidth=.006;
 c.beginPath();c.arc(0,0,.956,0,TAU);c.stroke();
 c.strokeStyle=scene.accent;c.lineWidth=.014;c.beginPath();
 for(let i=0;i<48;i++){const a=-Math.PI/2+i*TAU/48;const level=bandLevel(bands,i,48,playing,m.energy);const r=.905+(.013+.055*level)*m.energy+.008*m.kick;const x=Math.cos(a),y=Math.sin(a);c.moveTo(x*.902,y*.902);c.lineTo(x*r,y*r);}c.stroke();
}
export function makePrintRenderer(id,plate){const scene=makePlateScene(id,plate),clock=motionClock();
 function drawCore(ctx,w,h,playing,now,dt,beat,snare,bass,mid,treble,fidelity,bands){const image=getPrintArtwork(id),m=clock(ctx,playing,dt,beat,snare,bass,mid,treble,fidelity);drawDial(ctx,w,h,c=>{perimeter(c,m,scene,bands,playing);c.save();try{c.beginPath();c.arc(0,0,.87,0,TAU);c.clip();if(image){const size=1.74,scale=size/Math.min(image.naturalWidth,image.naturalHeight),iw=image.naturalWidth*scale,ih=image.naturalHeight*scale;c.drawImage(image,-iw/2,-ih/2,iw,ih);}else{c.translate(-.87,-.87);c.scale(.00435,.00435);c.lineJoin='round';c.lineCap='round';for(const g of scene.layers){c.save();try{c.translate(g.x,g.y);switch(g.motion){case'glint':c.scale(1+.18*m.high,1);c.translate(2.5*Math.sin(m.phase*1.8)*m.mid,1.8*m.kick);c.globalAlpha=.65+.35*m.kick;break;case'coil':c.rotate(.045*m.kick+.025*Math.sin(m.phase)*m.energy);c.scale(1+.035*m.low,1+.035*m.low);break;case'mist':c.translate(9*Math.sin(m.phase*.7)*m.energy,0);break;case'reeds':c.rotate(.075*Math.sin(m.phase*1.5)*m.mid+.025*m.kick);break;case'current':c.translate(7*Math.sin(m.phase+g.y*.03)*m.mid,-6*m.low-3*m.kick);break;case'reflection':c.scale(1+.23*m.high,1);c.globalAlpha=.68+.32*m.kick;break;case'bough':c.rotate(.035*Math.sin(m.phase)*m.mid+.015*m.kick);break;}c.translate(-g.x,-g.y);for(const item of g.items)draw(c,item);}finally{c.restore();}}}}finally{c.restore();}});}
 return {drawCore,drawDockScene:createDock(drawCore)};
}
