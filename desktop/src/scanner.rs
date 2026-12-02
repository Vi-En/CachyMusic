use crate::artwork::{compute_cover_hash, find_folder_cover, ArtworkEngine};
use crate::state::{
    format_filesize, has_audio_extension, is_allowed_media_path, AppState, TrackRecord,
};
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

const MAX_SCAN_TRACKS: usize = 500_000;
const MAX_SCAN_DEPTH: usize = 24;

struct DiscoveredFile {
    canon: PathBuf,
    file_size: u64,
    mtime: u64,
}

struct ScanGuard<'a>(&'a std::sync::atomic::AtomicBool);
impl<'a> Drop for ScanGuard<'a> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub struct ExtractedMeta {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    pub year: Option<i32>,
    pub track: Option<String>,
    pub comment: Option<String>,
    pub duration: f64,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub channels: u8,
    pub bit_depth: u8,
    pub format: String,
    pub has_cover: bool,
    pub lyrics: Option<String>,
    pub replay_gain: Option<f64>,
    pub replay_peak: Option<f64>,
    pub artwork_hash: Option<String>,
}

fn clean_opt(s: Option<&str>) -> Option<String> {
    s.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned)
}

fn parse_rg_db(raw: Option<&str>) -> Option<f64> {
    let text = raw?.trim();
    let num_part = text
        .split_whitespace()
        .next()?
        .trim_end_matches("dB")
        .trim_end_matches("db");
    num_part.parse::<f64>().ok()
}

pub fn extract_file_metadata(path: &Path) -> ExtractedMeta {
    extract_file_metadata_inner(path, None)
}

fn extract_file_metadata_inner(
    path: &Path,
    dir_cover_cache: Option<&Mutex<HashMap<PathBuf, Option<String>>>>,
) -> ExtractedMeta {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("AUDIO")
        .to_ascii_uppercase();
    let tagged = Probe::open(path).ok().and_then(|p| p.read().ok());
    let mut meta = ExtractedMeta {
        title: None,
        artist: None,
        album: None,
        genre: None,
        year: None,
        track: None,
        comment: None,
        duration: 0.0,
        bitrate: None,
        sample_rate: None,
        channels: 2,
        bit_depth: 16,
        format: ext.clone(),
        has_cover: false,
        lyrics: None,
        replay_gain: None,
        replay_peak: None,
        artwork_hash: None,
    };

    if let Some(tf) = tagged {
        let props = tf.properties();
        meta.duration = (props.duration().as_secs_f64() * 100.0).round() / 100.0;
        meta.bitrate = props.audio_bitrate().or_else(|| props.overall_bitrate());
        meta.sample_rate = props.sample_rate();
        meta.channels = props.channels().unwrap_or(2);
        meta.bit_depth = props.bit_depth().unwrap_or_else(|| {
            if matches!(meta.sample_rate, Some(sr) if sr >= 88200)
                && (ext == "FLAC" || ext == "WAV" || ext == "ALAC")
            {
                24
            } else {
                16
            }
        });
        let fmt_str = format!("{:?}", tf.file_type()).to_ascii_uppercase();
        if !fmt_str.is_empty() && fmt_str != "CUSTOM" {
            meta.format = match fmt_str.as_str() {
                "MPEG" => "MP3".to_string(),
                "VORBIS" => "OGG".to_string(),
                "MP4" => {
                    if ext == "ALAC" {
                        "ALAC".to_string()
                    } else {
                        "M4A".to_string()
                    }
                }
                other => other.to_string(),
            };
        }

        if let Some(tag) = tf.primary_tag().or_else(|| tf.first_tag()) {
            meta.title = tag.title().as_deref().and_then(|s| clean_opt(Some(s)));
            meta.artist = tag.artist().as_deref().and_then(|s| clean_opt(Some(s)));
            meta.album = tag.album().as_deref().and_then(|s| clean_opt(Some(s)));
            meta.genre = tag.genre().as_deref().and_then(|s| clean_opt(Some(s)));
            meta.year = tag.year().map(|y| y as i32);
            meta.track = tag.track().map(|t| t.to_string());
            meta.comment = tag.comment().as_deref().and_then(|s| clean_opt(Some(s)));
            meta.lyrics = tag
                .get_string(&ItemKey::Lyrics)
                .and_then(|s| clean_opt(Some(s)));
            meta.replay_gain = parse_rg_db(tag.get_string(&ItemKey::ReplayGainTrackGain));
            meta.replay_peak = tag
                .get_string(&ItemKey::ReplayGainTrackPeak)
                .and_then(|v| v.trim().parse::<f64>().ok());
            if let Some(pic) = tag.pictures().first() {
                if pic.data().len() <= 20 * 1024 * 1024 {
                    meta.has_cover = true;
                    meta.artwork_hash = Some(compute_cover_hash(pic.data()));
                }
            }
        }
    }

    if !meta.has_cover {
        if let Some(parent) = path.parent() {
            if let Some(cache) = dir_cover_cache {
                let cached_hit = cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(parent)
                    .cloned();
                if let Some(maybe_hash) = cached_hit {
                    if let Some(h) = maybe_hash {
                        meta.has_cover = true;
                        meta.artwork_hash = Some(h);
                    }
                    return meta;
                }
            }

            let computed_hash = find_folder_cover(path)
                .and_then(|art| fs::read(&art).ok())
                .map(|bytes| compute_cover_hash(&bytes));
            if let Some(cache) = dir_cover_cache {
                cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(parent.to_path_buf(), computed_hash.clone());
            }
            if let Some(h) = computed_hash {
                meta.has_cover = true;
                meta.artwork_hash = Some(h);
            }
        }
    }

    meta
}

pub fn make_track_record(
    tid: u64,
    canon_path: &Path,
    file_size: u64,
    mtime: u64,
    meta: ExtractedMeta,
) -> TrackRecord {
    let full_path = canon_path.to_string_lossy().into_owned();
    let filename = canon_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown")
        .to_string();
    let cover = if meta.has_cover {
        let mut u = format!("php/api/cover.php?tid={tid}");
        if let Some(ref h) = meta.artwork_hash {
            u.push_str("&v=");
            u.push_str(h);
        }
        Some(u)
    } else {
        None
    };

    TrackRecord {
        id: tid,
        tid,
        filename,
        full_path,
        file_size,
        last_modified: mtime,
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        genre: meta.genre,
        year: meta.year,
        track: meta.track,
        duration: meta.duration,
        bitrate: meta.bitrate,
        sample_rate: meta.sample_rate,
        channels: meta.channels,
        bit_depth: meta.bit_depth,
        format: meta.format,
        size: format_filesize(file_size),
        cover,
        has_cover: meta.has_cover,
        lyrics: meta.lyrics,
        replay_gain: meta.replay_gain,
        replay_peak: meta.replay_peak,
        src: format!("php/api/stream.php?tid={tid}"),
        comment: meta.comment,
        artwork_hash: meta.artwork_hash,
    }
}

pub fn scan_directory(
    state: &Arc<AppState>,
    artwork: &Arc<ArtworkEngine>,
    raw_dir: &str,
    preserve_directory: bool,
) -> Result<(String, Vec<TrackRecord>), String> {
    if state
        .scan_in_progress
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return Err("A library scan is already running. Wait for it to finish.".to_string());
    }
    let _scan_guard = ScanGuard(&state.scan_in_progress);

    let dir_path = Path::new(raw_dir.trim());
    let dir_meta = fs::symlink_metadata(dir_path)
        .map_err(|_| "Selected directory does not exist or cannot be read.".to_string())?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Err("Selected path must be a real directory.".to_string());
    }
    let canon_root = fs::canonicalize(dir_path)
        .map_err(|_| "Could not resolve directory path.".to_string())?;
    let canon_root_str = canon_root.to_string_lossy().into_owned();
    let roots = [canon_root.clone()];

    let mut discovered: Vec<DiscoveredFile> = Vec::new();
    for entry in WalkDir::new(&canon_root)
        .max_depth(MAX_SCAN_DEPTH)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        if discovered.len() >= MAX_SCAN_TRACKS {
            break;
        }
        if entry.file_type().is_symlink() || !entry.file_type().is_file() {
            continue;
        }
        let p = entry.path();
        if !has_audio_extension(p) {
            continue;
        }
        let Some(canon) = is_allowed_media_path(p, &roots) else {
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let file_size = meta.len();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        discovered.push(DiscoveredFile {
            canon,
            file_size,
            mtime,
        });
    }

    discovered.sort_by(|a, b| a.canon.cmp(&b.canon));

    // Lightweight snapshot of (tid, file_size, mtime) instead of cloning full TrackRecord + lyrics.
    let existing_index: HashMap<String, (u64, u64, u64)> = {
        let guard = state.lock_library();
        guard
            .path_to_tid
            .iter()
            .filter_map(|(path, tid)| {
                guard
                    .tracks
                    .get(tid)
                    .map(|t| (path.clone(), (*tid, t.file_size, t.last_modified)))
            })
            .collect()
    };

    let mut cached_indices: Vec<(usize, u64)> = Vec::new();
    let mut to_extract: Vec<(usize, DiscoveredFile)> = Vec::new();

    for (idx, item) in discovered.into_iter().enumerate() {
        let key = item.canon.to_string_lossy().into_owned();
        if let Some(&(tid, prev_size, prev_mtime)) = existing_index.get(&key) {
            if prev_size == item.file_size && prev_mtime == item.mtime {
                cached_indices.push((idx, tid));
                continue;
            }
        }
        to_extract.push((idx, item));
    }

    let dir_cover_cache: Mutex<HashMap<PathBuf, Option<String>>> = Mutex::new(HashMap::new());
    let extracted: Vec<(usize, DiscoveredFile, ExtractedMeta)> = to_extract
        .into_par_iter()
        .map(|(idx, item)| {
            let meta = extract_file_metadata_inner(&item.canon, Some(&dir_cover_cache));
            (idx, item, meta)
        })
        .collect();

    let mut combined: Vec<(usize, TrackRecord)> =
        Vec::with_capacity(cached_indices.len() + extracted.len());

    {
        let mut guard = state.lock_library();
        if !preserve_directory {
            guard.default_directory = Some(canon_root_str.clone());
        }
        if !guard.allowed_roots.contains(&canon_root_str) {
            guard.allowed_roots.push(canon_root_str.clone());
        }

        let mut seen_tids = HashSet::with_capacity(cached_indices.len() + extracted.len());
        for (idx, tid) in cached_indices {
            if let Some(rec) = guard.tracks.get(&tid).cloned() {
                seen_tids.insert(tid);
                combined.push((idx, rec));
            }
        }

        for (idx, item, meta) in extracted {
            let path_str = item.canon.to_string_lossy().into_owned();
            let tid = if let Some(&existing_tid) = guard.path_to_tid.get(&path_str) {
                existing_tid
            } else {
                let id = guard.next_tid;
                guard.next_tid += 1;
                id
            };
            seen_tids.insert(tid);
            let record = make_track_record(tid, &item.canon, item.file_size, item.mtime, meta);
            guard.path_to_tid.insert(path_str, tid);
            guard.tracks.insert(tid, record.clone());
            combined.push((idx, record));
        }

        // Prune deleted tracks under the scanned root (and globally if primary directory switched)
        let mut removed_tids = Vec::new();
        for (&tid, tr) in &guard.tracks {
            if seen_tids.contains(&tid) {
                continue;
            }
            let tr_path = Path::new(&tr.full_path);
            let in_scanned_root = tr_path.starts_with(&canon_root);
            if in_scanned_root || (!preserve_directory && !tr_path.is_file()) {
                removed_tids.push((tid, tr.full_path.clone()));
            }
        }
        for (tid, p) in removed_tids {
            guard.tracks.remove(&tid);
            guard.path_to_tid.remove(&p);
        }

        state.save_library(&guard)?;
    }

    combined.sort_by_key(|(idx, _)| *idx);
    let tracks: Vec<TrackRecord> = combined.into_iter().map(|(_, r)| r).collect();

    let warm_list: Vec<(u64, PathBuf, Option<String>)> = tracks
        .iter()
        .filter(|t| t.has_cover)
        .take(48)
        .map(|t| (t.tid, PathBuf::from(&t.full_path), t.artwork_hash.clone()))
        .collect();
    if !warm_list.is_empty() {
        let art = Arc::clone(artwork);
        std::thread::spawn(move || {
            art.warm_batch(warm_list);
        });
    }

    Ok((canon_root_str, tracks))
}

pub fn import_single_track(
    state: &Arc<AppState>,
    artwork: &Arc<ArtworkEngine>,
    path: &Path,
) -> Result<TrackRecord, String> {
    let meta_fs = fs::symlink_metadata(path).map_err(|e| format!("stat failed: {e}"))?;
    if meta_fs.file_type().is_symlink() || !meta_fs.is_file() {
        return Err("Refusing symlink or non-file import".to_string());
    }
    let canon = fs::canonicalize(path).map_err(|e| format!("canonicalize failed: {e}"))?;
    let path_str = canon.to_string_lossy().into_owned();
    let mtime = meta_fs
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let extracted = extract_file_metadata(&canon);

    let record = {
        let mut guard = state.lock_library();
        if let Some(parent) = canon.parent() {
            let pstr = parent.to_string_lossy().into_owned();
            if !guard.allowed_roots.contains(&pstr) {
                guard.allowed_roots.push(pstr);
            }
        }
        let tid = if let Some(&existing_tid) = guard.path_to_tid.get(&path_str) {
            existing_tid
        } else {
            let id = guard.next_tid;
            guard.next_tid += 1;
            id
        };
        let rec = make_track_record(tid, &canon, meta_fs.len(), mtime, extracted);
        guard.path_to_tid.insert(path_str, tid);
        guard.tracks.insert(tid, rec.clone());
        state.save_library(&guard)?;
        rec
    };

    if record.has_cover {
        let art = Arc::clone(artwork);
        let p = PathBuf::from(&record.full_path);
        let tid = record.tid;
        let hash = record.artwork_hash.clone();
        std::thread::spawn(move || {
            let _ = art.get_or_build(tid, &p, true, hash.as_deref());
        });
    }

    Ok(record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    #[test]
    fn scans_large_tree_and_prunes_deleted_files() {
        let base = std::env::temp_dir().join(format!("cachy_scan_large_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let music = base.join("music");
        fs::create_dir_all(&music).unwrap();
        // Create 15,000 zero-byte placeholders across 15 buckets (testing scale, cache hits, and pruning)
        for b in 0..15 {
            let sub = music.join(format!("dir_{b}"));
            fs::create_dir_all(&sub).unwrap();
            for j in 0..1000 {
                File::create(sub.join(format!("song_{j:04}.mp3"))).unwrap();
            }
        }

        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        let art = Arc::new(ArtworkEngine::new(&base.join("cache")));
        let (_, first) = scan_directory(&state, &art, music.to_str().unwrap(), false).unwrap();
        assert_eq!(first.len(), 15_000);

        // Delete 5 files and rescan: should prune down to 14,995 and hit cache cleanly for unchanged files
        for j in 0..5 {
            fs::remove_file(music.join("dir_0").join(format!("song_{j:04}.mp3"))).unwrap();
        }
        let (_, second) = scan_directory(&state, &art, music.to_str().unwrap(), false).unwrap();
        assert_eq!(second.len(), 14_995);
        assert_eq!(state.lock_library().tracks.len(), 14_995);

        let _ = fs::remove_dir_all(&base);
    }
}
