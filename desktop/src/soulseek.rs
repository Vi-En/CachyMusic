use crate::artwork::ArtworkEngine;
use crate::scanner::import_single_track;
use crate::state::{format_filesize, has_audio_extension, AppState, AUDIO_EXTS};
use flate2::read::ZlibDecoder;
use md5::{Digest, Md5};
use rand::Rng;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const SLSK_HOST: &str = "server.slsknet.org";
const SLSK_PORT: u16 = 2242;
const MAX_RESULTS_PER_SEARCH: usize = 1500;
const MAX_SEARCH_SESSIONS: usize = 12;
const MAX_PEER_ADDRS: usize = 2048;
const MAX_ZLIB_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONCURRENT_INCOMING: usize = 32;
const MAX_CONCURRENT_OUTBOUND: usize = 32;
const MAX_SLSK_FILE_BYTES: u64 = 20 * 1024 * 1024 * 1024;
const SEARCH_WINDOW_SECS: u64 = 12;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskSearchResult {
    pub index: usize,
    pub username: String,
    pub file_path: String,
    pub filename: String,
    pub extension: String,
    pub size: u64,
    pub size_formatted: String,
    pub free_slots: bool,
    pub queue_position: u32,
    pub speed: u64,
    pub speed_formatted: String,
    pub bitrate: Option<u32>,
    pub bitrate_source: String,
    pub duration: Option<u32>,
    pub sample_rate: Option<u32>,
    pub bit_depth: Option<u8>,
    pub artist_guess: String,
    pub album_guess: String,
    pub is_lossless: bool,
    pub is_high_bitrate: bool,
}

struct SearchSession {
    _query: String,
    started_at: Instant,
    results: Vec<SlskSearchResult>,
}

#[derive(Clone)]
struct DownloadItem {
    id: String,
    username: String,
    virtual_path: String,
    filename: String,
    size: u64,
    bytes_downloaded: u64,
    speed: u64,
    status: String,
    queue_position: u32,
    is_finished: bool,
    user_paused: bool,
    user_cancelled: bool,
    local_file: String,
    part_file: String,
    transfer_token: Option<[u8; 4]>,
    active_attempt: u64,
    active_stream: bool,
}

#[derive(Clone)]
struct PeerConn {
    writer: Arc<Mutex<TcpStream>>,
}

impl PeerConn {
    fn send_frame(&self, payload: &[u8]) -> Result<(), String> {
        let mut guard = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let len = (payload.len() as u32).to_le_bytes();
        guard.write_all(&len).map_err(|e| e.to_string())?;
        guard.write_all(payload).map_err(|e| e.to_string())?;
        guard.flush().map_err(|e| e.to_string())?;
        Ok(())
    }
}

struct ThreadSlot<'a>(&'a AtomicUsize);
impl<'a> ThreadSlot<'a> {
    fn try_acquire(counter: &'a AtomicUsize, limit: usize) -> Option<Self> {
        let mut cur = counter.load(Ordering::Relaxed);
        loop {
            if cur >= limit {
                return None;
            }
            match counter.compare_exchange_weak(
                cur,
                cur + 1,
                Ordering::Acquire,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Some(Self(counter)),
                Err(actual) => cur = actual,
            }
        }
    }
}
impl<'a> Drop for ThreadSlot<'a> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Release);
    }
}

struct Inner {
    generation: u64,
    powered_on: bool,
    connected: bool,
    connecting: bool,
    last_error: Option<String>,
    username: String,
    password: String,
    downloads_dir: PathBuf,
    shared_dir: String,
    server_writer: Option<TcpStream>,
    listen_port: u16,
    next_search_token: u32,
    next_attempt_id: u64,
    searches: HashMap<u32, SearchSession>,
    latest_token: Option<u32>,
    peer_addrs: HashMap<String, (Ipv4Addr, u16)>,
    peers: HashMap<String, PeerConn>,
    downloads: Vec<DownloadItem>,
    pending_indirect: HashMap<[u8; 4], (String, u64, Instant)>,
    allow_loopback_for_test: bool,
}

pub struct SoulseekEngine {
    inner: Mutex<Inner>,
    addr_cv: Condvar,
    login_cv: Condvar,
    listener_started: AtomicBool,
    active_incoming: AtomicUsize,
    active_outbound: AtomicUsize,
    app_state: Arc<AppState>,
    artwork: Arc<ArtworkEngine>,
}

impl SoulseekEngine {
    pub fn new(app_state: Arc<AppState>, artwork: Arc<ArtworkEngine>) -> Arc<Self> {
        let (username, dl_dir, shared_dir) = {
            let g = app_state.lock_library();
            let cfg = &g.soulseek;
            let dl = if !cfg.download_dir.is_empty() && Path::new(&cfg.download_dir).is_dir() {
                PathBuf::from(&cfg.download_dir)
            } else {
                default_downloads_dir(&app_state)
            };
            (cfg.username.clone(), dl, cfg.shared_dir.clone())
        };

        Arc::new(Self {
            inner: Mutex::new(Inner {
                generation: 0,
                powered_on: false,
                connected: false,
                connecting: false,
                last_error: None,
                username,
                password: String::new(),
                downloads_dir: dl_dir,
                shared_dir,
                server_writer: None,
                listen_port: 0,
                next_search_token: 100,
                next_attempt_id: 1,
                searches: HashMap::new(),
                latest_token: None,
                peer_addrs: HashMap::new(),
                peers: HashMap::new(),
                downloads: Vec::new(),
                pending_indirect: HashMap::new(),
                allow_loopback_for_test: false,
            }),
            addr_cv: Condvar::new(),
            login_cv: Condvar::new(),
            listener_started: AtomicBool::new(false),
            active_incoming: AtomicUsize::new(0),
            active_outbound: AtomicUsize::new(0),
            app_state,
            artwork,
        })
    }

    fn lock_inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn ensure_listener(self: &Arc<Self>) -> u16 {
        if self.listener_started.load(Ordering::Acquire) {
            return self.lock_inner().listen_port;
        }
        if let Ok(listener) = TcpListener::bind(("0.0.0.0", 0)) {
            let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
            self.lock_inner().listen_port = port;
            self.listener_started.store(true, Ordering::Release);
            let me = Arc::clone(self);
            std::thread::spawn(move || {
                for conn in listener.incoming().flatten() {
                    let me_c = Arc::clone(&me);
                    std::thread::spawn(move || {
                        if let Some(_slot) =
                            ThreadSlot::try_acquire(&me_c.active_incoming, MAX_CONCURRENT_INCOMING)
                        {
                            me_c.handle_incoming_socket(conn);
                        }
                    });
                }
            });
            return port;
        }
        0
    }

    pub fn handle_action(
        self: &Arc<Self>,
        action: &str,
        method: &str,
        query_params: &HashMap<String, String>,
        body: &Value,
    ) -> Value {
        match action {
            "status" => self.action_status(),
            "start_daemon" => json!({
                "ok": true,
                "daemon_running": true,
                "client": "cachymusic-integrated",
                "message": "Integrated Soulseek service is ready."
            }),
            "power" => self.action_power(body),
            "login" | "account" => {
                if method == "GET" {
                    self.action_account_get()
                } else {
                    self.action_login_post(body)
                }
            }
            "logout" => self.action_logout(),
            "directory" | "config/directory" => self.action_directory(body),
            "shared_directory" | "config/shared_directory" => self.action_shared_directory(body),
            "search" => self.action_search(body),
            "results" => self.action_results(query_params),
            "download" => self.action_download(body),
            "pause_download" => self.action_pause_download(body),
            "resume_download" => self.action_resume_download(body),
            "cancel_download" => self.action_cancel_download(body),
            "clear_download" => self.action_clear_download(body),
            "pause_all" => self.action_pause_all(),
            "resume_all" => self.action_resume_all(),
            "transfers" => self.action_transfers(method == "POST"),
            "uploads" => json!({ "ok": true, "items": [], "count": 0 }),
            "import_track" => self.action_import_track(body),
            _ => json!({ "ok": false, "message": format!("Unknown action: {action}") }),
        }
    }

    fn action_status(&self) -> Value {
        let g = self.lock_inner();
        let has_creds = !g.username.trim().is_empty() && !g.password.is_empty();
        let login_status = if g.connected {
            2
        } else if g.connecting {
            1
        } else {
            0
        };
        let login_username = if g.username.trim().is_empty() {
            "Not configured".to_string()
        } else {
            g.username.clone()
        };
        json!({
            "ok": true,
            "daemon_running": true,
            "daemon_type": "embedded-native",
            "client": "cachymusic-integrated",
            "connected": g.connected,
            "connecting": g.connecting,
            "powered_on": g.powered_on || g.connected || g.connecting,
            "has_credentials": has_creds,
            "login_username": login_username,
            "login_status": login_status,
            "uploads_total": 0,
            "uploads_supported": true,
            "share_state": if g.shared_dir.is_empty() { "disabled" } else { "idle" },
            "shared_files": 0,
            "uploads_completed": 0,
            "downloads_total": g.downloads.len(),
            "downloads_dir": g.downloads_dir.to_string_lossy(),
            "shared_dir": g.shared_dir,
            "standalone": false,
            "nicotine": false,
            "error": g.last_error
        })
    }

    fn action_account_get(&self) -> Value {
        let g = self.lock_inner();
        json!({
            "ok": true,
            "username": g.username,
            "hasPassword": !g.password.is_empty(),
            "is_powered_on": g.powered_on,
            "downloads_dir": g.downloads_dir.to_string_lossy(),
            "shared_dir": g.shared_dir
        })
    }

    fn action_power(self: &Arc<Self>, body: &Value) -> Value {
        let state = body
            .get("state")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if state == "off" {
            self.disconnect();
            return json!({
                "ok": true,
                "powered_on": false,
                "connected": false,
                "message": "Soulseek disconnected."
            });
        }
        if state == "on" {
            let (u, p) = {
                let mut g = self.lock_inner();
                if let Some(un) = body
                    .get("username")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                {
                    g.username = un.trim().to_string();
                }
                if let Some(pw) = body
                    .get("password")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    g.password = pw.to_string();
                }
                (g.username.clone(), g.password.clone())
            };
            if u.trim().is_empty() || p.is_empty() {
                return json!({
                    "ok": false,
                    "powered_on": false,
                    "error": "No Soulseek credentials found. Enter username and password in Settings."
                });
            }
            match self.connect_blocking(&u, &p, None) {
                Ok(()) => json!({
                    "ok": true,
                    "powered_on": true,
                    "connected": true,
                    "username": u,
                    "message": "Connected to Soulseek network."
                }),
                Err(err) => json!({
                    "ok": false,
                    "powered_on": false,
                    "connected": false,
                    "error": err
                }),
            }
        } else {
            json!({ "ok": false, "error": "Invalid power state" })
        }
    }

    fn action_login_post(self: &Arc<Self>, body: &Value) -> Value {
        let req_user = body
            .get("username")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let req_pass = body
            .get("password")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let req_down = body
            .get("downloads_dir")
            .or_else(|| body.get("download_dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let req_share = body
            .get("shared_dir")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        if req_user.is_empty() {
            return json!({ "ok": false, "error": "Username is required." });
        }

        let (eff_pass, dl_dir) = {
            let mut g = self.lock_inner();
            let eff = if req_pass.is_empty() {
                g.password.clone()
            } else {
                req_pass
            };
            if eff.is_empty() {
                return json!({ "ok": false, "error": "Username and password are required." });
            }
            if !req_down.is_empty() {
                if let Some(canon) = safe_writable_dir(Path::new(&req_down)) {
                    g.downloads_dir = canon;
                } else {
                    return json!({ "ok": false, "reason": "invalid_directory", "error": "Download folder unavailable." });
                }
            }
            if !req_share.is_empty() {
                g.shared_dir = req_share;
            }
            g.username = req_user.clone();
            g.password = eff.clone();
            (eff, g.downloads_dir.clone())
        };
        self.persist_config(true);

        match self.connect_blocking(&req_user, &eff_pass, None) {
            Ok(()) => json!({
                "ok": true,
                "username": req_user,
                "powered_on": true,
                "downloads_dir": dl_dir.to_string_lossy(),
                "message": "Connected to Soulseek network."
            }),
            Err(err) => json!({
                "ok": false,
                "powered_on": false,
                "error": err
            }),
        }
    }

    fn action_logout(&self) -> Value {
        self.disconnect();
        {
            let mut g = self.lock_inner();
            g.username.clear();
            g.password.clear();
            g.powered_on = false;
        }
        self.persist_config(false);
        json!({ "ok": true, "message": "Credentials removed and disconnected." })
    }

    fn action_directory(&self, body: &Value) -> Value {
        let req = body
            .get("directory")
            .or_else(|| body.get("downloads_dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let reset = body.get("reset").and_then(|v| v.as_bool()).unwrap_or(false);
        let target = if reset {
            let d = default_downloads_dir(&self.app_state);
            let _ = fs::create_dir_all(&d);
            Some(d)
        } else if !req.is_empty() {
            safe_writable_dir(Path::new(req))
        } else {
            None
        };
        let out_dir = {
            let mut g = self.lock_inner();
            if let Some(t) = target {
                g.downloads_dir = t;
            } else if !req.is_empty() {
                return json!({ "ok": false, "reason": "invalid_directory", "error": "Download folder is unavailable." });
            }
            g.downloads_dir.to_string_lossy().into_owned()
        };
        self.persist_config(true);
        json!({ "ok": true, "downloads_dir": out_dir })
    }

    fn action_shared_directory(&self, body: &Value) -> Value {
        let req = body
            .get("directory")
            .or_else(|| body.get("shared_dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        {
            let mut g = self.lock_inner();
            g.shared_dir = req.clone();
        }
        self.persist_config(true);
        json!({ "ok": true, "shared_dir": req })
    }

    fn persist_config(&self, keep_enabled: bool) {
        let (u, dl, sh, on) = {
            let g = self.lock_inner();
            (
                g.username.clone(),
                g.downloads_dir.to_string_lossy().into_owned(),
                g.shared_dir.clone(),
                keep_enabled && g.powered_on,
            )
        };
        let mut lib = self.app_state.lock_library();
        lib.soulseek.username = u;
        lib.soulseek.download_dir = dl.clone();
        lib.soulseek.shared_dir = sh;
        lib.soulseek.enabled = on;
        if !lib.allowed_roots.contains(&dl) {
            lib.allowed_roots.push(dl);
        }
        let _ = self.app_state.save_library(&lib);
    }

    pub fn disconnect(&self) {
        let mut g = self.lock_inner();
        g.generation += 1;
        g.powered_on = false;
        g.connected = false;
        g.connecting = false;
        if let Some(s) = g.server_writer.take() {
            let _ = s.shutdown(Shutdown::Both);
        }
        g.peers.clear();
        g.pending_indirect.clear();
        self.login_cv.notify_all();
    }

    pub fn connect_blocking(
        self: &Arc<Self>,
        username: &str,
        password: &str,
        override_addr: Option<SocketAddr>,
    ) -> Result<(), String> {
        let listen_port = self.ensure_listener();
        let generation = {
            let mut g = self.lock_inner();
            g.generation += 1;
            g.powered_on = true;
            g.connected = false;
            g.connecting = true;
            g.last_error = None;
            g.username = username.to_string();
            g.password = password.to_string();
            if override_addr.is_some() {
                g.allow_loopback_for_test = true;
            }
            if let Some(s) = g.server_writer.take() {
                let _ = s.shutdown(Shutdown::Both);
            }
            g.generation
        };

        let addr = match override_addr {
            Some(a) => a,
            None => (SLSK_HOST, SLSK_PORT)
                .to_socket_addrs()
                .map_err(|e| format!("DNS resolution failed: {e}"))?
                .next()
                .ok_or_else(|| "Unable to resolve Soulseek server".to_string())?,
        };

        let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(10)).map_err(|e| {
            let mut g = self.lock_inner();
            g.connecting = false;
            g.last_error = Some(format!("Connection failed: {e}"));
            format!("Connection failed: {e}")
        })?;
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(12)));

        let reader = stream.try_clone().map_err(|e| e.to_string())?;
        {
            let mut g = self.lock_inner();
            if g.generation != generation {
                return Err("Superseded".to_string());
            }
            g.server_writer = Some(stream);
        }

        let me = Arc::clone(self);
        std::thread::spawn(move || {
            me.server_read_loop(reader, generation, listen_port);
        });

        let login_pkt = build_login_packet(username, password);
        self.send_server(generation, &login_pkt)?;

        let mut g = self.lock_inner();
        let deadline = Instant::now() + Duration::from_secs(12);
        while g.generation == generation && g.connecting && !g.connected {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                g.connecting = false;
                g.last_error = Some("Login timed out".to_string());
                return Err("Login timed out".to_string());
            }
            let (ng, _) = self
                .login_cv
                .wait_timeout(g, rem)
                .unwrap_or_else(|e| e.into_inner());
            g = ng;
        }
        if g.connected && g.generation == generation {
            Ok(())
        } else {
            Err(g
                .last_error
                .clone()
                .unwrap_or_else(|| "Login failed".to_string()))
        }
    }

    fn send_server(&self, generation: u64, frame: &[u8]) -> Result<(), String> {
        let mut g = self.lock_inner();
        if g.generation != generation {
            return Err("Stale session".to_string());
        }
        let writer = g
            .server_writer
            .as_mut()
            .ok_or_else(|| "Not connected".to_string())?;
        writer.write_all(frame).map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())?;
        Ok(())
    }

    fn server_read_loop(self: &Arc<Self>, mut stream: TcpStream, generation: u64, listen_port: u16) {
        let mut len_buf = [0u8; 4];
        loop {
            if stream.read_exact(&mut len_buf).is_err() {
                break;
            }
            let msg_len = u32::from_le_bytes(len_buf) as usize;
            if !(4..=4 * 1024 * 1024).contains(&msg_len) {
                break;
            }
            let mut payload = vec![0u8; msg_len];
            if stream.read_exact(&mut payload).is_err() {
                break;
            }
            let mut pos = 0usize;
            let code = read_u32(&payload, &mut pos).unwrap_or(0);
            match code {
                1 => {
                    let ok = read_u8(&payload, &mut pos).unwrap_or(0) == 1;
                    if ok {
                        let _ = stream.set_read_timeout(None);
                        {
                            let mut g = self.lock_inner();
                            if g.generation != generation {
                                break;
                            }
                            g.connected = true;
                            g.connecting = false;
                            g.last_error = None;
                            self.login_cv.notify_all();
                        }
                        if listen_port > 0 {
                            let _ = self.send_server(
                                generation,
                                &build_u32_msg(2, listen_port as u32),
                            );
                        }
                        let _ = self.send_server(generation, &build_two_u32_msg(35, 0, 0));
                        let _ = self.send_server(generation, &build_u32_msg(28, 2));
                        let _ = self.send_server(generation, &build_u8_msg(71, 0));
                    } else {
                        let reason =
                            read_str(&payload, &mut pos).unwrap_or_else(|| "Rejected".to_string());
                        let mut g = self.lock_inner();
                        if g.generation == generation {
                            g.connected = false;
                            g.connecting = false;
                            g.last_error = Some(reason);
                            self.login_cv.notify_all();
                        }
                        break;
                    }
                }
                3 => {
                    if let (Some(user), Some((ip, port))) = (
                        read_str(&payload, &mut pos),
                        read_ip_port(&payload, &mut pos),
                    ) {
                        let mut g = self.lock_inner();
                        let allow_lo = g.allow_loopback_for_test;
                        if is_permitted_peer_ip(ip, port, allow_lo) && valid_peer_user(&user) {
                            if g.peer_addrs.len() >= MAX_PEER_ADDRS {
                                g.peer_addrs.clear();
                            }
                            g.peer_addrs.insert(user, (ip, port));
                            self.addr_cv.notify_all();
                        }
                    }
                }
                18 => {
                    if let (Some(user), Some(ptype), Some((ip, port)), Some(tok)) = (
                        read_str(&payload, &mut pos),
                        read_str(&payload, &mut pos),
                        read_ip_port(&payload, &mut pos),
                        read_token4(&payload, &mut pos),
                    ) {
                        let allow_lo = {
                            let mut g = self.lock_inner();
                            let allow_lo = g.allow_loopback_for_test;
                            if is_permitted_peer_ip(ip, port, allow_lo) && valid_peer_user(&user) {
                                if g.peer_addrs.len() >= MAX_PEER_ADDRS {
                                    g.peer_addrs.clear();
                                }
                                g.peer_addrs.insert(user.clone(), (ip, port));
                            }
                            allow_lo
                        };
                        if is_permitted_peer_ip(ip, port, allow_lo) && valid_peer_user(&user) {
                            let me = Arc::clone(self);
                            if ptype.eq_ignore_ascii_case("P") {
                                std::thread::spawn(move || {
                                    if let Some(_slot) = ThreadSlot::try_acquire(
                                        &me.active_outbound,
                                        MAX_CONCURRENT_OUTBOUND,
                                    ) {
                                        me.pierce_peer_p(user, ip, port, tok, generation);
                                    }
                                });
                            } else if ptype.eq_ignore_ascii_case("F") {
                                std::thread::spawn(move || {
                                    if let Some(_slot) = ThreadSlot::try_acquire(
                                        &me.active_outbound,
                                        MAX_CONCURRENT_OUTBOUND,
                                    ) {
                                        me.pierce_peer_f(user, ip, port, tok, generation);
                                    }
                                });
                            }
                        }
                    }
                }
                22 => {
                    if let Some(msg_id) = read_u32(&payload, &mut pos) {
                        let _ = self.send_server(generation, &build_u32_msg(23, msg_id));
                    }
                }
                _ => {}
            }
        }
        let mut g = self.lock_inner();
        if g.generation == generation {
            g.connected = false;
            g.connecting = false;
            g.server_writer = None;
            self.login_cv.notify_all();
        }
    }

    fn action_search(&self, body: &Value) -> Value {
        let query = body
            .get("query")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if query.is_empty() {
            return json!({ "ok": false, "message": "Search query is required." });
        }
        let (gen, token) = {
            let mut g = self.lock_inner();
            if !g.connected {
                return json!({ "ok": false, "message": "Soulseek is disconnected." });
            }
            if g.searches.len() >= MAX_SEARCH_SESSIONS {
                if let Some(oldest_tok) = g
                    .searches
                    .iter()
                    .min_by_key(|(_, s)| s.started_at)
                    .map(|(&k, _)| k)
                {
                    g.searches.remove(&oldest_tok);
                }
            }
            g.next_search_token = g.next_search_token.wrapping_add(1).max(100);
            let tok = g.next_search_token;
            g.latest_token = Some(tok);
            g.searches.insert(
                tok,
                SearchSession {
                    _query: query.clone(),
                    started_at: Instant::now(),
                    results: Vec::new(),
                },
            );
            (g.generation, tok)
        };

        let pkt = build_file_search_packet(token, &query);
        if let Err(e) = self.send_server(gen, &pkt) {
            return json!({ "ok": false, "message": format!("Search send failed: {e}") });
        }
        json!({ "ok": true, "token": token, "query": query })
    }

    fn action_results(&self, params: &HashMap<String, String>) -> Value {
        let g = self.lock_inner();
        let token = params
            .get("token")
            .and_then(|s| s.parse::<u32>().ok())
            .or(g.latest_token);
        let limit = params
            .get("limit")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(150)
            .min(500);
        let offset = params
            .get("offset")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);

        let Some(tok) = token else {
            return json!({ "ok": true, "token": Value::Null, "total": 0, "state": "idle", "count": 0, "items": [] });
        };
        let Some(sess) = g.searches.get(&tok) else {
            return json!({ "ok": false, "message": "Search token expired." });
        };
        let state_str = if sess.started_at.elapsed().as_secs() >= SEARCH_WINDOW_SECS {
            "completed"
        } else {
            "pending"
        };
        let total = sess.results.len();
        let items: Vec<SlskSearchResult> = sess
            .results
            .iter()
            .skip(offset)
            .take(limit)
            .enumerate()
            .map(|(i, r)| {
                let mut cloned = r.clone();
                cloned.index = offset + i;
                cloned
            })
            .collect();

        json!({
            "ok": true,
            "token": tok,
            "total": total,
            "state": state_str,
            "count": items.len(),
            "items": items
        })
    }

    fn action_download(self: &Arc<Self>, body: &Value) -> Value {
        if let Some(arr) = body.get("items").and_then(|v| v.as_array()) {
            let mut queued = 0usize;
            for item in arr {
                let u = item.get("username").and_then(|v| v.as_str()).unwrap_or("");
                let vp = item
                    .get("virtual_path")
                    .or_else(|| item.get("filePath"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let sz = item.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
                if !u.is_empty() && !vp.is_empty() && self.enqueue_one(u, vp, sz).is_ok() {
                    queued += 1;
                }
            }
            return json!({ "ok": true, "queued": true, "count": queued, "failed": arr.len().saturating_sub(queued) });
        }

        let (username, vpath, size) = if let (Some(tok), Some(idx)) = (
            body.get("token").and_then(|v| v.as_u64()),
            body.get("index").and_then(|v| v.as_u64()),
        ) {
            let g = self.lock_inner();
            let Some(item) = g
                .searches
                .get(&(tok as u32))
                .and_then(|s| s.results.get(idx as usize))
            else {
                return json!({ "ok": false, "message": "Search result index out of range." });
            };
            (item.username.clone(), item.file_path.clone(), item.size)
        } else {
            let u = body
                .get("username")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let vp = body
                .get("virtual_path")
                .or_else(|| body.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let sz = body.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            if u.is_empty() || vp.is_empty() {
                return json!({ "ok": false, "message": "Missing download parameters." });
            }
            (u, vp, sz)
        };

        match self.enqueue_one(&username, &vpath, size) {
            Ok(id) => json!({ "ok": true, "queued": true, "id": id, "data": { "id": id } }),
            Err(e) => json!({ "ok": false, "message": e }),
        }
    }

    fn enqueue_one(
        self: &Arc<Self>,
        username: &str,
        virtual_path: &str,
        size: u64,
    ) -> Result<String, String> {
        let leaf = virtual_path
            .replace('\\', "/")
            .split('/')
            .last()
            .unwrap_or("track.audio")
            .to_string();
        let safe_name = sanitize_download_filename(&leaf);
        let id = format!("{username}:{virtual_path}");

        let (attempt_id, dl_dir) = {
            let mut g = self.lock_inner();
            if !g.connected {
                return Err("Soulseek is disconnected.".to_string());
            }
            let _ = fs::create_dir_all(&g.downloads_dir);
            g.next_attempt_id += 1;
            let aid = g.next_attempt_id;
            let final_path = unique_dest_path(&g.downloads_dir, &safe_name);
            if final_path.parent() != Some(g.downloads_dir.as_path()) {
                return Err("Unsafe destination filename.".to_string());
            }
            let part_path = PathBuf::from(format!("{}.part", final_path.to_string_lossy()));
            if let Some(existing) = g.downloads.iter_mut().find(|d| d.id == id) {
                existing.user_paused = false;
                existing.user_cancelled = false;
                existing.transfer_token = None;
                existing.status = "Queued".to_string();
                existing.active_attempt = aid;
            } else {
                g.downloads.push(DownloadItem {
                    id: id.clone(),
                    username: username.to_string(),
                    virtual_path: virtual_path.to_string(),
                    filename: safe_name,
                    size,
                    bytes_downloaded: 0,
                    speed: 0,
                    status: "Queued".to_string(),
                    queue_position: 0,
                    is_finished: false,
                    user_paused: false,
                    user_cancelled: false,
                    local_file: final_path.to_string_lossy().into_owned(),
                    part_file: part_path.to_string_lossy().into_owned(),
                    transfer_token: None,
                    active_attempt: aid,
                    active_stream: false,
                });
            }
            (aid, g.downloads_dir.clone())
        };
        let _ = fs::create_dir_all(&dl_dir);

        let me = Arc::clone(self);
        let u = username.to_string();
        let vp = virtual_path.to_string();
        std::thread::spawn(move || {
            me.send_queue_upload(&u, &vp, attempt_id);
        });
        Ok(id)
    }

    fn send_queue_upload(self: &Arc<Self>, username: &str, virtual_path: &str, attempt_id: u64) {
        if let Some(peer) = self.ensure_peer_connection(username) {
            let _ = peer.send_frame(&build_str_msg(43, virtual_path));
        } else {
            let mut g = self.lock_inner();
            if let Some(d) = g
                .downloads
                .iter_mut()
                .find(|d| d.active_attempt == attempt_id)
            {
                if !d.is_finished && !d.user_cancelled && !d.user_paused {
                    d.status = "Error: peer unreachable".to_string();
                }
            }
        }
    }

    fn ensure_peer_connection(self: &Arc<Self>, username: &str) -> Option<PeerConn> {
        {
            let g = self.lock_inner();
            if let Some(p) = g.peers.get(username) {
                return Some(p.clone());
            }
        }
        let gen = self.lock_inner().generation;
        let _ = self.send_server(gen, &build_str_msg(3, username));

        let addr = {
            let mut g = self.lock_inner();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !g.peer_addrs.contains_key(username) {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    break;
                }
                let (ng, _) = self
                    .addr_cv
                    .wait_timeout(g, rem)
                    .unwrap_or_else(|e| e.into_inner());
                g = ng;
            }
            g.peer_addrs.get(username).copied()
        };

        if let Some((ip, port)) = addr {
            if let Some(p) = self.dial_direct_peer(username, ip, port, gen) {
                return Some(p);
            }
        }

        let tok: [u8; 4] = rand::thread_rng().gen();
        {
            let mut g = self.lock_inner();
            g.pending_indirect
                .retain(|_, (_, _, created)| created.elapsed() < Duration::from_secs(30));
            g.pending_indirect
                .insert(tok, (username.to_string(), gen, Instant::now()));
        }
        let tok_u32 = u32::from_le_bytes(tok);
        let _ = self.send_server(gen, &build_connect_to_peer(tok_u32, username, "P"));

        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(120));
            let g = self.lock_inner();
            if g.generation != gen || !g.connected {
                break;
            }
            if let Some(p) = g.peers.get(username) {
                return Some(p.clone());
            }
        }
        self.lock_inner().pending_indirect.remove(&tok);
        None
    }

    fn dial_direct_peer(
        self: &Arc<Self>,
        username: &str,
        ip: Ipv4Addr,
        port: u16,
        generation: u64,
    ) -> Option<PeerConn> {
        let (our_user, allow_lo) = {
            let g = self.lock_inner();
            (g.username.clone(), g.allow_loopback_for_test)
        };
        if !is_permitted_peer_ip(ip, port, allow_lo) {
            return None;
        }
        let sa = SocketAddr::V4(SocketAddrV4::new(ip, port));
        let mut sock = TcpStream::connect_timeout(&sa, Duration::from_secs(5)).ok()?;
        let _ = sock.set_nodelay(true);
        let _ = sock.set_read_timeout(Some(Duration::from_secs(30)));
        let pkt = build_peer_init_frame(&our_user, "P", [0; 4]);
        sock.write_all(&pkt).ok()?;
        sock.flush().ok()?;
        let reader = sock.try_clone().ok()?;
        let conn = PeerConn {
            writer: Arc::new(Mutex::new(sock)),
        };
        self.lock_inner()
            .peers
            .insert(username.to_string(), conn.clone());
        let me = Arc::clone(self);
        let uname = username.to_string();
        let conn_clone = conn.clone();
        std::thread::spawn(move || me.peer_read_loop(uname, conn_clone, reader, generation));
        Some(conn)
    }

    fn pierce_peer_p(
        self: &Arc<Self>,
        username: String,
        ip: Ipv4Addr,
        port: u16,
        tok: [u8; 4],
        generation: u64,
    ) {
        let sa = SocketAddr::V4(SocketAddrV4::new(ip, port));
        let Ok(mut sock) = TcpStream::connect_timeout(&sa, Duration::from_secs(6)) else {
            return;
        };
        let _ = sock.set_nodelay(true);
        let _ = sock.set_read_timeout(Some(Duration::from_secs(30)));
        if sock.write_all(&build_pierce_firewall_frame(tok)).is_err() {
            return;
        }
        let Ok(reader) = sock.try_clone() else { return };
        let conn = PeerConn {
            writer: Arc::new(Mutex::new(sock)),
        };
        self.lock_inner()
            .peers
            .insert(username.clone(), conn.clone());
        self.peer_read_loop(username, conn, reader, generation);
    }

    fn pierce_peer_f(
        self: &Arc<Self>,
        username: String,
        ip: Ipv4Addr,
        port: u16,
        tok: [u8; 4],
        generation: u64,
    ) {
        let sa = SocketAddr::V4(SocketAddrV4::new(ip, port));
        let Ok(mut sock) = TcpStream::connect_timeout(&sa, Duration::from_secs(10)) else {
            return;
        };
        let _ = sock.set_nodelay(true);
        let _ = sock.set_read_timeout(Some(Duration::from_secs(20)));
        if sock.write_all(&build_pierce_firewall_frame(tok)).is_err() {
            return;
        }
        let mut transfer_tok = [0u8; 4];
        if sock.read_exact(&mut transfer_tok).is_err() {
            return;
        }
        self.receive_file_stream(sock, &username, transfer_tok, generation);
    }

    fn handle_incoming_socket(self: &Arc<Self>, mut sock: TcpStream) {
        let _ = sock.set_read_timeout(Some(Duration::from_secs(15)));
        let mut len_buf = [0u8; 4];
        if sock.read_exact(&mut len_buf).is_err() {
            return;
        }
        let len = u32::from_le_bytes(len_buf) as usize;
        if !(1..=1024).contains(&len) {
            return;
        }
        let mut payload = vec![0u8; len];
        if sock.read_exact(&mut payload).is_err() {
            return;
        }
        let mut pos = 0usize;
        let Some(init_code) = read_u8(&payload, &mut pos) else {
            return;
        };
        if init_code == 0 {
            let Some(tok) = read_token4(&payload, &mut pos) else {
                return;
            };
            let entry = {
                let mut g = self.lock_inner();
                g.pending_indirect
                    .retain(|_, (_, _, created)| created.elapsed() < Duration::from_secs(30));
                g.pending_indirect.remove(&tok)
            };
            if let Some((user, generation, _)) = entry {
                let cur_gen = {
                    let g = self.lock_inner();
                    if g.generation != generation || !g.connected {
                        return;
                    }
                    g.generation
                };
                let _ = sock.set_read_timeout(Some(Duration::from_secs(30)));
                let Ok(reader) = sock.try_clone() else { return };
                let conn = PeerConn {
                    writer: Arc::new(Mutex::new(sock)),
                };
                self.lock_inner()
                    .peers
                    .insert(user.clone(), conn.clone());
                self.peer_read_loop(user, conn, reader, cur_gen);
            }
        } else if init_code == 1 {
            let (Some(user), Some(ptype)) =
                (read_str(&payload, &mut pos), read_str(&payload, &mut pos))
            else {
                return;
            };
            if !valid_peer_user(&user) {
                return;
            }
            let generation = {
                let g = self.lock_inner();
                if !g.connected {
                    return;
                }
                g.generation
            };
            if ptype.eq_ignore_ascii_case("P") {
                let _ = sock.set_read_timeout(Some(Duration::from_secs(30)));
                let Ok(reader) = sock.try_clone() else { return };
                let conn = PeerConn {
                    writer: Arc::new(Mutex::new(sock)),
                };
                self.lock_inner()
                    .peers
                    .insert(user.clone(), conn.clone());
                self.peer_read_loop(user, conn, reader, generation);
            } else if ptype.eq_ignore_ascii_case("F") {
                let _ = sock.set_read_timeout(Some(Duration::from_secs(20)));
                let mut transfer_tok = [0u8; 4];
                if sock.read_exact(&mut transfer_tok).is_err() {
                    return;
                }
                self.receive_file_stream(sock, &user, transfer_tok, generation);
            }
        }
    }

    fn peer_read_loop(
        self: &Arc<Self>,
        username: String,
        conn: PeerConn,
        mut reader: TcpStream,
        generation: u64,
    ) {
        let mut len_buf = [0u8; 4];
        loop {
            if reader.read_exact(&mut len_buf).is_err() {
                break;
            }
            let len = u32::from_le_bytes(len_buf) as usize;
            if !(4..=8 * 1024 * 1024).contains(&len) {
                break;
            }
            let mut payload = vec![0u8; len];
            if reader.read_exact(&mut payload).is_err() {
                break;
            }
            {
                let g = self.lock_inner();
                if g.generation != generation || !g.connected {
                    break;
                }
            }
            let mut pos = 0usize;
            let code = read_u32(&payload, &mut pos).unwrap_or(0);
            match code {
                9 => {
                    if let Some(decompressed) = inflate_zlib(&payload[4..]) {
                        self.parse_file_search_result(&username, &decompressed);
                    }
                }
                15 => {
                    let mut pkt = Vec::with_capacity(28);
                    pkt.extend_from_slice(&16u32.to_le_bytes());
                    push_str(&mut pkt, "CachyMusic");
                    pkt.push(0);
                    pkt.extend_from_slice(&0u32.to_le_bytes());
                    pkt.extend_from_slice(&0u32.to_le_bytes());
                    pkt.push(0);
                    let _ = conn.send_frame(&pkt);
                }
                40 => {
                    if let (Some(dir), Some(tok), Some(file)) = (
                        read_u32(&payload, &mut pos),
                        read_token4(&payload, &mut pos),
                        read_str(&payload, &mut pos),
                    ) {
                        if dir == 1 {
                            let reported_size = read_u64(&payload, &mut pos).unwrap_or(0);
                            let id = format!("{username}:{file}");
                            let should_accept = {
                                let mut g = self.lock_inner();
                                if let Some(d) = g.downloads.iter_mut().find(|d| {
                                    d.id == id
                                        && !d.user_cancelled
                                        && !d.user_paused
                                        && !d.active_stream
                                        && (d.size == 0 || reported_size == d.size)
                                }) {
                                    d.size = reported_size.max(d.size);
                                    d.transfer_token = Some(tok);
                                    d.status = "Connecting".to_string();
                                    true
                                } else {
                                    false
                                }
                            };
                            if should_accept {
                                let mut resp = Vec::with_capacity(9);
                                resp.extend_from_slice(&41u32.to_le_bytes());
                                resp.extend_from_slice(&tok);
                                resp.push(1);
                                let _ = conn.send_frame(&resp);
                            }
                        }
                    }
                }
                44 => {
                    if let (Some(file), Some(place)) =
                        (read_str(&payload, &mut pos), read_u32(&payload, &mut pos))
                    {
                        let id = format!("{username}:{file}");
                        let mut g = self.lock_inner();
                        if let Some(d) = g
                            .downloads
                            .iter_mut()
                            .find(|d| d.id == id && !d.is_finished)
                        {
                            d.queue_position = place;
                            d.status = "Queued".to_string();
                        }
                    }
                }
                50 => {
                    if let (Some(file), Some(reason)) =
                        (read_str(&payload, &mut pos), read_str(&payload, &mut pos))
                    {
                        let id = format!("{username}:{file}");
                        let mut g = self.lock_inner();
                        if let Some(d) = g
                            .downloads
                            .iter_mut()
                            .find(|d| d.id == id && !d.is_finished)
                        {
                            d.transfer_token = None;
                            d.status = format!("Denied: {reason}");
                        }
                    }
                }
                _ => {}
            }
        }
        let mut g = self.lock_inner();
        if let Some(existing) = g.peers.get(&username) {
            if Arc::ptr_eq(&existing.writer, &conn.writer) {
                g.peers.remove(&username);
            }
        }
    }

    pub fn parse_file_search_result(&self, sender: &str, data: &[u8]) {
        let mut pos = 0usize;
        let Some(user) = read_str(data, &mut pos) else {
            return;
        };
        if !user.eq_ignore_ascii_case(sender) || !valid_peer_user(&user) {
            return;
        }
        let (Some(token), Some(nb_files)) =
            (read_u32(data, &mut pos), read_u32(data, &mut pos))
        else {
            return;
        };
        if nb_files == 0 || nb_files > 10000 {
            return;
        }

        let mut batch = Vec::new();
        for _ in 0..nb_files {
            if read_u8(data, &mut pos).is_none() {
                break;
            }
            let Some(file_path) = read_str(data, &mut pos) else {
                break;
            };
            let Some(mut size) = read_u64(data, &mut pos) else {
                break;
            };
            if (size >> 32) == 0xFFFFFFFF {
                size &= 0xFFFFFFFF;
            }
            let Some(ext_raw) = read_str(data, &mut pos) else {
                break;
            };
            let Some(nb_attr) = read_u32(data, &mut pos) else {
                break;
            };
            if nb_attr > 64 {
                break;
            }
            let mut attrs = HashMap::new();
            for _ in 0..nb_attr {
                if let (Some(k), Some(v)) = (read_u32(data, &mut pos), read_u32(data, &mut pos)) {
                    attrs.insert(k, v);
                } else {
                    break;
                }
            }

            let norm = file_path.replace('\\', "/");
            let parts: Vec<&str> = norm.split('/').collect();
            let filename = parts.last().copied().unwrap_or(&file_path).to_string();
            let resolved_ext = Path::new(&filename)
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_else(|| ext_raw.to_ascii_lowercase());
            if size == 0
                || size > MAX_SLSK_FILE_BYTES
                || file_path.len() > 4096
                || !AUDIO_EXTS.contains(&resolved_ext.as_str())
            {
                continue;
            }
            let is_lossless = matches!(
                resolved_ext.as_str(),
                "flac" | "wav" | "alac" | "aiff" | "aif" | "ape" | "wv" | "dsf" | "dff"
            );
            let duration = attrs.get(&1).copied();
            let mut bitrate = attrs.get(&0).copied().filter(|&b| b > 0);
            let mut bitrate_source = if bitrate.is_some() {
                "reported"
            } else {
                "unknown"
            };
            if bitrate.is_none() {
                if let Some(dur) = duration.filter(|&d| d > 0) {
                    let est = (size.saturating_mul(8) / ((dur as u64).saturating_mul(1000))) as u32;
                    if (32..=9216).contains(&est) {
                        bitrate = Some(est);
                        bitrate_source = "estimated";
                    }
                }
            }
            let sample_rate = attrs.get(&4).or_else(|| attrs.get(&3)).copied();
            let bit_depth = attrs.get(&5).and_then(|&b| u8::try_from(b).ok());
            let artist_guess = if parts.len() >= 3 {
                parts[parts.len() - 3]
            } else if parts.len() >= 2 {
                parts[parts.len() - 2]
            } else {
                ""
            };
            let album_guess = if parts.len() >= 2 {
                parts[parts.len() - 2]
            } else {
                ""
            };

            batch.push(SlskSearchResult {
                index: 0,
                username: sender.to_string(),
                file_path,
                filename,
                extension: resolved_ext.to_ascii_uppercase(),
                size,
                size_formatted: format_filesize(size),
                free_slots: false,
                queue_position: 0,
                speed: 0,
                speed_formatted: "0 B/s".to_string(),
                bitrate,
                bitrate_source: bitrate_source.to_string(),
                duration,
                sample_rate,
                bit_depth,
                artist_guess: artist_guess.to_string(),
                album_guess: album_guess.to_string(),
                is_lossless,
                is_high_bitrate: is_lossless || matches!(bitrate, Some(b) if b >= 320),
            });
        }

        let free_slots = read_u8(data, &mut pos).unwrap_or(0) != 0;
        let speed = read_u32(data, &mut pos).unwrap_or(0) as u64;
        let queue_pos = read_u32(data, &mut pos).unwrap_or(0);
        let speed_fmt = format!("{}/s", format_filesize(speed));
        for item in &mut batch {
            item.free_slots = free_slots;
            item.speed = speed;
            item.speed_formatted = speed_fmt.clone();
            item.queue_position = queue_pos;
        }

        let mut g = self.lock_inner();
        if let Some(sess) = g.searches.get_mut(&token) {
            for item in batch {
                if sess.results.len() >= MAX_RESULTS_PER_SEARCH {
                    break;
                }
                sess.results.push(item);
            }
        }
    }

    fn receive_file_stream(
        &self,
        mut sock: TcpStream,
        username: &str,
        tok: [u8; 4],
        generation: u64,
    ) {
        let (id, part_path, final_path, total_size, attempt_id) = {
            let mut g = self.lock_inner();
            if g.generation != generation || !g.connected {
                return;
            }
            let Some(d) = g.downloads.iter_mut().find(|d| {
                d.username == username
                    && d.transfer_token == Some(tok)
                    && !d.user_cancelled
                    && !d.user_paused
                    && !d.active_stream
            }) else {
                return;
            };
            // Consume single-use token atomically so duplicate "F" sockets cannot collide
            d.transfer_token = None;
            d.active_stream = true;
            d.status = "Downloading".to_string();
            (
                d.id.clone(),
                PathBuf::from(&d.part_file),
                PathBuf::from(&d.local_file),
                d.size,
                d.active_attempt,
            )
        };

        struct StreamActiveGuard<'a>(&'a SoulseekEngine, &'a str, u64);
        impl<'a> Drop for StreamActiveGuard<'a> {
            fn drop(&mut self) {
                let mut g = self.0.lock_inner();
                if let Some(d) = g
                    .downloads
                    .iter_mut()
                    .find(|d| d.id == self.1 && d.active_attempt == self.2)
                {
                    d.active_stream = false;
                }
            }
        }
        let _active_guard = StreamActiveGuard(self, &id, attempt_id);

        let existing_len = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
        let offset = if total_size > 0 && existing_len < total_size {
            existing_len
        } else {
            0
        };
        if sock.write_all(&offset.to_le_bytes()).is_err() {
            return;
        }
        let Ok(mut file) = OpenOptions::new().create(true).write(true).open(&part_path) else {
            return;
        };
        if file.set_len(offset).is_err() || file.seek(SeekFrom::Start(offset)).is_err() {
            return;
        }

        let mut downloaded = offset;
        let mut buf = vec![0u8; 64 * 1024];
        let start = Instant::now();
        let _ = sock.set_read_timeout(Some(Duration::from_secs(30)));
        let mut saw_clean_eof = false;

        while total_size == 0 || downloaded < total_size {
            {
                let g = self.lock_inner();
                let active = g.connected
                    && g.generation == generation
                    && g.downloads.iter().any(|d| {
                        d.id == id
                            && d.active_attempt == attempt_id
                            && !d.user_paused
                            && !d.user_cancelled
                    });
                if !active {
                    return;
                }
            }
            let remaining = if total_size > 0 {
                ((total_size - downloaded) as usize).min(buf.len())
            } else {
                buf.len()
            };
            match sock.read(&mut buf[..remaining]) {
                Ok(0) => {
                    saw_clean_eof = true;
                    break;
                }
                Ok(n) => {
                    if file.write_all(&buf[..n]).is_err() {
                        break;
                    }
                    downloaded += n as u64;
                    let secs = start.elapsed().as_secs_f64().max(0.1);
                    let speed = ((downloaded - offset) as f64 / secs) as u64;
                    let mut g = self.lock_inner();
                    if let Some(d) = g.downloads.iter_mut().find(|d| d.id == id) {
                        d.bytes_downloaded = downloaded;
                        d.speed = speed;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = file.sync_all();
        drop(file);

        let complete =
            (total_size > 0 && downloaded >= total_size) || (total_size == 0 && saw_clean_eof && downloaded > 0);
        if complete && fs::rename(&part_path, &final_path).is_ok() {
            let mut g = self.lock_inner();
            if let Some(d) = g.downloads.iter_mut().find(|d| d.id == id) {
                d.bytes_downloaded = downloaded;
                if d.size == 0 {
                    d.size = downloaded;
                }
                d.speed = 0;
                d.status = "Finished".to_string();
                d.is_finished = true;
            }
        } else {
            let mut g = self.lock_inner();
            if let Some(d) = g
                .downloads
                .iter_mut()
                .find(|d| d.id == id && !d.user_paused && !d.user_cancelled)
            {
                d.status = "Paused".to_string();
            }
        }
    }

    fn resolve_download_id(body: &Value) -> String {
        if let Some(id) = body.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            return id.to_string();
        }
        let u = body.get("username").and_then(|v| v.as_str()).unwrap_or("");
        let vp = body
            .get("virtual_path")
            .or_else(|| body.get("filePath"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !u.is_empty() && !vp.is_empty() {
            format!("{u}:{vp}")
        } else {
            String::new()
        }
    }

    fn action_pause_download(&self, body: &Value) -> Value {
        let id = Self::resolve_download_id(body);
        let mut g = self.lock_inner();
        if let Some(d) = g.downloads.iter_mut().find(|d| d.id == id) {
            d.user_paused = true;
            d.status = "Paused".to_string();
            return json!({ "ok": true });
        }
        json!({ "ok": false, "error": "Download not found" })
    }

    fn action_resume_download(self: &Arc<Self>, body: &Value) -> Value {
        let id = Self::resolve_download_id(body);
        let target = {
            let mut g = self.lock_inner();
            if !g.connected {
                return json!({ "ok": false, "error": "Soulseek is disconnected." });
            }
            g.next_attempt_id += 1;
            let aid = g.next_attempt_id;
            g.downloads
                .iter_mut()
                .find(|d| d.id == id && !d.is_finished)
                .map(|d| {
                    d.user_paused = false;
                    d.user_cancelled = false;
                    d.transfer_token = None;
                    d.status = "Queued".to_string();
                    d.active_attempt = aid;
                    (d.username.clone(), d.virtual_path.clone(), aid)
                })
        };
        if let Some((u, vp, aid)) = target {
            let me = Arc::clone(self);
            std::thread::spawn(move || me.send_queue_upload(&u, &vp, aid));
            json!({ "ok": true })
        } else {
            json!({ "ok": false, "error": "Download not resumable" })
        }
    }

    fn action_cancel_download(&self, body: &Value) -> Value {
        let id = Self::resolve_download_id(body);
        let mut g = self.lock_inner();
        if let Some(pos) = g.downloads.iter().position(|d| d.id == id) {
            if g.downloads[pos].is_finished || g.downloads[pos].user_cancelled {
                g.downloads.remove(pos);
                return json!({ "ok": true, "removed": true });
            }
            g.downloads[pos].user_cancelled = true;
            g.downloads[pos].status = "Cancelled".to_string();
            let part_file = g.downloads[pos].part_file.clone();
            let _ = fs::remove_file(&part_file);
            return json!({ "ok": true });
        }
        json!({ "ok": false, "error": "Download not found" })
    }

    fn action_clear_download(&self, body: &Value) -> Value {
        let id = Self::resolve_download_id(body);
        let mut g = self.lock_inner();
        g.downloads.retain(|d| d.id != id);
        json!({ "ok": true })
    }

    fn action_pause_all(&self) -> Value {
        let mut g = self.lock_inner();
        for d in &mut g.downloads {
            if !d.is_finished {
                d.user_paused = true;
                d.status = "Paused".to_string();
            }
        }
        json!({ "ok": true })
    }

    fn action_resume_all(self: &Arc<Self>) -> Value {
        let todo: Vec<(String, String, u64)> = {
            let mut g = self.lock_inner();
            if !g.connected {
                return json!({ "ok": false, "error": "Soulseek is disconnected." });
            }
            let mut out = Vec::new();
            let mut aid = g.next_attempt_id;
            for d in &mut g.downloads {
                if !d.is_finished && !d.user_cancelled && d.user_paused {
                    aid += 1;
                    d.user_paused = false;
                    d.transfer_token = None;
                    d.status = "Queued".to_string();
                    d.active_attempt = aid;
                    out.push((d.username.clone(), d.virtual_path.clone(), aid));
                }
            }
            g.next_attempt_id = aid;
            out
        };
        for (u, vp, aid) in todo {
            let me = Arc::clone(self);
            std::thread::spawn(move || me.send_queue_upload(&u, &vp, aid));
        }
        json!({ "ok": true })
    }

    fn action_transfers(&self, auto_index: bool) -> Value {
        let snapshot = {
            let g = self.lock_inner();
            g.downloads.clone()
        };
        let mut items = Vec::with_capacity(snapshot.len());
        for d in snapshot {
            let local_exists = Path::new(&d.local_file).is_file();
            let part_exists = Path::new(&d.part_file).is_file();
            if auto_index
                && d.is_finished
                && local_exists
                && has_audio_extension(Path::new(&d.local_file))
            {
                let already = self
                    .app_state
                    .lock_library()
                    .path_to_tid
                    .contains_key(&d.local_file);
                if !already {
                    let _ = import_single_track(
                        &self.app_state,
                        &self.artwork,
                        Path::new(&d.local_file),
                    );
                }
            }
            let progress = if d.size > 0 {
                ((d.bytes_downloaded as f64 / d.size as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            items.push(json!({
                "id": d.id,
                "username": d.username,
                "virtualPath": d.virtual_path,
                "filename": d.filename,
                "size": d.size,
                "sizeFormatted": format_filesize(d.size),
                "speed": d.speed,
                "speedFormatted": format!("{}/s", format_filesize(d.speed)),
                "status": d.status,
                "progress": progress,
                "queuePosition": d.queue_position,
                "isFinished": d.is_finished,
                "localFile": d.local_file,
                "partFile": d.part_file,
                "partExists": part_exists,
                "bytesDownloaded": d.bytes_downloaded,
                "fileExists": local_exists
            }));
        }
        json!({ "ok": true, "count": items.len(), "items": items })
    }

    fn action_import_track(&self, body: &Value) -> Value {
        let raw_path = body
            .get("file")
            .or_else(|| body.get("localFile"))
            .or_else(|| body.get("path"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if raw_path.is_empty() {
            return json!({ "ok": false, "message": "Missing file path." });
        }
        let dl_root = self.lock_inner().downloads_dir.clone();
        let Ok(canon_root) = fs::canonicalize(&dl_root) else {
            return json!({ "ok": false, "message": "Downloads directory unavailable." });
        };
        let Ok(canon_file) = fs::canonicalize(raw_path) else {
            return json!({ "ok": false, "message": "Downloaded file missing." });
        };
        if !canon_file.starts_with(&canon_root) {
            return json!({ "ok": false, "message": "File outside downloads directory." });
        }
        match import_single_track(&self.app_state, &self.artwork, &canon_file) {
            Ok(track) => json!({ "ok": true, "track": track }),
            Err(e) => json!({ "ok": false, "message": e }),
        }
    }
}

pub fn sanitize_download_filename(raw: &str) -> String {
    let mut cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
            {
                '_'
            } else {
                c
            }
        })
        .take(180)
        .collect();
    while cleaned.ends_with(['.', ' ']) {
        cleaned.pop();
    }
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return "track.audio".to_string();
    }
    let stem_upper = Path::new(&cleaned)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_uppercase();
    if matches!(
        stem_upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        return format!("_{cleaned}");
    }
    cleaned
}

fn default_downloads_dir(state: &AppState) -> PathBuf {
    state.data_dir.join("Downloads")
}

fn safe_writable_dir(p: &Path) -> Option<PathBuf> {
    if p.as_os_str().is_empty() {
        return None;
    }
    fs::create_dir_all(p).ok()?;
    let meta = fs::symlink_metadata(p).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    fs::canonicalize(p).ok()
}

fn unique_dest_path(dir: &Path, filename: &str) -> PathBuf {
    let base = Path::new(filename);
    let cand = dir.join(base);
    if !cand.exists() {
        return cand;
    }
    let stem = base.file_stem().and_then(|s| s.to_str()).unwrap_or("track");
    let ext = base.extension().and_then(|s| s.to_str()).unwrap_or("");
    for i in 1..=1000 {
        let name = if ext.is_empty() {
            format!("{stem}_{i}")
        } else {
            format!("{stem}_{i}.{ext}")
        };
        let p = dir.join(name);
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{stem}_new"))
}

pub fn is_permitted_peer_ip(ip: Ipv4Addr, port: u16, allow_loopback: bool) -> bool {
    if port == 0 {
        return false;
    }
    let [a, b, c, _] = ip.octets();
    if allow_loopback && a == 127 {
        return true;
    }
    !(a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && (b == 168 || (b == 0 && (c == 0 || c == 2)) || (b == 88 && c == 99)))
        || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
        || (a == 203 && b == 0 && c == 113))
}

fn valid_peer_user(u: &str) -> bool {
    !u.is_empty() && u.len() <= 128 && !u.contains('\0')
}

fn push_str(buf: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    buf.extend_from_slice(bytes);
}

fn frame_with_payload(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    out
}

pub fn build_login_packet(username: &str, password: &str) -> Vec<u8> {
    let mut hasher = Md5::new();
    hasher.update(username.as_bytes());
    hasher.update(password.as_bytes());
    let digest = hasher.finalize();
    let hex_hash: String = digest.iter().map(|b| format!("{b:02x}")).collect();

    let mut body = Vec::with_capacity(64 + username.len() + password.len());
    body.extend_from_slice(&1u32.to_le_bytes());
    push_str(&mut body, username);
    push_str(&mut body, password);
    body.extend_from_slice(&160u32.to_le_bytes());
    push_str(&mut body, &hex_hash);
    body.extend_from_slice(&17u32.to_le_bytes());
    frame_with_payload(&body)
}

fn build_u32_msg(code: u32, val: u32) -> Vec<u8> {
    let mut body = Vec::with_capacity(8);
    body.extend_from_slice(&code.to_le_bytes());
    body.extend_from_slice(&val.to_le_bytes());
    frame_with_payload(&body)
}

fn build_two_u32_msg(code: u32, a: u32, b: u32) -> Vec<u8> {
    let mut body = Vec::with_capacity(12);
    body.extend_from_slice(&code.to_le_bytes());
    body.extend_from_slice(&a.to_le_bytes());
    body.extend_from_slice(&b.to_le_bytes());
    frame_with_payload(&body)
}

fn build_u8_msg(code: u32, v: u8) -> Vec<u8> {
    let mut body = Vec::with_capacity(5);
    body.extend_from_slice(&code.to_le_bytes());
    body.push(v);
    frame_with_payload(&body)
}

fn build_str_msg(code: u32, s: &str) -> Vec<u8> {
    let mut body = Vec::with_capacity(8 + s.len());
    body.extend_from_slice(&code.to_le_bytes());
    push_str(&mut body, s);
    frame_with_payload(&body)
}

fn build_file_search_packet(token: u32, query: &str) -> Vec<u8> {
    let mut body = Vec::with_capacity(16 + query.len());
    body.extend_from_slice(&26u32.to_le_bytes());
    body.extend_from_slice(&token.to_le_bytes());
    push_str(&mut body, query);
    frame_with_payload(&body)
}

fn build_connect_to_peer(token: u32, user: &str, ptype: &str) -> Vec<u8> {
    let mut body = Vec::with_capacity(16 + user.len() + ptype.len());
    body.extend_from_slice(&18u32.to_le_bytes());
    body.extend_from_slice(&token.to_le_bytes());
    push_str(&mut body, user);
    push_str(&mut body, ptype);
    frame_with_payload(&body)
}

fn build_peer_init_frame(user: &str, ptype: &str, token: [u8; 4]) -> Vec<u8> {
    let mut body = Vec::with_capacity(16 + user.len() + ptype.len());
    body.push(1);
    push_str(&mut body, user);
    push_str(&mut body, ptype);
    body.extend_from_slice(&token);
    frame_with_payload(&body)
}

fn build_pierce_firewall_frame(token: [u8; 4]) -> Vec<u8> {
    let mut body = Vec::with_capacity(5);
    body.push(0);
    body.extend_from_slice(&token);
    frame_with_payload(&body)
}

fn read_u8(buf: &[u8], pos: &mut usize) -> Option<u8> {
    let b = *buf.get(*pos)?;
    *pos += 1;
    Some(b)
}

fn read_u32(buf: &[u8], pos: &mut usize) -> Option<u32> {
    let slice = buf.get(*pos..*pos + 4)?;
    *pos += 4;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u64(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let slice = buf.get(*pos..*pos + 8)?;
    *pos += 8;
    Some(u64::from_le_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

fn read_token4(buf: &[u8], pos: &mut usize) -> Option<[u8; 4]> {
    let s = buf.get(*pos..*pos + 4)?;
    *pos += 4;
    Some([s[0], s[1], s[2], s[3]])
}

fn read_ip_port(buf: &[u8], pos: &mut usize) -> Option<(Ipv4Addr, u16)> {
    let raw = read_token4(buf, pos)?;
    let port = read_u32(buf, pos)? as u16;
    Some((Ipv4Addr::new(raw[3], raw[2], raw[1], raw[0]), port))
}

fn read_str(buf: &[u8], pos: &mut usize) -> Option<String> {
    let len = read_u32(buf, pos)? as usize;
    if len > 1_048_576 {
        return None;
    }
    let slice = buf.get(*pos..*pos + len)?;
    *pos += len;
    Some(String::from_utf8_lossy(slice).into_owned())
}

pub fn inflate_zlib(compressed: &[u8]) -> Option<Vec<u8>> {
    let mut dec = ZlibDecoder::new(compressed).take((MAX_ZLIB_BYTES + 1) as u64);
    let mut out = Vec::new();
    dec.read_to_end(&mut out).ok()?;
    if out.len() > MAX_ZLIB_BYTES {
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;

    #[test]
    fn rejects_private_and_loopback_peer_ips_by_default() {
        assert!(!is_permitted_peer_ip(Ipv4Addr::new(127, 0, 0, 1), 2234, false));
        assert!(!is_permitted_peer_ip(Ipv4Addr::new(10, 0, 0, 5), 2234, false));
        assert!(!is_permitted_peer_ip(Ipv4Addr::new(192, 168, 1, 20), 2234, false));
        assert!(!is_permitted_peer_ip(Ipv4Addr::new(172, 16, 0, 1), 2234, false));
        assert!(!is_permitted_peer_ip(Ipv4Addr::new(169, 254, 1, 1), 2234, false));
        assert!(is_permitted_peer_ip(Ipv4Addr::new(8, 8, 8, 8), 2234, false));
    }

    #[test]
    fn sanitizes_windows_reserved_and_illegal_filenames_and_blocks_zlib_bombs() {
        assert_eq!(sanitize_download_filename("01 <Bad?:Track>.. "), "01 _Bad__Track_");
        assert_eq!(sanitize_download_filename("CON.flac"), "_CON.flac");
        assert_eq!(sanitize_download_filename("NUL"), "_NUL");
        assert_eq!(sanitize_download_filename("..."), "track.audio");

        // 17 MB compressible payload (> 16 MB limit) must be rejected by inflate_zlib
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::best());
        enc.write_all(&vec![0u8; 17 * 1024 * 1024]).unwrap();
        let bomb = enc.finish().unwrap();
        assert!(inflate_zlib(&bomb).is_none());
    }

    #[test]
    fn connects_mock_server_and_parses_compressed_search_results_with_legacy_size_mask() {
        let base = std::env::temp_dir().join(format!("cachy_slsk_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        let artwork = Arc::new(ArtworkEngine::new(&base.join("cache")));
        let engine = SoulseekEngine::new(state, artwork);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let srv_handle = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut len_buf = [0u8; 4];
            sock.read_exact(&mut len_buf).unwrap();
            let len = u32::from_le_bytes(len_buf) as usize;
            let mut login = vec![0u8; len];
            sock.read_exact(&mut login).unwrap();
            let mut p = 0;
            assert_eq!(read_u32(&login, &mut p), Some(1));
            assert_eq!(read_str(&login, &mut p).as_deref(), Some("tester"));

            let mut resp = Vec::new();
            resp.extend_from_slice(&1u32.to_le_bytes());
            resp.push(1);
            push_str(&mut resp, "Welcome mock");
            sock.write_all(&frame_with_payload(&resp)).unwrap();
            sock.flush().unwrap();
            std::thread::sleep(Duration::from_millis(200));
        });

        engine.connect_blocking("tester", "secret", Some(addr)).unwrap();
        let search_res = engine.action_search(&json!({ "query": "aphex twin" }));
        assert_eq!(search_res["ok"], Value::Bool(true));
        let token = search_res["token"].as_u64().unwrap() as u32;

        let mut search_body = Vec::new();
        push_str(&mut search_body, "peer_audio");
        search_body.extend_from_slice(&token.to_le_bytes());
        search_body.extend_from_slice(&1u32.to_le_bytes());
        search_body.push(1);
        push_str(&mut search_body, "Music\\Aphex Twin\\Selected Ambient Works\\01 Xtal.flac");
        // High 32 bits set to 0xFFFFFFFF (legacy bug in some clients)
        search_body.extend_from_slice(&0xFFFFFFFF_0280_DE80u64.to_le_bytes());
        push_str(&mut search_body, "flac");
        search_body.extend_from_slice(&3u32.to_le_bytes());
        search_body.extend_from_slice(&1u32.to_le_bytes());
        search_body.extend_from_slice(&294u32.to_le_bytes());
        search_body.extend_from_slice(&4u32.to_le_bytes());
        search_body.extend_from_slice(&44100u32.to_le_bytes());
        search_body.extend_from_slice(&5u32.to_le_bytes());
        search_body.extend_from_slice(&16u32.to_le_bytes());
        search_body.push(1);
        search_body.extend_from_slice(&512_000u32.to_le_bytes());
        search_body.extend_from_slice(&0u32.to_le_bytes());

        let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(&search_body).unwrap();
        let compressed = enc.finish().unwrap();
        let decomp = inflate_zlib(&compressed).unwrap();

        engine.parse_file_search_result("peer_audio", &decomp);
        let mut qp = HashMap::new();
        qp.insert("token".to_string(), token.to_string());
        let results = engine.action_results(&qp);
        assert_eq!(results["count"], Value::from(1));
        assert_eq!(results["items"][0]["isLossless"], Value::Bool(true));
        assert_eq!(results["items"][0]["size"], Value::from(0x0280_DE80u64));

        engine.disconnect();
        let _ = srv_handle.join();
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn status_reports_integrated_desktop_and_import_accepts_file_key() {
        let base = std::env::temp_dir().join(format!("cachy_slsk_status_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        let artwork = Arc::new(ArtworkEngine::new(&base.join("cache")));
        let engine = SoulseekEngine::new(state, artwork);
        assert!(!base.join("data/Downloads").exists());

        let st = engine.action_status();
        assert_eq!(st["ok"], Value::Bool(true));
        assert_eq!(st["daemon_running"], Value::Bool(true));
        assert_eq!(st["standalone"], Value::Bool(false));
        assert_eq!(st["daemon_type"], Value::String("embedded-native".to_string()));

        fs::create_dir_all(base.join("data/Downloads")).unwrap();
        let imp = engine.action_import_track(&json!({ "file": "/nonexistent_track.flac" }));
        assert_eq!(imp["ok"], Value::Bool(false));
        assert_eq!(imp["message"], Value::String("Downloaded file missing.".to_string()));

        {
            let mut g = engine.lock_inner();
            g.downloads.push(DownloadItem {
                id: "peer:test.flac".to_string(),
                username: "peer".to_string(),
                virtual_path: "test.flac".to_string(),
                filename: "test.flac".to_string(),
                size: 100,
                bytes_downloaded: 100,
                speed: 0,
                status: "Finished".to_string(),
                queue_position: 0,
                is_finished: true,
                user_paused: false,
                user_cancelled: false,
                local_file: String::new(),
                part_file: String::new(),
                transfer_token: None,
                active_attempt: 1,
                active_stream: false,
            });
        }
        let rm = engine.action_cancel_download(&json!({ "id": "peer:test.flac" }));
        assert_eq!(rm["ok"], Value::Bool(true));
        assert_eq!(rm["removed"], Value::Bool(true));
        assert!(engine.lock_inner().downloads.is_empty());

        let _ = fs::remove_dir_all(&base);
    }
}
