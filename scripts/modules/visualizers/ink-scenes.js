export const p=(d,fill,stroke='none',width=1)=>({d,fill,stroke,width});
export const line=(d,stroke,width=1)=>p(d,'none',stroke,width);
export const group=(items,motion='still',x=200,y=200)=>({items,motion,x,y});
export const scenes={
 'indigo-tide':{paper:'#163756',rim:'#143654',accent:'#e2cda1'},
};
export const gradients={};
export function makePlateScene(id,plate){return {...scenes[id],layers:plate};}
