// Local, explicitly selected audio-only share. Never expose the host path as a virtual path.
const fs = require('node:fs');
const path = require('node:path');
const AUDIO = new Set(['.mp3','.flac','.wav','.wave','.ogg','.oga','.opus','.m4a','.aac','.alac','.aiff','.aif','.wma','.ape','.wv','.dsf','.dff']);
const safeName = n => n && !n.startsWith('.') && !/[\\\x00-\x1f]/.test(n);
const same = (a,b) => a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs;
function createAudioShare(directory, {maxFiles=20000,maxDepth=24,maxVisited=100000}={}) {
  const root = fs.realpathSync(directory);
  if (root===path.parse(root).root || !fs.statSync(root).isDirectory()) throw Error('Select a specific readable music folder');
  const rootIdentity=fs.statSync(root);
  const index=new Map(), streams=new Set(); let closed=false;
  async function checked(file) {
    if(closed) throw Error('Share revoked');
    const rel=path.relative(root,file);
    if(!rel || path.isAbsolute(rel) || rel==='..' || rel.startsWith('..'+path.sep) || !rel.split(path.sep).every(safeName)) throw Error('Outside share');
    const actualRoot=await fs.promises.lstat(root);
    if(!actualRoot.isDirectory() || actualRoot.dev!==rootIdentity.dev || actualRoot.ino!==rootIdentity.ino || await fs.promises.realpath(root)!==root) throw Error('Share root changed');
    let current=root,stat;
    for(const segment of rel.split(path.sep)){
      current=path.join(current,segment);stat=await fs.promises.lstat(current);
      if(stat.isSymbolicLink())throw Error('Symbolic links are not shared');
    }
    if(await fs.promises.realpath(file)!==file || closed) throw Error('Share path changed');
    return stat;
  }
  async function authorized(entry){
    const record=index.get(entry.id);
    if(!record || record.path!==entry.path || record.stat.size!==entry.size)throw Error('File not shared');
    const stat=await checked(record.file);
    if(!stat.isFile() || !same(stat,record.stat))throw Error('Shared file changed; reconnect to refresh');
    return record;
  }
  return {
    name:'CachyMusic audio share',
    get count(){return index.size;},
    async *list(){
      if(closed)return;
      const next=new Map();let visited=0;
      async function *walk(dir,parts,depth){
        if(closed||depth>maxDepth||next.size>=maxFiles||visited>=maxVisited)return;
        let children;try{children=await fs.promises.opendir(dir);}catch{return;}
        for await (const child of children){
          if(closed||next.size>=maxFiles||++visited>maxVisited)return;
          if(!safeName(child.name))continue;
          const file=path.join(dir,child.name);let stat;try{stat=await checked(file);}catch{continue;}
          if(stat.isDirectory()){yield* walk(file,[...parts,child.name],depth+1);continue;}
          if(!stat.isFile()||!AUDIO.has(path.extname(child.name).toLowerCase())||!Number.isSafeInteger(stat.size)||stat.size<=0)continue;
          const virtual=['Music',...parts,child.name].join('\\');
          const entry={path:virtual,size:stat.size,id:virtual};next.set(entry.id,{path:virtual,file,stat});yield entry;
        }
      }
      yield* walk(root,[],0);
      if(!closed){index.clear();for(const [k,v] of next)index.set(k,v);}
    },
    async stat(entry){try{const r=await authorized(entry);return {size:r.stat.size};}catch{return undefined;}},
    async read(entry,{start=0}={}){
      const r=await authorized(entry);
      if(!Number.isSafeInteger(start)||start<0||start>r.stat.size)throw Error('Invalid resume offset');
      const handle=await fs.promises.open(r.file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
      try{
        const actual=await handle.stat();const latest=await authorized(entry);
        if(closed||!actual.isFile()||!same(actual,latest.stat))throw Error('Shared file replaced');
        const stream=handle.createReadStream({start,autoClose:true,highWaterMark:64*1024});
        streams.add(stream);stream.once('close',()=>streams.delete(stream));return stream;
      }catch(e){await handle.close();throw e;}
    },
    close(){closed=true;index.clear();for(const stream of streams)stream.destroy();streams.clear();}
  };
}
module.exports={createAudioShare};
