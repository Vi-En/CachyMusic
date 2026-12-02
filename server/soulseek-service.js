const http = require('http');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { SlskClient } = require('slsk-client');
const {createAudioShare}=require('./share-provider');

const PORT = Number(process.env.CACHYMUSIC_SOULSEEK_PORT || 12339);
const dataDir = process.env.CACHYMUSIC_DATA_DIR || __dirname;
fs.mkdirSync(dataDir, {recursive:true,mode:0o700});
const CONFIG_PATH = path.join(dataDir, 'soulseek-config.json');
const DEFAULT_DOWNLOADS_DIR = path.join(dataDir, 'downloads');
const LOCAL_TOKEN = process.env.CACHYMUSIC_SOULSEEK_TOKEN || '';
// Managed releases must never accept an unauthenticated broker request.
if ((process.env.CACHYMUSIC_PACKAGED==='1'||process.env.CACHYMUSIC_MANAGED_SERVICES==='1') && !LOCAL_TOKEN) throw Error('Missing managed broker authentication');
const AUDIO_EXT = new Set(['.mp3','.flac','.wav','.ogg','.opus','.m4a','.aac','.alac','.aiff','.aif','.wma','.ape','.wv','.dsf','.dff']);
function allowedResult(r){
  if(!r || typeof r.file!=='string'||typeof r.user!=='string'||!r.user||r.user.length>256||!r.file||r.file.length>4096)return false;
  if(['private','locked','isPrivate','isLocked','is_private','is_locked'].some(k=>r[k]===true||r[k]===1||r[k]==='true') || ['available','isAvailable','downloadable','accessible'].some(k=>r[k]===false||r[k]===0)||r.unavailable===true||r.isUnavailable===true)return false;
  const name=path.posix.basename(r.file.replace(/\\/g,'/'));
  return Number.isSafeInteger(Number(r.size))&&Number(r.size)>0&&Number(r.size)<=20*1024**3&&AUDIO_EXT.has(path.extname(name).toLowerCase())&&!name.startsWith('.')&&!/[\x00-\x1f:*?"<>|]/.test(name);
}
function safeRegularOrAbsent(file){try{const st=fs.lstatSync(file);return st.isFile()&&st.nlink===1;}catch(e){return e.code==='ENOENT';}}
function safeOwnedPath(file,root){return typeof file==='string'&&path.dirname(path.resolve(file))===root&&safeRegularOrAbsent(file);}

const LAUNCH_INSTANCE = process.env.CACHYMUSIC_LAUNCH_INSTANCE || '';

// Persistent configuration
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch (err) {
    console.error('[Soulseek] Error reading config:', err);
  }
  return { downloads_dir: DEFAULT_DOWNLOADS_DIR, shared_dir: '' };
}

function saveConfig(cfg) {
  try {
    const safeCfg = {
      downloads_dir: cfg.downloads_dir || DEFAULT_DOWNLOADS_DIR,
      shared_dir: cfg.shared_dir || ''
    };
    const temp=CONFIG_PATH+'.'+process.pid+'.tmp';
    try{fs.writeFileSync(temp,JSON.stringify(safeCfg,null,2),{encoding:'utf8',mode:0o600,flag:'wx'});fs.renameSync(temp,CONFIG_PATH);}finally{try{fs.unlinkSync(temp);}catch(_){}}
    return true;
  } catch (err) {
    console.error('[Soulseek] Error saving config:', err.code||'write failed');return false;
  }
}

let appConfig = loadConfig();
let DOWNLOADS_DIR = appConfig.downloads_dir || DEFAULT_DOWNLOADS_DIR;
let SHARED_DIR = appConfig.shared_dir || '';

// Session credentials held only in memory during active power-on
let currentUsername = '';
let currentPassword = '';

// Ensure downloads directory exists
try {
  if (!fs.existsSync(DOWNLOADS_DIR)) {
    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
  }
} catch (e) {
  console.warn('[Soulseek] Error creating initial downloads directory:', e);
}

let slskClient = null;
let isConnected = false;
let isConnecting = false;
let lastError = null;

// Search state cache
let searchResultsCache = new Map(); // token -> items[]
const searchStates=new Map();
const SEARCH_WINDOW=12000;
let currentSearchToken = 0;

const TRANSFERS_CACHE_PATH = path.join(dataDir, 'soulseek-transfers.json');

// Downloads tracker
let activeDownloads = new Map(); // id -> transfer info

function saveTransfers() {
  try {
    const list = [];
    for (const d of activeDownloads.values()) {
      list.push({
        id: d.id,
        username: d.username,
        virtual_path: d.virtual_path,
        filename: d.filename,
        size: d.size || 0,
        speed: 0,
        progress_pct: d.progress_pct || 0,
        bytes_downloaded: d.bytes_downloaded || 0,
        status: (d.status === 'Transferring' || d.status === 'Queued') ? 'Paused' : d.status,
        queue_position: d.queue_position || 0,
        local_file: d.local_file,
        part_file: d.part_file || (d.local_file ? d.local_file + '.part' : ''),
        created_at: d.created_at || Date.now(),
        updated_at: Date.now()
      });
    }
    const tempFile = `${TRANSFERS_CACHE_PATH}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try { fs.writeFileSync(tempFile, JSON.stringify(list, null, 2), {encoding:'utf8',mode:0o600,flag:'wx'}); fs.renameSync(tempFile, TRANSFERS_CACHE_PATH); } finally { try {fs.unlinkSync(tempFile);}catch(_){} }
  } catch (err) {
    console.error('[Soulseek] Error saving transfers cache:', err);
  }
}

function loadTransfers() {
  try {
    if (fs.existsSync(TRANSFERS_CACHE_PATH)) {
      if(!safeRegularOrAbsent(TRANSFERS_CACHE_PATH)||fs.statSync(TRANSFERS_CACHE_PATH).size>16*1024*1024)return;
      const raw = fs.readFileSync(TRANSFERS_CACHE_PATH, 'utf8');
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        for (const item of list.slice(0,1000)) {
          if (!item || typeof item.username!=='string' || typeof item.virtual_path!=='string' || !Number.isSafeInteger(item.size) || item.size<=0 || item.size>20*1024**3) continue;
          const id = item.id || `${item.username}:${item.virtual_path}`;
          const norm = (item.virtual_path || '').replace(/\\/g, '/');
          const filename = item.filename || path.basename(norm);
          const localFile = item.local_file || path.join(DOWNLOADS_DIR, filename);
          const partFile = item.part_file || (localFile + '.part');
          const root = fs.realpathSync(DOWNLOADS_DIR);
          if(path.dirname(path.resolve(localFile))!==root || path.dirname(path.resolve(partFile))!==root || partFile!==localFile+'.part' || [localFile,partFile].some(f=>!safeOwnedPath(f,root))) continue;

          let bytesOnDisk = 0;
          let isCompleteOnDisk = false;

          if (fs.existsSync(localFile)) {
            try {
              const stat = fs.statSync(localFile);
              if (item.size > 0 && stat.isFile() && stat.size === item.size) {
                isCompleteOnDisk = true;
                bytesOnDisk = stat.size;
              }
            } catch (_) {}
          }

          if (!isCompleteOnDisk && fs.existsSync(partFile)) {
            try {
              bytesOnDisk = fs.statSync(partFile).size;
            } catch (_) {}
          }

          let status = item.status;
          let progress_pct = item.progress_pct || 0;

          if (isCompleteOnDisk) {
            status = 'Finished';
            progress_pct = 100;
          } else {
            if (status === 'Transferring' || status === 'Queued' || status === 'Finished') {
              status = 'Paused';
            }
            if (item.size > 0 && bytesOnDisk > 0) {
              progress_pct = Math.min(99, Math.round((bytesOnDisk / item.size) * 100));
            }
          }

          const entry = {
            id,
            username: item.username,
            virtual_path: item.virtual_path,
            filename,
            size: item.size || 0,
            speed: 0,
            progress_pct,
            bytes_downloaded: bytesOnDisk,
            status,
            queue_position: 0,
            local_file: localFile,
            part_file: partFile,
            created_at: item.created_at || Date.now(),
            userPaused: status === 'Paused',
            userCancelled: status === 'Cancelled',
            downloadHandle: null,
            writeStream: null
          };

          activeDownloads.set(id, entry);
        }
        console.log(`[Soulseek] Restored ${activeDownloads.size} transfers from persistent cache`);
      }
    }
  } catch (err) {
    console.error('[Soulseek] Error loading transfers cache:', err);
  }
}

let connectionGeneration = 0;
let activeShare=null, shareState="disabled", uploadsCompleted=0;
function invalidateConnection() {
  ++connectionGeneration;
  for(const [token,state] of searchStates)if(state==='pending')searchStates.set(token,'failed');
  searchResultsCache.clear();
  searchStates.clear();
  activeShare?.close(); activeShare=null;shareState="disabled";uploadsCompleted=0;
  const previous = slskClient;
  slskClient = null;
  isConnected = false;
  isConnecting = false;
  if (previous) { try { previous.destroy(); } catch (_) {} }
}
async function initClient(username, password) {
  if (isConnecting) return { ok: false, error: 'Connection already in progress' };
  invalidateConnection();
  const generation = connectionGeneration;
  isConnecting = true;
  lastError = null;
  let candidate;
  try {
    activeShare=SHARED_DIR?createAudioShare(SHARED_DIR):null;
    shareState=activeShare?'indexing':'disabled';
    candidate = new SlskClient(activeShare?{shares:[activeShare],uploads:{slots:1,queueLimit:20}}:{});
    slskClient = candidate;
    const current = () => generation === connectionGeneration && slskClient === candidate;
    if(activeShare){
      Promise.resolve(candidate.sharesReady).then(()=>{if(current())shareState='ready';},()=>{if(current())shareState='error';});
      candidate.on('upload-complete',()=>{if(current())uploadsCompleted++;});
    }
    candidate.on('server-error', (err) => {
      if (!current()) return;
      lastError = 'Soulseek network error';
      if (isConnected) invalidateConnection();
    });
    candidate.on('server-disconnect', () => { if (current()) {lastError='Network disconnected. Reconnect manually.';invalidateConnection();} });
    candidate.on('server-reconnect', () => {
      if (!current()) return;
      isConnected = true;
      lastError = null;
    });
    let loginTimer;
    try {
      await Promise.race([candidate.login(username, password), new Promise((_,reject)=>{loginTimer=setTimeout(()=>reject(Error('Soulseek network login timed out')),8500);})]);
    } finally { clearTimeout(loginTimer); }
    if (!current()) { try { candidate.destroy(); } catch (_) {} return {ok:false,error:'Connection cancelled'}; }
    isConnected = true;
    isConnecting = false;
    currentUsername = username;
    currentPassword = password;
    return { ok: true, username };
  } catch (err) {
    if (generation !== connectionGeneration) return {ok:false,error:'Connection cancelled'};
    invalidateConnection();
    const message=String(err?.message||err);
    const reason=/\bINVALIDPASS\b|\bINVALIDUSER\b|incorrect (?:username|password)|invalid (?:username|password)/i.test(message)?'invalid_credentials':/timeout|timed out|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH/i.test(message)?'network_unreachable':'network_error';
    lastError=reason==='invalid_credentials'?'Soulseek rejected the username/password':reason==='network_unreachable'?'Soulseek network unreachable':'Soulseek login failed';
    return { ok: false, error: lastError, reason };
  }
}

// Power off / offline by default upon start to protect shared files from immediate exposure
console.log('[Soulseek] Service initialized in OFFLINE / POWERED OFF mode (shares unexposed)');

function parseJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    let count=0;
    req.on('data', chunk => { count+=chunk.length;if(count>1024*1024){req.destroy();resolve({});return;}body += chunk; });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  // Only the PHP local adapter may call this service; never grant browser CORS.
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      req.headers.host !== `127.0.0.1:${PORT}` || req.headers.origin || req.headers['sec-fetch-site'] ||
      req.headers['x-cachy-local'] !== '1' || (LOCAL_TOKEN && req.headers['x-cachy-token'] !== LOCAL_TOKEN)) {
    res.writeHead(403);res.end('Forbidden');return;
  }
  if (!['GET','POST'].includes(req.method)) {res.writeHead(405);res.end();return;}
  if(req.method==='POST' && String(req.headers['content-type']||'').split(';')[0]!=='application/json'){res.writeHead(415);res.end();return;}

  try {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  function sendJson(code, data) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  // Health
  if (pathname === '/health') {
    return sendJson(200, { ok: true, status: 'healthy', node: true, app: 'CachyMusic', instance: LAUNCH_INSTANCE });
  }

  // Status
  if (pathname === '/status') {
    return sendJson(200, {
      connected: isConnected,
      connecting: isConnecting,
      powered_on: isConnected || isConnecting,
      has_credentials: Boolean(currentUsername && currentPassword),
      login_username: currentUsername || 'Not logged in',
      login_status: isConnected ? 2 : (isConnecting ? 1 : 0),
      uploads_total: Array.isArray(slskClient?.uploads)?slskClient.uploads.length:0,
      uploads_supported:true, share_state:shareState, shared_files:activeShare?.count||0, uploads_completed:uploadsCompleted,
      downloads_total: activeDownloads.size,
      downloads_dir: DOWNLOADS_DIR,
      shared_dir: SHARED_DIR,
      error: lastError
    });
  }

  // Change Downloads Directory
  if ((pathname === '/directory' || pathname === '/config/directory') && req.method === 'POST') {
    const body = await parseJsonBody(req);
    const newDir = (body.directory || body.downloads_dir || '').trim();
    if (!newDir) {
      return sendJson(400, { ok: false, error: 'Directory path is required' });
    }
    try {
      if (!fs.existsSync(newDir)) {
        fs.mkdirSync(newDir, { recursive: true });
      }
    } catch (e) {
      return sendJson(400, { ok: false, error: 'Cannot access or create directory: ' + e.message });
    }
    try{if(!fs.statSync(newDir).isDirectory())throw Error();fs.accessSync(newDir,fs.constants.R_OK|fs.constants.W_OK);}catch(_){return sendJson(400,{ok:false,error:'Download folder is not writable'});}
    const next={...appConfig,downloads_dir:newDir};if(!saveConfig(next))return sendJson(500,{ok:false,error:'Unable to persist download folder'});
    DOWNLOADS_DIR=newDir;appConfig=next;
    console.log('[Soulseek] Download folder updated');
    return sendJson(200, { ok: true, downloads_dir: DOWNLOADS_DIR });
  }

  // Change Shared Directory
  if ((pathname === '/shared_directory' || pathname === '/config/shared_directory') && req.method === 'POST') {
    const body = await parseJsonBody(req);
    const newDir = (body.directory || body.shared_dir || '').trim();
    let canonical='';
    if(newDir){try{canonical=fs.realpathSync(newDir);fs.accessSync(canonical,fs.constants.R_OK);const probe=createAudioShare(canonical);probe.close();}catch{return sendJson(400,{ok:false,error:'Choose a specific readable music folder'});}}
    if(canonical===SHARED_DIR)return sendJson(200,{ok:true,shared_dir:SHARED_DIR,reconnect_required:false});
    const next={...appConfig,shared_dir:canonical};if(!saveConfig(next))return sendJson(500,{ok:false,error:'Unable to persist share folder'});
    const reconnect=isConnected||isConnecting;invalidateConnection();SHARED_DIR=canonical;appConfig=next;
    return sendJson(200,{ok:true,shared_dir:SHARED_DIR,reconnect_required:reconnect});
  }

  // Power On / Power Off Endpoint
  if (pathname === '/power' && req.method === 'POST') {
    const body = await parseJsonBody(req);
    const state = (body.state || '').toLowerCase();

    if (state === 'off') {
      invalidateConnection();
      lastError = null;
      console.log('[Soulseek] Powered OFF (disconnected from network, shares unexposed)');
      return sendJson(200, { ok: true, powered_on: false, connected: false });
    }

    if (state === 'on') {
      const username = typeof body.username==='string'?body.username.trim():currentUsername;
      const password = String(body.password || (username === currentUsername ? currentPassword : ''));

      if (!username || !password || Buffer.byteLength(username)>256 || Buffer.byteLength(password)>1024) {
        return sendJson(400, { ok: false, error: 'Username and password required to connect' });
      }

      const result = await initClient(username, password);
      if (result.ok) {
        return sendJson(200, { ok: true, powered_on: true, connected: true, username: result.username });
      } else {
        return sendJson(401, { ok: false, powered_on: false, error: result.error, reason:result.reason });
      }
    }

    return sendJson(400, { ok: false, error: 'Invalid state specified' });
  }

  // Login / Set Account
  if (pathname === '/account' && req.method === 'POST') {
    const body = await parseJsonBody(req);
    const username = typeof body.username==='string'?body.username.trim():'';
    const password = String(body.password || '');

    if (!username || !password || Buffer.byteLength(username)>256 || Buffer.byteLength(password)>1024) {
      return sendJson(400, { ok: false, error: 'Username and password are required' });
    }

    const result = await initClient(username, password);
    if (result.ok) {
      return sendJson(200, { ok: true, username: result.username });
    } else {
      return sendJson(401, { ok: false, error: result.error, reason:result.reason });
    }
  }

  // Get current account info (without exposing password)
  if (pathname === '/account' && req.method === 'GET') {
    return sendJson(200, {
      ok: true,
      username: currentUsername || '',
      hasPassword: Boolean(currentPassword),
      connected: isConnected,
      connecting: isConnecting,
      powered_on: isConnected || isConnecting,
      error: lastError
    });
  }

  // Disconnect / Logout
  if (pathname === '/logout' && req.method === 'POST') {
    invalidateConnection();
    currentUsername = '';
    currentPassword = '';
    lastError = null;
    console.log('[Soulseek] Logged out and credentials cleared from memory');
    return sendJson(200, { ok: true });
  }

  // Search
  if (pathname === '/search' && req.method === 'POST') {
    if (!isConnected || !slskClient) {
      return sendJson(503, { ok: false, error: 'Soulseek client is not connected to the network' });
    }

    const body = await parseJsonBody(req);
    const query = typeof body.query==='string'?body.query.trim():'';
    if (!query || query.length>512) {
      return sendJson(400, { ok: false, error: 'Query is required' });
    }

    currentSearchToken++;
    const token = currentSearchToken;
    searchResultsCache.set(token, []);
    searchStates.set(token,'pending');
    while(searchResultsCache.size>8){const oldest=searchResultsCache.keys().next().value;searchResultsCache.delete(oldest);searchStates.delete(oldest);}
    const client=slskClient, generation=connectionGeneration;

    // Perform search in background
    (async () => {
      try {
        const rawResults = await client.search({req:query,timeout:SEARCH_WINDOW});
        if(generation!==connectionGeneration||!searchStates.has(token))return;
        if(!Array.isArray(rawResults))throw Error("Unexpected search response");

        const items = [];
        for (const r of rawResults) {
          if(items.length>=10000)break;
          if(!allowedResult(r))continue;
          items.push({
            username: r.user || '',
            file_path: r.file || '',
            size: Number.isSafeInteger(Number(r.size))?Number(r.size):0,
            free_upload_slots: Boolean(r.slots),
            queue_position: r.queueLength || 0,
            upload_speed: r.speed || 0,
            extension: path.extname(r.file || '').replace(/^\./, '').toLowerCase(),
            file_attributes: {
              '0': Number(r.attribs?.[0] ?? r.bitrate)||null, // bitrate
              '1': r.attribs?.[1] || null, // duration
              '3': r.attribs?.[3] || null, // samplerate
              '4': r.attribs?.[4] || null  // bitdepth
            }
          });
        }
        searchResultsCache.set(token, items);
        searchStates.set(token,'complete');
      } catch (err) {
        if(generation===connectionGeneration&&searchStates.has(token))searchStates.set(token,'failed');
        console.error('[Soulseek] Search failed');
      }
    })();

    return sendJson(200, { ok: true, token });
  }

  // Search Results
  if (pathname === '/search/results' && req.method === 'GET') {
    const token = parseInt(parsedUrl.searchParams.get('token'), 10);
    const limit = Math.max(1,Math.min(1000,parseInt(parsedUrl.searchParams.get('limit') || '150', 10)||150));
    const offset = Math.max(0,parseInt(parsedUrl.searchParams.get('offset') || '0', 10)||0);

    if(!searchStates.has(token))return sendJson(404,{ok:false,error:'Search expired or unknown'});
    const items = searchResultsCache.get(token) || [];
    const sliced = items.slice(offset, offset + limit);

    return sendJson(200, {
      token,
      total: items.length,
      state:searchStates.get(token),
      items: sliced
    });
  }

// Transfer IDs are authoritative; never guess a target by filename or a
// case-folded peer path. A supplied but unknown ID is not a fallback request.
function findDownload(body) {
  if (!body || typeof body !== 'object') return null;
  if (body.id != null && body.id !== '') {
    return activeDownloads.get(body.id) || null;
  }
  if (typeof body.username !== 'string' || !body.username ||
      typeof body.virtual_path !== 'string' || !body.virtual_path) return null;
  const matches = [...activeDownloads.values()].filter(d =>
    d.username === body.username && d.virtual_path === body.virtual_path);
  return matches.length === 1 ? matches[0] : null;
}

function startTransfer(transferEntry, reqOffset = 0) {
  if (!isConnected || !slskClient) {
    transferEntry.status = 'Error: Not connected to Soulseek';
    saveTransfers();
    return;
  }

  const partFile = transferEntry.part_file || (transferEntry.local_file + '.part');
  transferEntry.part_file = partFile;

  // Ensure downloads directory exists
  try {
    if(path.dirname(path.resolve(partFile))!==fs.realpathSync(DOWNLOADS_DIR)||[partFile,transferEntry.local_file].some(f=>!safeRegularOrAbsent(f)))throw Error('Unsafe destination');
  } catch (_) {transferEntry.status='Error: Unsafe destination';return;}

  // Determine actual starting offset from existing .part file on disk
  let actualOffset = reqOffset;
  if (fs.existsSync(partFile)) {
    try {
      const stat = fs.statSync(partFile);
      actualOffset = stat.size;
    } catch (_) {}
  } else {
    actualOffset = 0;
  }

  // If already fully downloaded on disk, finalize immediately
  if(actualOffset>transferEntry.size){transferEntry.status='Error: oversized partial file';return;}
  if (transferEntry.size > 0 && actualOffset === transferEntry.size) {
    try {
      if (fs.existsSync(partFile)) {
        fs.linkSync(partFile, transferEntry.local_file);fs.unlinkSync(partFile);
      }
    } catch (_) {transferEntry.status='Error: destination collision';return;}
    transferEntry.status = 'Finished';
    transferEntry.progress_pct = 100;
    transferEntry.speed = 0;
    transferEntry.bytes_downloaded = actualOffset;
    saveTransfers();
    return;
  }

  transferEntry.userPaused = false;
  transferEntry.userCancelled = false;
  transferEntry.status = 'Transferring';
  transferEntry.speed = 0;
  transferEntry.bytes_downloaded = actualOffset;

  if (transferEntry.size > 0 && actualOffset > 0) {
    transferEntry.progress_pct = Math.min(99, Math.round((actualOffset / transferEntry.size) * 100));
  }

  // Open write stream in append mode ('a') for real-time disk persistence
  let writeStream = null;
  try {
    const fd=fs.openSync(partFile,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|(fs.constants.O_NOFOLLOW||0),0o600);
    const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1){fs.closeSync(fd);throw Error('Unsafe partial file');}
    writeStream = fs.createWriteStream(partFile, { fd, autoClose:true });
    writeStream.on('error',()=>{transferEntry.userCancelled=true;transferEntry.status='Error: Disk write error';try{transferEntry.downloadHandle?.cancel('Disk write error');}catch(_){};saveTransfers();});
    transferEntry.writeStream = writeStream;
  } catch (err) {
    console.error(`[Soulseek] Error creating write stream for ${transferEntry.filename}:`, err);
    transferEntry.status = 'Error: Disk write error';
    saveTransfers();
    return;
  }

  let lastReceived = actualOffset;
  let lastTime = Date.now();
  let throttleSave = Date.now();

  let sinkDir;
  try {
    sinkDir=fs.mkdtempSync(path.join(os.tmpdir(),'cachymusic-slsk-'));
    const tempSinkPath=path.join(sinkDir,'payload');
    const downloadOpts = {
      user: transferEntry.username,
      file: transferEntry.virtual_path,
      size: transferEntry.size,
      path: tempSinkPath
    };
    if (actualOffset > 0) {
      downloadOpts.offset = actualOffset;
    }

    const downloadPromise = slskClient.download(downloadOpts);
    transferEntry.downloadHandle = downloadPromise;

    downloadPromise.on('status', status => {
      if (transferEntry.userPaused || transferEntry.userCancelled) return;
      if (status === 'complete') {
        // Will be completed in downloadPromise resolution
      } else if (status === 'queued') {
        transferEntry.status = 'Queued';
      } else if (status === 'downloading' || status === 'connected') {
        transferEntry.status = 'Transferring';
      } else if (status === 'failed') {
        transferEntry.status = 'Error: Transfer failed';
        transferEntry.speed = 0;
      }
    });

    downloadPromise.on('queue', place => {
      transferEntry.queue_position = place;
    });

    // Write every chunk straight to the .part file on disk in real time!
    downloadPromise.on('data', chunk => {
      if (transferEntry.userPaused || transferEntry.userCancelled) return;
      if (chunk && chunk.length > 0 && writeStream && !writeStream.destroyed) {
        if(chunk.length>transferEntry.size-transferEntry.bytes_downloaded){transferEntry.userCancelled=true;transferEntry.status='Error: oversized peer response';try{downloadPromise.cancel('Oversized response');}catch(_){};writeStream.destroy();return;}
        if(writeStream.writableLength+chunk.length>8*1024*1024){transferEntry.userCancelled=true;transferEntry.status='Error: Disk write backlog';try{downloadPromise.cancel('Disk write backlog');}catch(_){};writeStream.destroy();saveTransfers();return;}
        writeStream.write(chunk);
        transferEntry.bytes_downloaded = (transferEntry.bytes_downloaded || 0) + chunk.length;
      }
    });

    downloadPromise.on('progress', (progressEvt) => {
      if (transferEntry.userPaused || transferEntry.userCancelled) return;
      if (progressEvt) {
        if (typeof progressEvt.progress === 'number' && !isNaN(progressEvt.progress)) {
          transferEntry.progress_pct = Math.round(progressEvt.progress * 100);
        } else if (progressEvt.totalBytes && progressEvt.receivedBytes) {
          transferEntry.progress_pct = Math.round((progressEvt.receivedBytes / progressEvt.totalBytes) * 100);
        }

        const now = Date.now();
        const dt = (now - lastTime) / 1000;
        if (dt >= 0.5) {
          const currentBytes = progressEvt.receivedBytes || transferEntry.bytes_downloaded || 0;
          const bytesDiff = currentBytes - lastReceived;
          if (bytesDiff >= 0 && dt > 0) {
            transferEntry.speed = Math.round(bytesDiff / dt);
          }
          lastReceived = currentBytes;
          lastTime = now;
        }

        // Throttle saving transfers cache (every 3 seconds)
        if (now - throttleSave > 3000) {
          throttleSave = now;
          saveTransfers();
        }
      }
    });

    (async () => {
      try {
        await downloadPromise;
        if (!transferEntry.userPaused && !transferEntry.userCancelled) {
          // Flush and close writeStream
          if (writeStream) {
            await new Promise(res => writeStream.end(res));
            transferEntry.writeStream = null;
          }

          // Atomically rename .part file to final audio file
          try {
            if (!safeRegularOrAbsent(partFile)||!fs.existsSync(partFile)||fs.statSync(partFile).size!==transferEntry.size)throw Error('Incomplete file');
            fs.linkSync(partFile, transferEntry.local_file);fs.unlinkSync(partFile);
          } catch (renErr) {
            transferEntry.status='Error: incomplete file or destination collision';saveTransfers();return;
          }

          transferEntry.progress_pct = 100;
          transferEntry.status = 'Finished';
          transferEntry.speed = 0;
          saveTransfers();
          console.log(`[Soulseek] Download complete & finalized: ${transferEntry.filename}`);
        }
      } catch (err) {
        if (writeStream) {
          try { writeStream.end(); } catch (_) {}
          transferEntry.writeStream = null;
        }
        if (transferEntry.userPaused) {
          transferEntry.status = 'Paused';
          transferEntry.speed = 0;
          saveTransfers();
          return;
        }
        if (transferEntry.userCancelled) {
          saveTransfers();
          return;
        }
        console.error(`[Soulseek] Download error for ${transferEntry.filename}:`, err);
        transferEntry.status = 'Error: ' + (err?.message || 'Transfer failed');
        transferEntry.speed = 0;
        saveTransfers();
      } finally {
        transferEntry.downloadHandle = null;
        try { fs.rmSync(sinkDir,{recursive:true,force:true}); } catch (_) {}
      }
    })();
  } catch (err) {
    if (writeStream) {
      try { writeStream.end(); } catch (_) {}
      transferEntry.writeStream = null;
    }
    if(sinkDir)try{fs.rmSync(sinkDir,{recursive:true,force:true});}catch(_){}
    console.error('[Soulseek] Failed to initiate download');
    transferEntry.status = 'Error: ' + (err?.message || 'Failed to start');
    transferEntry.speed = 0;
    saveTransfers();
  }
}

  // Download / Enqueue
  if ((pathname === '/downloads/enqueue' || pathname === '/search/download') && req.method === 'POST') {
    if (!isConnected || !slskClient) {
      return sendJson(503, { ok: false, error: 'Soulseek client is not connected' });
    }

    const body = await parseJsonBody(req);
    let username = body.username;
    let virtualPath = body.virtual_path;
    let size = body.size || 0;

    if (pathname === '/search/download' && body.token !== undefined && body.index !== undefined) {
      const items = searchResultsCache.get(parseInt(body.token, 10)) || [];
      const item = items[parseInt(body.index, 10)];
      if (!item) return sendJson(404,{ok:false,error:'Search result expired or unavailable'});
      if (item) {
        username = item.username;
        virtualPath = item.file_path;
        size = item.size;
      }
    }

    if (!username || !virtualPath) {
      return sendJson(400, { ok: false, error: 'Target user and virtual_path are required' });
    }

    if(typeof username!=='string'||username.length>256||typeof virtualPath!=='string'||virtualPath.length>4096||!Number.isSafeInteger(Number(size))||Number(size)<=0||Number(size)>20*1024**3||activeDownloads.size>=1000)return sendJson(400,{ok:false,error:'Invalid transfer metadata or queue full'});
    size=Number(size);
    if (![...searchResultsCache.values()].some(items=>items.some(r=>r.username===username&&r.file_path===virtualPath&&r.size===size)))return sendJson(403,{ok:false,error:'Select a currently available public search result'});
    const filename = path.posix.basename(virtualPath.replace(/\\/g,'/'));
    const extension=path.extname(filename).toLowerCase();
    if(!filename||filename.length>180||filename.startsWith('.')||/[\x00-\x1f:*?"<>|]/.test(filename)||!['.mp3','.flac','.wav','.ogg','.opus','.m4a','.aac','.alac','.aiff','.aif','.wma','.ape','.wv','.dsf','.dff'].includes(extension))return sendJson(400,{ok:false,error:'Unsafe or unsupported filename'});
    const downloadId = `${username.length}:${username}${virtualPath}`;
    if(activeDownloads.has(downloadId)) return sendJson(200,{ok:true,id:downloadId,message:'Transfer already exists'});
    const root=fs.realpathSync(DOWNLOADS_DIR);
    const targetFile = path.join(root,path.basename(filename, path.extname(filename))+'-'+require('crypto').randomBytes(8).toString('hex')+extension);
    const partFile = targetFile + '.part';
    if(fs.existsSync(targetFile)||fs.existsSync(partFile))return sendJson(409,{ok:false,error:'Destination exists'});

    const transferEntry = {
      id: downloadId,
      username,
      virtual_path: virtualPath,
      filename,
      size,
      speed: 0,
      progress_pct: 0,
      bytes_downloaded: 0,
      status: 'Queued',
      queue_position: 0,
      local_file: targetFile,
      part_file: partFile,
      created_at: Date.now()
    };

    activeDownloads.set(downloadId, transferEntry);
    saveTransfers();

    // Start background download stream
    startTransfer(transferEntry, 0);

    return sendJson(200, {
      ok: true,
      message: 'Download queued',
      id: downloadId
    });
  }

  // Pause / Abort Download
  if ((pathname === '/downloads/pause' || pathname === '/downloads/abort') && req.method === 'POST') {
    const body = await parseJsonBody(req);
    const entry = findDownload(body);
    if (!entry) {
      return sendJson(404, { ok: false, error: 'Transfer not found' });
    }
    const reqStatus = (body.status || 'Paused').toLowerCase();
    const isCancel = reqStatus === 'cancelled' || reqStatus === 'cancel';

    if (isCancel) {
      entry.userCancelled = true;
      entry.status = 'Cancelled';
      if (entry.downloadHandle && typeof entry.downloadHandle.cancel === 'function') {
        try {
          entry.downloadHandle.cancel('Cancelled by user');
        } catch (_) {}
      }
      entry.downloadHandle = null;
      if (entry.writeStream) {
        try { entry.writeStream.end(); } catch (_) {}
        entry.writeStream = null;
      }
      const partFile = entry.part_file || (entry.local_file ? entry.local_file + '.part' : '');
      if (partFile && partFile===entry.local_file+'.part') {
        try { const parent=path.dirname(path.resolve(partFile));if(fs.realpathSync(parent)===parent&&safeRegularOrAbsent(partFile))fs.unlinkSync(partFile); } catch (_) {}
      }
      activeDownloads.delete(entry.id);
      saveTransfers();
      return sendJson(200, { ok: true, status: 'Cancelled', id: entry.id });
    }

    entry.userPaused = true;
    entry.status = 'Paused';
    entry.speed = 0;
    if (entry.downloadHandle && typeof entry.downloadHandle.cancel === 'function') {
      try {
        entry.downloadHandle.cancel('Paused by user');
      } catch (_) {}
    }
    entry.downloadHandle = null;
    if (entry.writeStream) {
      try { entry.writeStream.end(); } catch (_) {}
      entry.writeStream = null;
    }
    const partFile = entry.part_file || (entry.local_file ? entry.local_file + '.part' : '');
    if (partFile && fs.existsSync(partFile)) {
      try { entry.bytes_downloaded = fs.statSync(partFile).size; } catch (_) {}
    }
    saveTransfers();
    return sendJson(200, { ok: true, status: 'Paused', id: entry.id });
  }

  // Resume / Retry Download
  if ((pathname === '/downloads/resume' || pathname === '/downloads/retry') && req.method === 'POST') {
    const body = await parseJsonBody(req);
    let entry = findDownload(body);

    if (!entry) return sendJson(404,{ok:false,error:'Transfer not found'});

    if (entry.downloadHandle && typeof entry.downloadHandle.cancel === 'function') {
      try {
        entry.downloadHandle.cancel('Restarting');
      } catch (_) {}
      entry.downloadHandle = null;
    }
    if (entry.writeStream) {
      try { entry.writeStream.end(); } catch (_) {}
      entry.writeStream = null;
    }

    let offset = 0;
    const partFile = entry.part_file || (entry.local_file ? entry.local_file + '.part' : '');
    if (fs.existsSync(partFile)) {
      try { offset = fs.statSync(partFile).size; } catch (_) {}
    } else if (fs.existsSync(entry.local_file)) {
      try { offset = fs.statSync(entry.local_file).size; } catch (_) {}
    }

    entry.status = 'Queued';
    saveTransfers();
    startTransfer(entry, offset);
    return sendJson(200, { ok: true, status: entry.status, id: entry.id, offset });
  }

  // Resume All Paused Downloads
  if (pathname === '/downloads/resume_all' && req.method === 'POST') {
    if (!isConnected || !slskClient) {
      return sendJson(503, { ok: false, error: 'Soulseek client is not connected' });
    }
    let resumedCount = 0;
    for (const entry of activeDownloads.values()) {
      if (entry.status === 'Paused' || entry.status.startsWith('Error')) {
        let offset = 0;
        const partFile = entry.part_file || (entry.local_file + '.part');
        if (fs.existsSync(partFile)) {
          try { offset = fs.statSync(partFile).size; } catch (_) {}
        }
        startTransfer(entry, offset);
        resumedCount++;
      }
    }
    saveTransfers();
    return sendJson(200, { ok: true, resumed: resumedCount });
  }

  // Pause All Active Downloads
  if (pathname === '/downloads/pause_all' && req.method === 'POST') {
    let pausedCount = 0;
    for (const entry of activeDownloads.values()) {
      if (entry.status === 'Transferring' || entry.status === 'Queued') {
        entry.userPaused = true;
        entry.status = 'Paused';
        entry.speed = 0;
        if (entry.downloadHandle && typeof entry.downloadHandle.cancel === 'function') {
          try { entry.downloadHandle.cancel('Paused by user'); } catch (_) {}
        }
        entry.downloadHandle = null;
        if (entry.writeStream) {
          try { entry.writeStream.end(); } catch (_) {}
          entry.writeStream = null;
        }
        const partFile = entry.part_file || (entry.local_file + '.part');
        if (fs.existsSync(partFile)) {
          try { entry.bytes_downloaded = fs.statSync(partFile).size; } catch (_) {}
        }
        pausedCount++;
      }
    }
    saveTransfers();
    return sendJson(200, { ok: true, paused: pausedCount });
  }

  // Cancel / Delete / Clear Download
  if ((pathname === '/downloads/cancel' || pathname === '/downloads/remove' || pathname === '/downloads/delete' || pathname === '/downloads/clear') && req.method === 'POST') {
    const body = await parseJsonBody(req);
    const entry = findDownload(body);

    if (!entry) return sendJson(404, { ok: false, error: 'Transfer not found' });
    {
      entry.userCancelled = true;
      if (entry.downloadHandle && typeof entry.downloadHandle.cancel === 'function') {
        try {
          entry.downloadHandle.cancel('Cancelled by user');
        } catch (_) {}
      }
      entry.downloadHandle = null;
      if (entry.writeStream) {
        try { entry.writeStream.end(); } catch (_) {}
        entry.writeStream = null;
      }
      const partFile = entry.part_file || (entry.local_file ? entry.local_file + '.part' : '');
      if (partFile && partFile===entry.local_file+'.part') {
        try { const parent=path.dirname(path.resolve(partFile));if(fs.realpathSync(parent)===parent&&safeRegularOrAbsent(partFile))fs.unlinkSync(partFile); } catch (_) {}
      }
      activeDownloads.delete(entry.id);
      for (const [k, d] of activeDownloads.entries()) {
        if (d === entry || d.id === entry.id) activeDownloads.delete(k);
      }
    }
    saveTransfers();
    return sendJson(200, { ok: true, removed: true });
  }

  // Get Downloads / Transfers List
  if (pathname === '/downloads') {
    const list = Array.from(activeDownloads.values()).map(d => ({
      id: d.id,
      username: d.username,
      virtual_path: d.virtual_path,
      filename: d.filename,
      size: d.size,
      speed: d.speed,
      progress_pct: d.progress_pct,
      bytes_downloaded: d.bytes_downloaded || 0,
      status: d.status,
      queue_position: d.queue_position,
      local_file: d.local_file,
      part_file: d.part_file
    }));

    return sendJson(200, {
      items: list
    });
  }

  sendJson(404, { ok: false, error: 'Endpoint not found' });
  } catch (_) { if(!res.headersSent&&!res.destroyed){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,error:'Invalid request or local operation failed'}));}else if(!res.writableEnded)res.end(); }
});

function cleanupAndPersist() {
  console.log('[Soulseek] Persisting active downloads before shutdown...');
  for (const entry of activeDownloads.values()) {
    if (entry.writeStream) {
      try { entry.writeStream.end(); } catch (_) {}
      entry.writeStream = null;
    }
    if (entry.status === 'Transferring' || entry.status === 'Queued') {
      entry.status = 'Paused';
    }
    const partFile = entry.part_file || (entry.local_file ? entry.local_file + '.part' : '');
    if (partFile && fs.existsSync(partFile)) {
      try { entry.bytes_downloaded = fs.statSync(partFile).size; } catch (_) {}
    }
  }
  saveTransfers();
}

process.on('SIGINT', () => {
  cleanupAndPersist();
  process.exit(0);
});

process.on('SIGTERM', () => {
  cleanupAndPersist();
  process.exit(0);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Soulseek] Standalone Node.js Soulseek microservice running on http://127.0.0.1:${PORT}`);
  loadTransfers();
});
