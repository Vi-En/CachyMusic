use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

pub const AUDIO_EXTS: &[&str] = &[
    "mp3", "flac", "wav", "ogg", "opus", "m4a", "aac", "alac", "aiff", "aif", "wma", "wv", "ape",
    "dsf", "dff", "webm", "mka",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackRecord {
    pub id: u64,
    pub tid: u64,
    pub filename: String,
    pub full_path: String,
    pub file_size: u64,
    pub last_modified: u64,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    pub year: Option<i32>,
    pub track: Option<String>,
    pub duration: f64,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub channels: u8,
    pub bit_depth: u8,
    pub format: String,
    pub size: String,
    pub cover: Option<String>,
    pub has_cover: bool,
    pub lyrics: Option<String>,
    pub replay_gain: Option<f64>,
    pub replay_peak: Option<f64>,
    pub src: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artwork_hash: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlaylistRecord {
    pub id: u64,
    pub name: String,
    #[serde(default)]
    pub track_ids: Vec<u64>,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SoulseekSavedConfig {
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub download_dir: String,
    #[serde(default)]
    pub shared_dir: String,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LibraryData {
    pub version: u32,
    pub next_tid: u64,
    pub next_plid: u64,
    pub default_directory: Option<String>,
    pub allowed_roots: Vec<String>,
    pub tracks: BTreeMap<u64, TrackRecord>,
    pub path_to_tid: HashMap<String, u64>,
    pub playlists: Vec<PlaylistRecord>,
    #[serde(default)]
    pub soulseek: SoulseekSavedConfig,
}

impl Default for LibraryData {
    fn default() -> Self {
        Self {
            version: 1,
            next_tid: 1,
            next_plid: 1,
            default_directory: None,
            allowed_roots: Vec::new(),
            tracks: BTreeMap::new(),
            path_to_tid: HashMap::new(),
            playlists: Vec::new(),
            soulseek: SoulseekSavedConfig::default(),
        }
    }
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub library: Mutex<LibraryData>,
    pub instance_id: String,
    pub scan_in_progress: AtomicBool,
    pub picker_in_progress: AtomicBool,
}

impl AppState {
    pub fn new() -> Result<Self, String> {
        let data_dir = dirs::data_local_dir()
            .or_else(dirs::data_dir)
            .unwrap_or_else(std::env::temp_dir)
            .join("CachyMusic");
        let cache_dir = dirs::cache_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("CachyMusic");
        match Self::with_dirs(data_dir, cache_dir) {
            Ok(st) => Ok(st),
            Err(_) => {
                let fallback_base = std::env::temp_dir().join("CachyMusicFallback");
                Self::with_dirs(fallback_base.join("data"), fallback_base.join("cache"))
            }
        }
    }

    pub fn with_dirs(data_dir: PathBuf, cache_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir failed: {e}"))?;
        fs::create_dir_all(cache_dir.join("artwork"))
            .map_err(|e| format!("create cache dir failed: {e}"))?;
        let db_path = data_dir.join("library.json");
        let bak_path = data_dir.join("library.json.bak");

        let mut loaded: Option<LibraryData> = if db_path.is_file() {
            fs::read(&db_path)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
        } else {
            None
        };
        if loaded.is_none() && bak_path.is_file() {
            loaded = fs::read(&bak_path)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok());
        }
        let mut loaded = loaded.unwrap_or_default();

        // Reconcile path_to_tid index against authoritative track records.
        loaded.path_to_tid.clear();
        for (&tid, tr) in &loaded.tracks {
            loaded.path_to_tid.insert(tr.full_path.clone(), tid);
        }

        let max_tid = loaded.tracks.keys().max().copied().unwrap_or(0);
        if loaded.next_tid <= max_tid {
            loaded.next_tid = max_tid + 1;
        }
        let max_plid = loaded.playlists.iter().map(|p| p.id).max().unwrap_or(0);
        if loaded.next_plid <= max_plid {
            loaded.next_plid = max_plid + 1;
        }

        let mut hasher = Sha256::new();
        hasher.update(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
                .to_le_bytes(),
        );
        hasher.update(std::process::id().to_le_bytes());
        let digest = hasher.finalize();
        let instance_id = format!(
            "{:02x}{:02x}{:02x}{:02x}",
            digest[0], digest[1], digest[2], digest[3]
        );
        Ok(Self {
            data_dir,
            cache_dir,
            library: Mutex::new(loaded),
            instance_id,
            scan_in_progress: AtomicBool::new(false),
            picker_in_progress: AtomicBool::new(false),
        })
    }

    pub fn lock_library(&self) -> MutexGuard<'_, LibraryData> {
        self.library.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn save_library(&self, guard: &LibraryData) -> Result<(), String> {
        let db_path = self.data_dir.join("library.json");
        let bak_path = self.data_dir.join("library.json.bak");
        let seq = SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self
            .data_dir
            .join(format!("library.json.tmp.{}.{}", std::process::id(), seq));
        let bytes = serde_json::to_vec(guard).map_err(|e| format!("serialize failed: {e}"))?;
        {
            let mut f = File::create(&tmp_path).map_err(|e| format!("open tmp failed: {e}"))?;
            if let Err(e) = f.write_all(&bytes) {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("write tmp failed: {e}"));
            }
            if let Err(e) = f.sync_all() {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("sync tmp failed: {e}"));
            }
        }
        if db_path.is_file() {
            let _ = fs::copy(&db_path, &bak_path);
        }

        let mut last_err = None;
        for attempt in 0..5 {
            match fs::rename(&tmp_path, &db_path) {
                Ok(()) => return Ok(()),
                Err(e) if e.kind() == ErrorKind::PermissionDenied && attempt < 4 => {
                    last_err = Some(e);
                    std::thread::sleep(Duration::from_millis(30));
                }
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
            }
        }
        let _ = fs::remove_file(&tmp_path);
        Err(format!(
            "rename tmp failed: {}",
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        ))
    }

    pub fn configured_directory(&self) -> Option<String> {
        let guard = self.lock_library();
        if let Some(ref dir) = guard.default_directory {
            if Path::new(dir).is_dir() {
                return Some(dir.clone());
            }
        }
        None
    }

    pub fn allowed_root_paths(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        {
            let guard = self.lock_library();
            if let Some(ref d) = guard.default_directory {
                if let Ok(c) = fs::canonicalize(d) {
                    roots.push(c);
                }
            }
            for r in &guard.allowed_roots {
                if let Ok(c) = fs::canonicalize(r) {
                    if !roots.contains(&c) {
                        roots.push(c);
                    }
                }
            }
            if !guard.soulseek.download_dir.is_empty() {
                if let Ok(c) = fs::canonicalize(&guard.soulseek.download_dir) {
                    if !roots.contains(&c) {
                        roots.push(c);
                    }
                }
            }
        }
        roots
    }

    pub fn resolve_track_path(
        &self,
        tid: Option<u64>,
        raw_path: Option<&str>,
    ) -> Option<(Option<u64>, PathBuf)> {
        let roots = self.allowed_root_paths();
        if let Some(id) = tid {
            let candidate = {
                let g = self.lock_library();
                g.tracks.get(&id).map(|t| t.full_path.clone())
            };
            if let Some(p) = candidate {
                if let Some(canon) = is_allowed_media_path(Path::new(&p), &roots) {
                    return Some((Some(id), canon));
                }
            }
        }
        if let Some(rp) = raw_path {
            if let Some(canon) = is_allowed_media_path(Path::new(rp), &roots) {
                let maybe_tid = {
                    let g = self.lock_library();
                    g.path_to_tid
                        .get(&canon.to_string_lossy().into_owned())
                        .copied()
                };
                return Some((maybe_tid, canon));
            }
        }
        None
    }
}

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn has_audio_extension(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    AUDIO_EXTS.contains(&lower.as_str())
}

pub fn is_allowed_media_path(path: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    if path.as_os_str().is_empty() || roots.is_empty() {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    if !has_audio_extension(path) {
        return None;
    }
    let canon = fs::canonicalize(path).ok()?;
    let canon_meta = fs::symlink_metadata(&canon).ok()?;
    if !canon_meta.is_file() {
        return None;
    }
    let inside = roots.iter().any(|root| {
        fs::canonicalize(root)
            .map(|r| canon.starts_with(&r))
            .unwrap_or(false)
    });
    if inside {
        Some(canon)
    } else {
        None
    }
}

pub fn format_filesize(bytes: u64) -> String {
    if bytes >= 1024 * 1024 * 1024 {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    } else if bytes >= 1024 * 1024 {
        format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    #[test]
    fn rejects_traversal_symlink_and_non_audio() {
        let base = std::env::temp_dir().join(format!("cachy_state_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("music");
        let outside = base.join("secret");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let valid = root.join("track.flac");
        let non_audio = root.join("notes.txt");
        let outside_audio = outside.join("hidden.mp3");
        File::create(&valid).unwrap();
        File::create(&non_audio).unwrap();
        File::create(&outside_audio).unwrap();

        let roots = vec![fs::canonicalize(&root).unwrap()];
        assert!(is_allowed_media_path(&valid, &roots).is_some());
        assert!(is_allowed_media_path(&non_audio, &roots).is_none());
        let traversal = root.join("..").join("secret").join("hidden.mp3");
        assert!(is_allowed_media_path(&traversal, &roots).is_none());

        #[cfg(unix)]
        {
            let link = root.join("sym.mp3");
            std::os::unix::fs::symlink(&outside_audio, &link).unwrap();
            assert!(is_allowed_media_path(&link, &roots).is_none());
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn restores_backup_when_primary_library_json_is_corrupted() {
        let base = std::env::temp_dir().join(format!("cachy_bak_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let data = base.join("data");
        let cache = base.join("cache");
        let st = AppState::with_dirs(data.clone(), cache.clone()).unwrap();

        {
            let mut g = st.lock_library();
            g.playlists.push(PlaylistRecord {
                id: 1,
                name: "Saved Mix".to_string(),
                track_ids: vec![],
                revision: 1,
                created_at: 1,
                updated_at: 1,
            });
            g.next_plid = 2;
            st.save_library(&g).unwrap();
            g.playlists[0].name = "Updated Mix".to_string();
            g.playlists[0].revision = 2;
            st.save_library(&g).unwrap();
        }

        // Corrupt primary library.json
        fs::write(data.join("library.json"), b"{corrupt json").unwrap();
        let recovered = AppState::with_dirs(data, cache).unwrap();
        let g = recovered.lock_library();
        assert_eq!(g.playlists.len(), 1);
        assert_eq!(g.playlists[0].name, "Saved Mix");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn does_not_preassign_home_music_or_audio_directory() {
        let base = std::env::temp_dir().join(format!("cachy_nodir_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let data = base.join("data");
        let cache = base.join("cache");
        let custom_dir = base.join("selected_music");
        fs::create_dir_all(&custom_dir).unwrap();

        let st = AppState::with_dirs(data, cache).unwrap();
        assert!(st.configured_directory().is_none());
        assert!(st.allowed_root_paths().is_empty());

        {
            let mut g = st.lock_library();
            g.default_directory = Some(custom_dir.to_string_lossy().into_owned());
            st.save_library(&g).unwrap();
        }
        assert!(st.configured_directory().is_some());
        assert_eq!(st.allowed_root_paths(), vec![fs::canonicalize(&custom_dir).unwrap()]);

        let _ = fs::remove_dir_all(&base);
    }
}
