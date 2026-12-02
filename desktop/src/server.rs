use crate::artwork::ArtworkEngine;
use crate::assets::asset_with_headers;
use crate::audio_devices::{
    enumerate_audio_devices, hardware_volume_set, hardware_volume_status,
    hardware_volume_toggle_mute,
};
use crate::metadata::{edit_metadata, get_metadata, MetadataEditInput};
use crate::scanner::scan_directory;
use crate::soulseek::SoulseekEngine;
use crate::state::{now_unix_secs, AppState, PlaylistRecord, TrackRecord};
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};
use url::Url;

pub type FolderPickerFn = Arc<dyn Fn(Option<String>) -> Option<String> + Send + Sync>;

pub struct ServerContext {
    pub port: u16,
    pub state: Arc<AppState>,
    pub artwork: Arc<ArtworkEngine>,
    pub soulseek: Arc<SoulseekEngine>,
    pub folder_picker: FolderPickerFn,
}

struct PickerGuard<'a>(&'a std::sync::atomic::AtomicBool);
impl<'a> Drop for PickerGuard<'a> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn enable_listener_nodelay(listener: &std::net::TcpListener) {
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        extern "C" {
            fn setsockopt(
                socket: i32,
                level: i32,
                name: i32,
                value: *const std::ffi::c_void,
                option_len: u32,
            ) -> i32;
        }
        let val: i32 = 1;
        unsafe {
            let _ = setsockopt(
                listener.as_raw_fd(),
                6,
                1,
                (&val as *const i32).cast::<std::ffi::c_void>(),
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawSocket;
        #[link(name = "ws2_32")]
        extern "system" {
            fn setsockopt(
                s: usize,
                level: i32,
                optname: i32,
                optval: *const i8,
                optlen: i32,
            ) -> i32;
        }
        let val: i32 = 1;
        unsafe {
            let _ = setsockopt(
                listener.as_raw_socket() as usize,
                6,
                1,
                (&val as *const i32).cast::<i8>(),
                std::mem::size_of::<i32>() as i32,
            );
        }
    }
}

fn bind_loopback_server(addr: (&str, u16)) -> Option<(Server, u16)> {
    let listener = std::net::TcpListener::bind(addr).ok()?;
    enable_listener_nodelay(&listener);
    let port = listener.local_addr().ok()?.port();
    if port == 0 {
        return None;
    }
    let server = Server::from_listener(listener, None).ok()?;
    Some((server, port))
}

pub fn start_loopback_server(
    state: Arc<AppState>,
    artwork: Arc<ArtworkEngine>,
    soulseek: Arc<SoulseekEngine>,
    folder_picker: FolderPickerFn,
) -> Result<u16, String> {
    let mut bound: Option<(Server, u16)> = None;
    for port in 18478u16..=18542u16 {
        if let Some(s) = bind_loopback_server(("127.0.0.1", port)) {
            bound = Some(s);
            break;
        }
    }
    if bound.is_none() {
        bound = bind_loopback_server(("127.0.0.1", 0));
    }
    let (server, port) = bound.ok_or_else(|| "Unable to bind loopback HTTP server".to_string())?;
    let server = Arc::new(server);
    let ctx = Arc::new(ServerContext {
        port,
        state,
        artwork,
        soulseek,
        folder_picker,
    });

    for _ in 0..24 {
        let srv = Arc::clone(&server);
        let c = Arc::clone(&ctx);
        std::thread::spawn(move || {
            for req in srv.incoming_requests() {
                let c_ref = Arc::clone(&c);
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                    handle_request(&c_ref, req);
                }));
            }
        });
    }

    Ok(port)
}

fn header_value<'a>(req: &'a Request, name: &str) -> Option<&'a str> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().trim())
}

fn client_accepts_gzip(req: &Request) -> bool {
    header_value(req, "Accept-Encoding")
        .map(|v| {
            v.split(',')
                .any(|part| part.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("gzip"))
        })
        .unwrap_or(false)
}

fn is_allowed_host(host: &str, port: u16) -> bool {
    let expected_ip = format!("127.0.0.1:{port}");
    let expected_name = format!("localhost:{port}");
    host.eq_ignore_ascii_case(&expected_ip) || host.eq_ignore_ascii_case(&expected_name)
}

fn is_allowed_origin(origin: &str, port: u16) -> bool {
    let prefixes = [
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
        "http://tauri.localhost".to_string(),
        "https://tauri.localhost".to_string(),
        "tauri://localhost".to_string(),
    ];
    prefixes
        .iter()
        .any(|p| origin.eq_ignore_ascii_case(p) || origin.starts_with(&format!("{p}/")))
}

fn parse_url_parts(raw_url: &str) -> (String, HashMap<String, String>) {
    let base = format!("http://127.0.0.1{raw_url}");
    if let Ok(parsed) = Url::parse(&base) {
        let path = parsed.path().to_string();
        let params: HashMap<String, String> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        (path, params)
    } else {
        let path = raw_url.split('?').next().unwrap_or("/").to_string();
        (path, HashMap::new())
    }
}

fn respond_json(req: Request, status: u16, body: Value) {
    let wants_gzip = client_accepts_gzip(&req);
    let raw_bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());

    let (payload, is_gzipped) = if wants_gzip && raw_bytes.len() > 2048 {
        let mut enc = GzEncoder::new(Vec::with_capacity(raw_bytes.len() / 3), Compression::fast());
        if enc.write_all(&raw_bytes).is_ok() {
            if let Ok(gz) = enc.finish() {
                (gz, true)
            } else {
                (raw_bytes, false)
            }
        } else {
            (raw_bytes, false)
        }
    } else {
        (raw_bytes, false)
    };

    let mut resp = Response::from_data(payload)
        .with_status_code(StatusCode(status))
        .with_chunked_threshold(usize::MAX);
    if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]) {
        resp.add_header(h);
    }
    if let Ok(h) = Header::from_bytes(&b"Cache-Control"[..], &b"private, no-store"[..]) {
        resp.add_header(h);
    }
    if is_gzipped {
        if let Ok(h) = Header::from_bytes(&b"Content-Encoding"[..], &b"gzip"[..]) {
            resp.add_header(h);
        }
        if let Ok(h) = Header::from_bytes(&b"Vary"[..], &b"Accept-Encoding"[..]) {
            resp.add_header(h);
        }
    }
    let _ = req.respond(resp);
}

fn read_json_body(req: &mut Request, max_bytes: usize) -> Result<Value, (u16, String)> {
    let len = req.body_length().unwrap_or(0);
    if len > max_bytes {
        return Err((413, "Request payload too large.".to_string()));
    }
    let mut raw = Vec::with_capacity(len.min(65536));
    req.as_reader()
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|_| (400, "Failed reading request body.".to_string()))?;
    if raw.len() > max_bytes {
        return Err((413, "Request payload too large.".to_string()));
    }
    if raw.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&raw).map_err(|_| (400, "Invalid JSON payload.".to_string()))
}

fn handle_request(ctx: &ServerContext, mut req: Request) {
    let Some(host) = header_value(&req, "Host") else {
        respond_json(req, 403, json!({"success": false, "message": "Missing Host"}));
        return;
    };
    if !is_allowed_host(host, ctx.port) {
        respond_json(req, 403, json!({"success": false, "message": "Forbidden Host"}));
        return;
    }
    if *req.method() == Method::Post {
        if let Some(origin) = header_value(&req, "Origin") {
            if !is_allowed_origin(origin, ctx.port) {
                respond_json(req, 403, json!({"success": false, "message": "Forbidden Origin"}));
                return;
            }
        }
    }

    let raw_url = req.url().to_string();
    let (path, query) = parse_url_parts(&raw_url);
    let method_str = match *req.method() {
        Method::Get => "GET",
        Method::Post => "POST",
        Method::Head => "HEAD",
        Method::Options => "OPTIONS",
        _ => "OTHER",
    };

    if path.starts_with("/php/api/") {
        match path.as_str() {
            "/php/api/lan_info.php" => {
                let os_family = if cfg!(windows) { "windows" } else { "linux" };
                respond_json(
                    req,
                    200,
                    json!({
                        "success": true,
                        "lanUrl": Value::Null,
                        "osFamily": os_family,
                        "mprisBridge": false,
                        "hardwareGain": true
                    }),
                );
            }
            "/php/api/launcher_health.php" => {
                respond_json(
                    req,
                    200,
                    json!({ "app": "CachyMusic", "instance": ctx.state.instance_id }),
                );
            }
            "/php/api/recording_lease.php" => {
                respond_json(req, 200, json!({ "success": true, "ttl": 30 }));
            }
            "/php/api/mpris_state.php" => {
                respond_json(req, 200, json!({ "success": true, "command": Value::Null }));
            }
            "/php/api/scan_jobs.php" => {
                if query.contains_key("directory") {
                    respond_json(
                        req,
                        200,
                        json!({
                            "success": true,
                            "directory": ctx.state.configured_directory().unwrap_or_default()
                        }),
                    );
                } else {
                    respond_json(req, 200, json!({ "enabled": false, "ready": false }));
                }
            }
            "/php/api/browse_folder.php" => {
                if ctx
                    .state
                    .picker_in_progress
                    .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
                    .is_err()
                {
                    respond_json(
                        req,
                        200,
                        json!({ "success": false, "cancelled": true, "busy": true }),
                    );
                    return;
                }
                let _picker_guard = PickerGuard(&ctx.state.picker_in_progress);
                let initial = if method_str == "POST" {
                    read_json_body(&mut req, 65536).ok().and_then(|v| {
                        v.get("initialDir")
                            .or_else(|| v.get("directory"))
                            .and_then(|s| s.as_str())
                            .map(ToOwned::to_owned)
                    })
                } else {
                    query.get("directory").cloned()
                };
                match (ctx.folder_picker)(initial) {
                    Some(dir) => respond_json(req, 200, json!({ "success": true, "directory": dir })),
                    None => respond_json(req, 200, json!({ "success": false, "cancelled": true })),
                }
            }
            "/php/api/scan.php" => handle_scan(ctx, req, method_str),
            "/php/api/cover.php" => handle_cover(ctx, req, &query),
            "/php/api/stream.php" => handle_stream(ctx, req, &query, method_str == "HEAD"),
            "/php/api/metadata.php" => handle_metadata(ctx, req, &query, method_str),
            "/php/api/playlists.php" => handle_playlists(ctx, req, &query, method_str),
            "/php/api/audio_devices.php" => {
                let devs = enumerate_audio_devices();
                respond_json(req, 200, serde_json::to_value(devs).unwrap_or(json!({})));
            }
            "/php/api/hardware_volume.php" => handle_hardware_volume(req, &query, method_str),
            "/php/api/soulseek.php" => {
                let action = query.get("action").map(String::as_str).unwrap_or("status");
                let body = if method_str == "POST" {
                    match read_json_body(&mut req, 1_048_576) {
                        Ok(v) => v,
                        Err((st, msg)) => {
                            respond_json(req, st, json!({ "ok": false, "error": msg }));
                            return;
                        }
                    }
                } else {
                    json!({})
                };
                let res = ctx.soulseek.handle_action(action, method_str, &query, &body);
                respond_json(req, 200, res);
            }
            _ => {
                respond_json(req, 404, json!({ "success": false, "message": "Endpoint not found." }));
            }
        }
        return;
    }

    if let Some((mime, bytes, cache_ctrl)) = asset_with_headers(&raw_url) {
        let mut resp = if method_str == "HEAD" {
            let mut r = Response::from_data(&[] as &[u8])
                .with_status_code(StatusCode(200))
                .with_chunked_threshold(usize::MAX);
            if let Ok(h) = Header::from_bytes(&b"Content-Length"[..], bytes.len().to_string().as_bytes()) {
                r.add_header(h);
            }
            r
        } else {
            Response::from_data(bytes).with_chunked_threshold(usize::MAX)
        };
        if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()) {
            resp.add_header(h);
        }
        if let Ok(h) = Header::from_bytes(&b"Cache-Control"[..], cache_ctrl.as_bytes()) {
            resp.add_header(h);
        }
        if let Ok(h) = Header::from_bytes(&b"X-Content-Type-Options"[..], &b"nosniff"[..]) {
            resp.add_header(h);
        }
        let _ = req.respond(resp);
    } else {
        let resp = Response::from_string("Not Found").with_status_code(StatusCode(404));
        let _ = req.respond(resp);
    }
}

fn handle_scan(ctx: &ServerContext, mut req: Request, method: &str) {
    if method == "GET" {
        let (dir, tracks): (Option<String>, Vec<TrackRecord>) = {
            let guard = ctx.state.lock_library();
            let list: Vec<TrackRecord> = guard.tracks.values().cloned().collect();
            (guard.default_directory.clone(), list)
        };
        let needs_dir = dir.as_deref().map(|d| !Path::new(d).is_dir()).unwrap_or(true);
        respond_json(
            req,
            200,
            json!({
                "success": true,
                "tracks": tracks,
                "count": tracks.len(),
                "directory": dir,
                "needsDirectory": needs_dir
            }),
        );
        return;
    }

    let body = match read_json_body(&mut req, 262_144) {
        Ok(v) => v,
        Err((st, msg)) => {
            respond_json(req, st, json!({ "success": false, "message": msg }));
            return;
        }
    };
    let req_dir = body
        .get("directory")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| ctx.state.configured_directory());
    let preserve = body
        .get("preserveDirectory")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let Some(dir) = req_dir else {
        respond_json(
            req,
            200,
            json!({
                "success": true,
                "directory": "",
                "count": 0,
                "tracks": [],
                "needsDirectory": true
            }),
        );
        return;
    };

    match scan_directory(&ctx.state, &ctx.artwork, &dir, preserve) {
        Ok((canon_dir, tracks)) => respond_json(
            req,
            200,
            json!({
                "success": true,
                "directory": canon_dir,
                "count": tracks.len(),
                "tracks": tracks
            }),
        ),
        Err(msg) => respond_json(req, 200, json!({ "success": false, "message": msg })),
    }
}

fn handle_cover(ctx: &ServerContext, req: Request, query: &HashMap<String, String>) {
    let tid_param = query.get("tid").and_then(|s| s.parse::<u64>().ok());
    let path_param = query.get("path").map(String::as_str);
    let thumb = query.get("thumb").map(String::as_str) == Some("1");
    let v_hint = query.get("v").map(String::as_str);

    if let Some((maybe_tid, canon)) = ctx.state.resolve_track_path(tid_param, path_param) {
        let cache_tid = maybe_tid.unwrap_or_else(|| {
            let mut h = Sha256::new();
            h.update(canon.to_string_lossy().as_bytes());
            let d = h.finalize();
            u64::from_le_bytes([d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7]])
        });
        if let Some(art) = ctx.artwork.get_or_build(cache_tid, &canon, thumb, v_hint) {
            if let Some(inm) = header_value(&req, "If-None-Match") {
                if inm == art.etag {
                    let mut resp = Response::empty(StatusCode(304)).with_chunked_threshold(usize::MAX);
                    if let Ok(h) = Header::from_bytes(&b"ETag"[..], art.etag.as_bytes()) {
                        resp.add_header(h);
                    }
                    let _ = req.respond(resp);
                    return;
                }
            }
            let mut resp = Response::from_data(art.bytes.as_slice()).with_chunked_threshold(usize::MAX);
            if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], art.mime.as_bytes()) {
                resp.add_header(h);
            }
            if let Ok(h) = Header::from_bytes(
                &b"Cache-Control"[..],
                &b"private, max-age=31536000, immutable"[..],
            ) {
                resp.add_header(h);
            }
            if let Ok(h) = Header::from_bytes(&b"ETag"[..], art.etag.as_bytes()) {
                resp.add_header(h);
            }
            let _ = req.respond(resp);
            return;
        }
    }

    if let Some((mime, bytes, _)) = asset_with_headers("/resources/images/default.svg") {
        let mut resp = Response::from_data(bytes).with_chunked_threshold(usize::MAX);
        if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()) {
            resp.add_header(h);
        }
        if let Ok(h) = Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]) {
            resp.add_header(h);
        }
        let _ = req.respond(resp);
    } else {
        let _ = req.respond(Response::empty(StatusCode(404)));
    }
}

fn audio_mime(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "m4a" | "alac" => "audio/mp4",
        "aac" => "audio/aac",
        "webm" => "audio/webm",
        "aiff" | "aif" => "audio/aiff",
        _ => "application/octet-stream",
    }
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    let spec = header.strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if total == 0 {
        return None;
    }
    if start_s.is_empty() {
        let suffix = end_s.parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        let len = suffix.min(total);
        return Some((total - len, total - 1));
    }
    let start = start_s.parse::<u64>().ok()?;
    let end = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total - 1)
    };
    if start > end || start >= total {
        None
    } else {
        Some((start, end))
    }
}

fn add_hdr<R: Read>(resp: &mut Response<R>, name: &[u8], value: &[u8]) {
    if let Ok(h) = Header::from_bytes(name, value) {
        resp.add_header(h);
    }
}

fn stream_media_version(canon: &Path, meta: &std::fs::Metadata) -> String {
    let mut h = Sha256::new();
    h.update(canon.to_string_lossy().as_bytes());
    h.update(meta.len().to_le_bytes());
    let modified_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    h.update(modified_nanos.to_le_bytes());
    format!("{:x}", h.finalize())
}

fn apply_stream_headers<R: Read>(
    resp: &mut Response<R>,
    mime: &str,
    version: &str,
    content_range: Option<&str>,
) {
    add_hdr(resp, b"Content-Type", mime.as_bytes());
    add_hdr(resp, b"Accept-Ranges", b"bytes");
    if let Some(range) = content_range {
        add_hdr(resp, b"Content-Range", range.as_bytes());
    }
    add_hdr(resp, b"X-Cachy-Media-Version", version.as_bytes());
    add_hdr(
        resp,
        b"Access-Control-Expose-Headers",
        b"Content-Range, Content-Length, Accept-Ranges, X-Cachy-Media-Version",
    );
    add_hdr(resp, b"Cache-Control", b"private, no-store");
}

fn handle_stream(
    ctx: &ServerContext,
    req: Request,
    query: &HashMap<String, String>,
    head_only: bool,
) {
    let tid_param = query.get("tid").and_then(|s| s.parse::<u64>().ok());
    let path_param = query.get("path").map(String::as_str);

    let Some((_, canon)) = ctx.state.resolve_track_path(tid_param, path_param) else {
        let _ = req.respond(Response::empty(StatusCode(404)));
        return;
    };
    let Ok(mut file) = File::open(&canon) else {
        let _ = req.respond(Response::empty(StatusCode(404)));
        return;
    };
    let Ok(meta) = file.metadata() else {
        let _ = req.respond(Response::empty(StatusCode(404)));
        return;
    };
    let total = meta.len();
    let mime = audio_mime(&canon);
    let version = stream_media_version(&canon, &meta);

    if let Some(expected_version) = header_value(&req, "X-Cachy-Media-Version") {
        if !expected_version.is_empty() && !expected_version.eq_ignore_ascii_case(&version) {
            let mut resp = Response::empty(StatusCode(412)).with_chunked_threshold(usize::MAX);
            add_hdr(&mut resp, b"X-Cachy-Media-Version", version.as_bytes());
            add_hdr(&mut resp, b"Cache-Control", b"private, no-store");
            let _ = req.respond(resp);
            return;
        }
    }

    if let Some(range_hdr) = header_value(&req, "Range") {
        let Some((start, end)) = parse_byte_range(range_hdr, total) else {
            let mut resp = Response::empty(StatusCode(416)).with_chunked_threshold(usize::MAX);
            add_hdr(&mut resp, b"Content-Range", format!("bytes */{total}").as_bytes());
            let _ = req.respond(resp);
            return;
        };
        let len = (end - start + 1) as usize;
        let content_range = format!("bytes {start}-{end}/{total}");
        if head_only {
            let mut resp = Response::empty(StatusCode(206)).with_chunked_threshold(usize::MAX);
            apply_stream_headers(&mut resp, mime, &version, Some(&content_range));
            add_hdr(&mut resp, b"Content-Length", len.to_string().as_bytes());
            let _ = req.respond(resp);
            return;
        }
        if file.seek(SeekFrom::Start(start)).is_err() {
            let _ = req.respond(Response::empty(StatusCode(500)));
            return;
        }
        let reader: Box<dyn Read + Send> = Box::new(file.take(len as u64));
        let mut resp = Response::new(StatusCode(206), Vec::new(), reader, Some(len), None)
            .with_chunked_threshold(usize::MAX);
        apply_stream_headers(&mut resp, mime, &version, Some(&content_range));
        let _ = req.respond(resp);
        return;
    }

    let len = total as usize;
    if head_only {
        let mut resp = Response::empty(StatusCode(200)).with_chunked_threshold(usize::MAX);
        apply_stream_headers(&mut resp, mime, &version, None);
        add_hdr(&mut resp, b"Content-Length", len.to_string().as_bytes());
        let _ = req.respond(resp);
        return;
    }
    let reader: Box<dyn Read + Send> = Box::new(file);
    let mut resp = Response::new(StatusCode(200), Vec::new(), reader, Some(len), None)
        .with_chunked_threshold(usize::MAX);
    apply_stream_headers(&mut resp, mime, &version, None);
    let _ = req.respond(resp);
}

fn handle_metadata(
    ctx: &ServerContext,
    mut req: Request,
    query: &HashMap<String, String>,
    method: &str,
) {
    if method == "GET" {
        let Some(tid) = query.get("tid").and_then(|s| s.parse::<u64>().ok()) else {
            respond_json(
                req,
                400,
                json!({ "success": false, "message": "Missing or invalid track ID (tid)." }),
            );
            return;
        };
        match get_metadata(&ctx.state, tid) {
            Ok(val) => respond_json(req, 200, val),
            Err((st, msg)) => respond_json(req, st, json!({ "success": false, "message": msg })),
        }
        return;
    }
    if method == "POST" {
        let body = match read_json_body(&mut req, 15 * 1024 * 1024) {
            Ok(v) => v,
            Err((st, msg)) => {
                respond_json(req, st, json!({ "success": false, "message": msg }));
                return;
            }
        };
        let Ok(input) = serde_json::from_value::<MetadataEditInput>(body) else {
            respond_json(
                req,
                400,
                json!({ "success": false, "message": "Invalid metadata edit payload." }),
            );
            return;
        };
        match edit_metadata(&ctx.state, &ctx.artwork, input) {
            Ok(val) => respond_json(req, 200, val),
            Err((st, msg)) => respond_json(req, st, json!({ "success": false, "message": msg })),
        }
        return;
    }
    respond_json(
        req,
        405,
        json!({ "success": false, "message": "Method not allowed." }),
    );
}

fn playlist_summary(p: &PlaylistRecord) -> Value {
    json!({
        "plid": p.id,
        "name": p.name,
        "username": "default",
        "track_count": p.track_ids.len(),
        "tracks": p.track_ids,
        "revision": p.revision
    })
}

fn valid_playlist_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 200 && !name.chars().any(|c| c.is_control())
}

fn handle_playlists(
    ctx: &ServerContext,
    mut req: Request,
    query: &HashMap<String, String>,
    method: &str,
) {
    if method == "GET" {
        let guard = ctx.state.lock_library();
        if let Some(plid) = query.get("plid").and_then(|s| s.parse::<u64>().ok()) {
            let Some(pl) = guard.playlists.iter().find(|p| p.id == plid) else {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "Playlist not found." }),
                );
                return;
            };
            let tracks: Vec<TrackRecord> = pl
                .track_ids
                .iter()
                .filter_map(|tid| guard.tracks.get(tid).cloned())
                .collect();
            respond_json(
                req,
                200,
                json!({
                    "success": true,
                    "playlist": {
                        "plid": pl.id,
                        "name": pl.name,
                        "username": "default",
                        "revision": pl.revision,
                        "tracks": tracks
                    }
                }),
            );
        } else {
            let list: Vec<Value> = guard.playlists.iter().map(playlist_summary).collect();
            respond_json(req, 200, json!({ "success": true, "playlists": list }));
        }
        return;
    }

    if method != "POST" {
        respond_json(
            req,
            405,
            json!({ "success": false, "message": "Method not allowed." }),
        );
        return;
    }

    let body = match read_json_body(&mut req, 8 * 1024 * 1024) {
        Ok(v) => v,
        Err((st, msg)) => {
            respond_json(req, st, json!({ "success": false, "message": msg }));
            return;
        }
    };
    let action = body
        .get("action")
        .and_then(|v| v.as_str())
        .or_else(|| query.get("action").map(String::as_str))
        .unwrap_or("");

    let mut guard = ctx.state.lock_library();
    let now = now_unix_secs();

    let parse_tid_array = |v: Option<&Value>, tracks_map: &std::collections::BTreeMap<u64, TrackRecord>| -> Result<Option<Vec<u64>>, String> {
        let Some(raw_val) = v else { return Ok(None); };
        let Some(arr) = raw_val.as_array() else {
            return Err("Invalid playlist tracks array.".to_string());
        };
        if arr.len() > 250_000 {
            return Err("Playlist track count exceeds limit.".to_string());
        }
        let mut out = Vec::with_capacity(arr.len());
        for x in arr {
            let id = x
                .as_u64()
                .or_else(|| x.as_str().and_then(|s| s.parse::<u64>().ok()))
                .filter(|&n| n > 0)
                .ok_or_else(|| "Invalid track ID.".to_string())?;
            if !tracks_map.contains_key(&id) {
                return Err("Selected track is unavailable in library.".to_string());
            }
            out.push(id);
        }
        Ok(Some(out))
    };

    match action {
        "create" => {
            let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            if !valid_playlist_name(name) {
                respond_json(
                    req,
                    400,
                    json!({ "success": false, "message": "Invalid playlist name." }),
                );
                return;
            }
            if guard.playlists.iter().any(|p| p.name.eq_ignore_ascii_case(name)) {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "A playlist with that name already exists." }),
                );
                return;
            }
            let tracks = match parse_tid_array(body.get("tracks"), &guard.tracks) {
                Ok(t) => t.unwrap_or_default(),
                Err(msg) => {
                    respond_json(req, 400, json!({ "success": false, "message": msg }));
                    return;
                }
            };
            let id = guard.next_plid;
            let pl = PlaylistRecord {
                id,
                name: name.to_string(),
                track_ids: tracks,
                revision: 1,
                created_at: now,
                updated_at: now,
            };
            let summary = playlist_summary(&pl);
            guard.next_plid += 1;
            guard.playlists.push(pl);
            if let Err(e) = ctx.state.save_library(&guard) {
                guard.playlists.pop();
                guard.next_plid = id;
                respond_json(
                    req,
                    503,
                    json!({ "success": false, "message": format!("Playlist save failed: {e}") }),
                );
                return;
            }
            respond_json(
                req,
                200,
                json!({ "success": true, "plid": id, "playlist": summary, "name": name, "message": "Playlist created." }),
            );
        }
        "edit" | "edit_members" => {
            let plid = body.get("plid").and_then(|v| v.as_u64()).unwrap_or(0);
            let name_opt = body.get("name").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
            if let Some(ref name) = name_opt {
                if !valid_playlist_name(name) {
                    respond_json(
                        req,
                        400,
                        json!({ "success": false, "message": "Invalid playlist name." }),
                    );
                    return;
                }
                if guard
                    .playlists
                    .iter()
                    .any(|p| p.id != plid && p.name.eq_ignore_ascii_case(name))
                {
                    respond_json(
                        req,
                        200,
                        json!({ "success": false, "message": "A playlist with that name already exists." }),
                    );
                    return;
                }
            }
            let expected_rev = body.get("revision").and_then(|v| v.as_u64());
            let new_tracks = match parse_tid_array(body.get("tracks"), &guard.tracks) {
                Ok(t) => t,
                Err(msg) => {
                    respond_json(req, 400, json!({ "success": false, "message": msg }));
                    return;
                }
            };
            let Some(pos) = guard.playlists.iter().position(|p| p.id == plid) else {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "Playlist not found." }),
                );
                return;
            };
            if let Some(exp) = expected_rev {
                if guard.playlists[pos].revision != exp {
                    respond_json(
                        req,
                        200,
                        json!({ "success": false, "message": "Playlist changed externally; refresh and retry." }),
                    );
                    return;
                }
            }
            let prev = guard.playlists[pos].clone();
            if let Some(name) = name_opt {
                guard.playlists[pos].name = name;
            }
            if let Some(ts) = new_tracks {
                guard.playlists[pos].track_ids = ts;
            }
            guard.playlists[pos].revision += 1;
            guard.playlists[pos].updated_at = now;
            let summary = playlist_summary(&guard.playlists[pos]);
            if let Err(e) = ctx.state.save_library(&guard) {
                guard.playlists[pos] = prev;
                respond_json(
                    req,
                    503,
                    json!({ "success": false, "message": format!("Playlist save failed: {e}") }),
                );
                return;
            }
            respond_json(
                req,
                200,
                json!({ "success": true, "message": "Playlist updated.", "playlist": summary }),
            );
        }
        "delete" => {
            let plid = body.get("plid").and_then(|v| v.as_u64()).unwrap_or(0);
            let Some(pos) = guard.playlists.iter().position(|p| p.id == plid) else {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "Playlist not found." }),
                );
                return;
            };
            let expected_rev = body.get("revision").and_then(|v| v.as_u64());
            if let Some(exp) = expected_rev {
                if guard.playlists[pos].revision != exp {
                    respond_json(
                        req,
                        200,
                        json!({ "success": false, "message": "Playlist revision mismatch." }),
                    );
                    return;
                }
            }
            let removed = guard.playlists.remove(pos);
            if let Err(e) = ctx.state.save_library(&guard) {
                guard.playlists.insert(pos, removed);
                respond_json(
                    req,
                    503,
                    json!({ "success": false, "message": format!("Playlist delete save failed: {e}") }),
                );
                return;
            }
            respond_json(req, 200, json!({ "success": true, "message": "Playlist deleted." }));
        }
        "add_track" => {
            let plid = body.get("plid").and_then(|v| v.as_u64()).unwrap_or(0);
            let tid = body.get("tid").and_then(|v| v.as_u64()).unwrap_or(0);
            if tid == 0 || !guard.tracks.contains_key(&tid) {
                respond_json(
                    req,
                    400,
                    json!({ "success": false, "message": "Invalid or unavailable track ID." }),
                );
                return;
            }
            let Some(pos) = guard.playlists.iter().position(|p| p.id == plid) else {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "Playlist not found." }),
                );
                return;
            };
            if guard.playlists[pos].track_ids.contains(&tid) {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "Track already in playlist." }),
                );
                return;
            }
            let prev = guard.playlists[pos].clone();
            guard.playlists[pos].track_ids.push(tid);
            guard.playlists[pos].revision += 1;
            guard.playlists[pos].updated_at = now;
            let summary = playlist_summary(&guard.playlists[pos]);
            if let Err(e) = ctx.state.save_library(&guard) {
                guard.playlists[pos] = prev;
                respond_json(
                    req,
                    503,
                    json!({ "success": false, "message": format!("Playlist save failed: {e}") }),
                );
                return;
            }
            respond_json(
                req,
                200,
                json!({ "success": true, "message": "Track added to playlist.", "playlist": summary }),
            );
        }
        "add_tracks" => {
            let plid = body.get("plid").and_then(|v| v.as_u64()).unwrap_or(0);
            let to_add = match parse_tid_array(body.get("tracks"), &guard.tracks) {
                Ok(t) => t.unwrap_or_default(),
                Err(msg) => {
                    respond_json(req, 400, json!({ "success": false, "message": msg }));
                    return;
                }
            };
            let Some(pos) = guard.playlists.iter().position(|p| p.id == plid) else {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "Playlist not found." }),
                );
                return;
            };
            let prev = guard.playlists[pos].clone();
            for tid in to_add {
                if !guard.playlists[pos].track_ids.contains(&tid) {
                    guard.playlists[pos].track_ids.push(tid);
                }
            }
            guard.playlists[pos].revision += 1;
            guard.playlists[pos].updated_at = now;
            let summary = playlist_summary(&guard.playlists[pos]);
            if let Err(e) = ctx.state.save_library(&guard) {
                guard.playlists[pos] = prev;
                respond_json(
                    req,
                    503,
                    json!({ "success": false, "message": format!("Playlist save failed: {e}") }),
                );
                return;
            }
            respond_json(
                req,
                200,
                json!({ "success": true, "message": "Songs added.", "playlist": summary }),
            );
        }
        "remove_track" => {
            let plid = body.get("plid").and_then(|v| v.as_u64()).unwrap_or(0);
            let tid = body.get("tid").and_then(|v| v.as_u64()).unwrap_or(0);
            let Some(pos) = guard.playlists.iter().position(|p| p.id == plid) else {
                respond_json(
                    req,
                    200,
                    json!({ "success": false, "message": "Playlist not found." }),
                );
                return;
            };
            let prev = guard.playlists[pos].clone();
            guard.playlists[pos].track_ids.retain(|&id| id != tid);
            guard.playlists[pos].revision += 1;
            guard.playlists[pos].updated_at = now;
            let summary = playlist_summary(&guard.playlists[pos]);
            if let Err(e) = ctx.state.save_library(&guard) {
                guard.playlists[pos] = prev;
                respond_json(
                    req,
                    503,
                    json!({ "success": false, "message": format!("Playlist save failed: {e}") }),
                );
                return;
            }
            respond_json(
                req,
                200,
                json!({ "success": true, "message": "Track removed from playlist.", "playlist": summary }),
            );
        }
        _ => respond_json(
            req,
            400,
            json!({ "success": false, "message": "Invalid playlist action." }),
        ),
    }
}

fn handle_hardware_volume(mut req: Request, query: &HashMap<String, String>, method: &str) {
    let action = query.get("action").map(String::as_str).unwrap_or("status");
    let resp = match action {
        "set_volume" if method == "POST" => {
            let body = read_json_body(&mut req, 4096).unwrap_or_else(|_| json!({}));
            let vol = body.get("volume").and_then(|v| v.as_f64()).unwrap_or(1.0);
            hardware_volume_set(vol)
        }
        "toggle_mute" => hardware_volume_toggle_mute(),
        _ => hardware_volume_status(),
    };
    respond_json(req, 200, serde_json::to_value(resp).unwrap_or(json!({})));
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::fs::{self, File};
    use std::io::Write;
    use std::net::TcpStream;

    #[test]
    fn streams_partial_head_fallback_svg_and_gzip_json() {
        let base = std::env::temp_dir().join(format!("cachy_srv_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let music = base.join("music");
        fs::create_dir_all(&music).unwrap();
        let file_path = music.join("tone.flac");
        let payload: Vec<u8> = (0..65536usize).map(|i| b'a' + (i % 26) as u8).collect();
        let total_len = payload.len();
        let mut f = File::create(&file_path).unwrap();
        f.write_all(&payload).unwrap();

        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        {
            let mut g = state.lock_library();
            let canon = fs::canonicalize(&file_path).unwrap();
            let canon_root = fs::canonicalize(&music).unwrap();
            g.allowed_roots
                .push(canon_root.to_string_lossy().into_owned());
            for id in 1u64..=30u64 {
                let mut meta = crate::scanner::extract_file_metadata(&canon);
                meta.title = Some(format!("Track Long Title Padding For Gzip Threshold {id}"));
                let rec = crate::scanner::make_track_record(id, &canon, total_len as u64, 0, meta);
                if id == 1 {
                    g.path_to_tid.insert(canon.to_string_lossy().into_owned(), 1);
                }
                g.tracks.insert(id, rec);
            }
        }

        let art = Arc::new(ArtworkEngine::new(&base.join("cache")));
        let slsk = SoulseekEngine::new(Arc::clone(&state), Arc::clone(&art));
        let picker: FolderPickerFn = Arc::new(|_| None);
        let port = start_loopback_server(state, art, slsk, picker).unwrap();

        // 1. Valid 206 Partial Content byte range
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let req = format!(
            "GET /php/api/stream.php?tid=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nRange: bytes=4-9\r\nConnection: close\r\n\r\n"
        );
        s.write_all(req.as_bytes()).unwrap();
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).unwrap();
        let text = String::from_utf8_lossy(&raw);
        assert!(text.starts_with("HTTP/1.1 206 Partial Content"), "resp={text}");
        assert!(text.contains(&format!("Content-Range: bytes 4-9/{total_len}")), "resp={text}");
        assert!(text.contains("X-Cachy-Media-Version: "), "resp={text}");
        assert!(text.ends_with("efghij"), "resp={text}");

        // 1b. Open-ended >32KB Range must send Content-Length and NOT Transfer-Encoding: chunked
        let mut s_open = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let open_req = format!(
            "GET /php/api/stream.php?tid=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nRange: bytes=0-\r\nConnection: close\r\n\r\n"
        );
        s_open.write_all(open_req.as_bytes()).unwrap();
        let mut raw_open = Vec::new();
        s_open.read_to_end(&mut raw_open).unwrap();
        let split_open = raw_open.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let hdr_open = String::from_utf8_lossy(&raw_open[..split_open + 2]);
        assert!(hdr_open.starts_with("HTTP/1.1 206 Partial Content"), "hdr={hdr_open}");
        assert!(hdr_open.contains(&format!("Content-Length: {total_len}\r\n")), "hdr={hdr_open}");
        assert!(!hdr_open.to_ascii_lowercase().contains("transfer-encoding: chunked"), "hdr={hdr_open}");
        assert_eq!(&raw_open[split_open + 4..], payload.as_slice());

        // 1c. Mismatched X-Cachy-Media-Version returns 412 Precondition Failed
        let mut s_pre = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let pre_req = format!(
            "GET /php/api/stream.php?tid=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nRange: bytes=0-3\r\nX-Cachy-Media-Version: {}\r\nConnection: close\r\n\r\n",
            "0".repeat(64)
        );
        s_pre.write_all(pre_req.as_bytes()).unwrap();
        let mut raw_pre = Vec::new();
        s_pre.read_to_end(&mut raw_pre).unwrap();
        let text_pre = String::from_utf8_lossy(&raw_pre);
        assert!(text_pre.starts_with("HTTP/1.1 412 Precondition Failed"), "pre={text_pre}");

        // 2. HEAD stream must have exact Content-Length, X-Cachy-Media-Version, and 0-byte body
        let mut s_head = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let head_req = format!(
            "HEAD /php/api/stream.php?tid=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        s_head.write_all(head_req.as_bytes()).unwrap();
        let mut raw_head = Vec::new();
        s_head.read_to_end(&mut raw_head).unwrap();
        let text_head = String::from_utf8_lossy(&raw_head);
        assert!(text_head.starts_with("HTTP/1.1 200 OK"), "head={text_head}");
        assert!(text_head.contains(&format!("Content-Length: {total_len}\r\n")), "head={text_head}");
        assert!(!text_head.to_ascii_lowercase().contains("transfer-encoding: chunked"), "head={text_head}");
        assert!(text_head.contains("X-Cachy-Media-Version: "), "head={text_head}");
        assert!(text_head.ends_with("\r\n\r\n"), "HEAD must have empty body");

        // 3. Cover fallback serves /resources/images/default.svg cleanly
        let mut s_cov = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let cov_req = format!(
            "GET /php/api/cover.php?tid=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        s_cov.write_all(cov_req.as_bytes()).unwrap();
        let mut raw_cov = Vec::new();
        s_cov.read_to_end(&mut raw_cov).unwrap();
        let text_cov = String::from_utf8_lossy(&raw_cov);
        assert!(text_cov.starts_with("HTTP/1.1 200 OK"), "cov={text_cov}");
        assert!(text_cov.contains("image/svg+xml"), "cov={text_cov}");
        assert!(text_cov.contains("<svg"), "cov={text_cov}");

        // 4. Gzip compressed JSON response for large scan catalog
        let mut s_gz = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let gz_req = format!(
            "GET /php/api/scan.php HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n"
        );
        s_gz.write_all(gz_req.as_bytes()).unwrap();
        let mut raw_gz = Vec::new();
        s_gz.read_to_end(&mut raw_gz).unwrap();
        let split_pos = raw_gz.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let hdrs_str = String::from_utf8_lossy(&raw_gz[..split_pos]);
        assert!(hdrs_str.contains("Content-Encoding: gzip"), "hdrs={hdrs_str}");
        let mut dec = GzDecoder::new(&raw_gz[split_pos + 4..]);
        let mut decoded_json = String::new();
        dec.read_to_string(&mut decoded_json).unwrap();
        assert!(decoded_json.contains("\"count\":30"), "json={decoded_json}");

        // 5. Reject invalid Host header with 403
        let mut s2 = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let bad = "GET /php/api/lan_info.php HTTP/1.1\r\nHost: evil.example:80\r\nConnection: close\r\n\r\n";
        s2.write_all(bad.as_bytes()).unwrap();
        let mut raw2 = Vec::new();
        s2.read_to_end(&mut raw2).unwrap();
        let text2 = String::from_utf8_lossy(&raw2);
        assert!(text2.starts_with("HTTP/1.1 403 Forbidden"), "resp={text2}");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn enforces_playlist_uniqueness_revision_and_track_ids() {
        let base = std::env::temp_dir().join(format!("cachy_pl_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        let music = base.join("m.flac");
        fs::create_dir_all(&base).unwrap();
        File::create(&music).unwrap();
        {
            let mut g = state.lock_library();
            let rec = crate::scanner::make_track_record(
                1,
                &music,
                0,
                0,
                crate::scanner::extract_file_metadata(&music),
            );
            g.tracks.insert(1, rec);
        }
        let art = Arc::new(ArtworkEngine::new(&base.join("cache")));
        let slsk = SoulseekEngine::new(Arc::clone(&state), Arc::clone(&art));
        let picker: FolderPickerFn = Arc::new(|_| None);
        let port = start_loopback_server(state, art, slsk, picker).unwrap();

        let post = |body: &str| -> Value {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let req = format!(
                "POST /php/api/playlists.php HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            s.write_all(req.as_bytes()).unwrap();
            let mut raw = Vec::new();
            s.read_to_end(&mut raw).unwrap();
            let pos = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            serde_json::from_slice(&raw[pos + 4..]).unwrap()
        };

        assert_eq!(post(r#"{"action":"create","name":"Rock","tracks":[1]}"#)["success"], true);
        assert_eq!(post(r#"{"action":"create","name":"Jazz","tracks":[1]}"#)["success"], true);
        // Reject rename collision
        assert_eq!(post(r#"{"action":"edit","plid":2,"name":"Rock"}"#)["success"], false);
        // Reject nonexistent track id
        assert_eq!(post(r#"{"action":"add_track","plid":1,"tid":999}"#)["success"], false);
        // Reject stale revision
        assert_eq!(post(r#"{"action":"edit","plid":1,"name":"Rock2","revision":99}"#)["success"], false);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn keepalive_requests_avoid_nagle_stall() {
        use std::io::{BufRead, BufReader};
        let base = std::env::temp_dir().join(format!("cachy_ka_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        let art = Arc::new(ArtworkEngine::new(&base.join("cache")));
        let slsk = SoulseekEngine::new(Arc::clone(&state), Arc::clone(&art));
        let picker: FolderPickerFn = Arc::new(|_| None);
        let port = start_loopback_server(state, art, slsk, picker).unwrap();

        let s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let _ = s.set_nodelay(true);
        let mut reader = BufReader::new(s.try_clone().unwrap());
        let mut writer = s;
        let req = format!(
            "GET /php/api/lan_info.php HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: keep-alive\r\n\r\n"
        );
        let started = std::time::Instant::now();
        for _ in 0..10 {
            writer.write_all(req.as_bytes()).unwrap();
            writer.flush().unwrap();
            let mut content_len = 0usize;
            let mut line = String::new();
            loop {
                line.clear();
                let n = reader.read_line(&mut line).unwrap();
                assert!(n > 0, "unexpected EOF reading headers");
                if line == "\r\n" {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("Content-Length") {
                        content_len = v.trim().parse::<usize>().unwrap_or(0);
                    }
                }
            }
            let mut body = vec![0u8; content_len];
            reader.read_exact(&mut body).unwrap();
            assert!(String::from_utf8_lossy(&body).contains("\"success\":true"));
        }
        let elapsed = started.elapsed();
        assert!(elapsed.as_millis() < 150, "keepalive 10-req latency too high: {:?}", elapsed);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_requires_explicit_directory_when_unconfigured() {
        let base = std::env::temp_dir().join(format!("cachy_scan_nodir_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        let art = Arc::new(ArtworkEngine::new(&base.join("cache")));
        let slsk = SoulseekEngine::new(Arc::clone(&state), Arc::clone(&art));
        let picker: FolderPickerFn = Arc::new(|_| None);
        let port = start_loopback_server(state, art, slsk, picker).unwrap();

        let mut s1 = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let get_req = format!(
            "GET /php/api/scan_jobs.php?directory=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        s1.write_all(get_req.as_bytes()).unwrap();
        let mut raw1 = Vec::new();
        s1.read_to_end(&mut raw1).unwrap();
        let p1 = raw1.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let v1: Value = serde_json::from_slice(&raw1[p1 + 4..]).unwrap();
        assert_eq!(v1["success"], Value::Bool(true));
        assert_eq!(v1["directory"], Value::String(String::new()));

        let mut s2 = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let body = "{}";
        let post_req = format!(
            "POST /php/api/scan.php HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        s2.write_all(post_req.as_bytes()).unwrap();
        let mut raw2 = Vec::new();
        s2.read_to_end(&mut raw2).unwrap();
        let p2 = raw2.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let v2: Value = serde_json::from_slice(&raw2[p2 + 4..]).unwrap();
        assert_eq!(v2["success"], Value::Bool(true));
        assert_eq!(v2["directory"], Value::String(String::new()));
        assert_eq!(v2["count"], Value::from(0));
        assert_eq!(v2["needsDirectory"], Value::Bool(true));

        let _ = fs::remove_dir_all(&base);
    }
}
