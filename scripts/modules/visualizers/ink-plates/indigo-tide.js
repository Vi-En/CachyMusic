import {p,line,group} from '../ink-scenes.js';
// Seigaiha-inspired overlapping compass arcs, laid out as a print pattern.
const cream='#e7d7b4',navy='#143654',blue='#356b89',pale='#87a9b1';
const rows=[];for(let row=0;row<4;row++){const y=221+row*51;const items=[];for(let x=-62+(row%2)*55;x<470;x+=110){for(const [r,col] of [[72,navy],[63,cream],[56,blue],[46,cream],[39,navy],[29,pale],[21,navy]])items.push(p(`M${x-r} ${y}A${r} ${r} 0 0 1 ${x+r} ${y}L${x+r} ${y+62}H${x-r}Z`,col));}rows.push(group(items,'current',200,y));}
export default [group([p('M0 0H400V400H0Z',cream),p('M278 84a30 30 0 1 0 .01 0Z','#b34b36'),p('M42 180L143 103L199 165L239 141L319 180Z','#a6bac1'),p('M111 127L143 103L166 128L151 125L142 132L133 124Z','#f5eedb'),line('M24 193H376',navy,1.5)]),...rows];
