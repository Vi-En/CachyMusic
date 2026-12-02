use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ImageReader, Limits};
use lofty::file::TaggedFileExt;
use lofty::picture::MimeType;
use lofty::probe::Probe;
use lru::LruCache;
use rayon::prelude::*;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Cursor, Write};
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

const MAX_L1_BYTES: usize = 64 * 1024 * 1024;
const MAX_L1_ITEM_BYTES: usize = 8 * 1024 * 1024;
const MAX_L2_BYTES: u64 = 256 * 1024 * 1024;
const TARGET_L2_BYTES: u64 = 200 * 1024 * 1024;
const MAX_EMBEDDED_PIC_BYTES: usize = 20 * 1024 * 1024;
const THUMB_MAX_EDGE: u32 = 128;

static ART_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub struct CachedArt {
    pub mime: &'static str,
    pub bytes: Arc<Vec<u8>>,
    pub etag: String,
}

struct L1Cache {
    map: LruCache<String, CachedArt>,
    total_bytes: usize,
}

impl L1Cache {
    fn new() -> Self {
        Self {
            map: LruCache::new(NonZeroUsize::new(4096).unwrap()),
            total_bytes: 0,
        }
    }

    fn get(&mut self, key: &str) -> Option<CachedArt> {
        self.map.get(key).cloned()
    }

    fn put(&mut self, key: String, val: CachedArt) {
        let size = val.bytes.len();
        if size > MAX_L1_ITEM_BYTES {
            return;
        }
        if let Some(prev) = self.map.pop(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes.len());
        }
        while self.total_bytes + size > MAX_L1_BYTES {
            let Some((_, evicted)) = self.map.pop_lru() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(evicted.bytes.len());
        }
        self.total_bytes += size;
        self.map.put(key, val);
    }

    fn remove_tid(&mut self, tid: u64) {
        let prefix = format!("{tid}:");
        let keys: Vec<String> = self
            .map
            .iter()
            .filter_map(|(k, _)| if k.starts_with(&prefix) { Some(k.clone()) } else { None })
            .collect();
        for k in keys {
            if let Some(ev) = self.map.pop(&k) {
                self.total_bytes = self.total_bytes.saturating_sub(ev.bytes.len());
            }
        }
    }
}

pub struct ArtworkEngine {
    disk_dir: PathBuf,
    l1: Mutex<L1Cache>,
    tid_locks: Vec<Mutex<()>>,
    prune_running: AtomicBool,
    disk_writes: AtomicU64,
}

impl ArtworkEngine {
    pub fn new(cache_root: &Path) -> Self {
        let disk_dir = cache_root.join("artwork");
        let _ = fs::create_dir_all(&disk_dir);
        let mut tid_locks = Vec::with_capacity(64);
        for _ in 0..64 {
            tid_locks.push(Mutex::new(()));
        }
        Self {
            disk_dir,
            l1: Mutex::new(L1Cache::new()),
            tid_locks,
            prune_running: AtomicBool::new(false),
            disk_writes: AtomicU64::new(0),
        }
    }

    fn bucket_dir(&self, tid: u64) -> PathBuf {
        self.disk_dir.join(format!("{:02x}", (tid % 256) as u8))
    }

    fn lock_tid(&self, tid: u64) -> std::sync::MutexGuard<'_, ()> {
        let idx = (tid as usize) % self.tid_locks.len();
        self.tid_locks[idx]
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub fn invalidate(&self, tid: u64) {
        let _guard = self.lock_tid(tid);
        if let Ok(mut g) = self.l1.lock() {
            g.remove_tid(tid);
        }
        for dir in [self.bucket_dir(tid), self.disk_dir.clone()] {
            if let Ok(entries) = fs::read_dir(&dir) {
                let prefix = format!("{tid}_");
                for e in entries.filter_map(Result::ok) {
                    if let Some(name) = e.file_name().to_str() {
                        if name.starts_with(&prefix) {
                            let _ = fs::remove_file(e.path());
                        }
                    }
                }
            }
        }
    }

    pub fn put_staged(&self, tid: u64, hash: &str, raw_bytes: &[u8], raw_mime: &'static str) {
        let _guard = self.lock_tid(tid);
        for thumb in [false, true] {
            let variant = if thumb { "t128" } else { "full" };
            let key = format!("{tid}:{variant}");
            let (final_bytes, final_mime, ext) = if thumb {
                if let Some(resized) = encode_fast_thumb(raw_bytes, THUMB_MAX_EDGE) {
                    (resized, "image/jpeg", "jpg")
                } else {
                    (raw_bytes.to_vec(), raw_mime, "bin")
                }
            } else {
                (raw_bytes.to_vec(), raw_mime, "bin")
            };
            let disk_path = self.disk_file_path(tid, hash, variant, ext);
            self.write_disk_file(&disk_path, &final_bytes);
            let art = CachedArt {
                mime: final_mime,
                etag: format!("\"{hash}-{variant}\""),
                bytes: Arc::new(final_bytes),
            };
            if let Ok(mut g) = self.l1.lock() {
                g.put(key, art);
            }
        }
    }

    pub fn get_or_build(
        &self,
        tid: u64,
        audio_path: &Path,
        thumb: bool,
        hint_hash: Option<&str>,
    ) -> Option<CachedArt> {
        let variant = if thumb { "t128" } else { "full" };
        let key = format!("{tid}:{variant}");

        // Fast lock-free-friendly L1 lookup before acquiring per-tid decode lock
        {
            let mut g = self.l1.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = g.get(&key) {
                return Some(hit);
            }
        }

        let _tid_guard = self.lock_tid(tid);

        // Double-check L1 after acquiring per-tid lock
        {
            let mut g = self.l1.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = g.get(&key) {
                return Some(hit);
            }
        }

        // L2 disk lookup when hint_hash is present (checking .jpg then .bin for thumbs)
        if let Some(h) = hint_hash {
            let candidates: Vec<&str> = if thumb { vec!["jpg", "bin"] } else { vec!["bin"] };
            for ext in candidates {
                let disk_path = self.disk_file_path(tid, h, variant, ext);
                if let Ok(bytes) = fs::read(&disk_path) {
                    if !bytes.is_empty() {
                        let mime = detect_image_mime(&bytes);
                        let art = CachedArt {
                            mime,
                            etag: format!("\"{h}-{variant}\""),
                            bytes: Arc::new(bytes),
                        };
                        let mut g = self.l1.lock().unwrap_or_else(|e| e.into_inner());
                        g.put(key, art.clone());
                        return Some(art);
                    }
                }
            }
        }

        let (raw_bytes, raw_mime) = extract_cover_bytes(audio_path)?;
        let hash = hint_hash
            .filter(|h| !h.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| compute_cover_hash(&raw_bytes));

        let (final_bytes, final_mime, ext) = if thumb {
            if let Some(resized) = encode_fast_thumb(&raw_bytes, THUMB_MAX_EDGE) {
                (resized, "image/jpeg", "jpg")
            } else {
                (raw_bytes, raw_mime, "bin")
            }
        } else {
            (raw_bytes, raw_mime, "bin")
        };

        let disk_path = self.disk_file_path(tid, &hash, variant, ext);
        if !disk_path.exists() {
            self.write_disk_file(&disk_path, &final_bytes);
        }

        let art = CachedArt {
            mime: final_mime,
            etag: format!("\"{hash}-{variant}\""),
            bytes: Arc::new(final_bytes),
        };
        {
            let mut g = self.l1.lock().unwrap_or_else(|e| e.into_inner());
            g.put(key, art.clone());
        }
        Some(art)
    }

    pub fn warm_batch(&self, items: Vec<(u64, PathBuf, Option<String>)>) {
        items.into_par_iter().for_each(|(tid, path, hash)| {
            let _ = self.get_or_build(tid, &path, true, hash.as_deref());
        });
    }

    fn disk_file_path(&self, tid: u64, hash: &str, variant: &str, ext: &str) -> PathBuf {
        let safe_hash: String = hash
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(32)
            .collect();
        self.bucket_dir(tid)
            .join(format!("{tid}_{safe_hash}_{variant}.{ext}"))
    }

    fn write_disk_file(&self, disk_path: &Path, bytes: &[u8]) {
        let Some(parent) = disk_path.parent() else {
            return;
        };
        let _ = fs::create_dir_all(parent);
        let seq = ART_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = parent.join(format!("art_{}_{}.tmp", std::process::id(), seq));
        if let Ok(mut f) = File::create(&tmp_path) {
            if f.write_all(bytes).is_ok() {
                if fs::rename(&tmp_path, disk_path).is_err() {
                    let _ = fs::remove_file(&tmp_path);
                } else {
                    let writes = self.disk_writes.fetch_add(1, Ordering::Relaxed);
                    if writes % 64 == 63 {
                        self.spawn_prune_if_needed();
                    }
                }
            } else {
                let _ = fs::remove_file(&tmp_path);
            }
        }
    }

    fn spawn_prune_if_needed(&self) {
        if self
            .prune_running
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        let dir = self.disk_dir.clone();
        // Reset via drop guard inside worker thread? Since we don't store Arc<Self>, do synchronous quick check if called in test or keep flag tied safely.
        // Here we perform bounded eviction directly off the hot path or inline on every 64th write if fast.
        self.prune_l2_with_budget(MAX_L2_BYTES, TARGET_L2_BYTES);
        self.prune_running.store(false, Ordering::Release);
        let _ = dir;
    }

    pub fn prune_l2_with_budget(&self, max_bytes: u64, target_bytes: u64) -> u64 {
        let mut entries_list: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
        let mut total: u64 = 0;

        let mut stack = vec![self.disk_dir.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else {
                continue;
            };
            for ent in rd.filter_map(Result::ok) {
                let p = ent.path();
                let Ok(meta) = fs::symlink_metadata(&p) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() {
                    stack.push(p);
                } else if meta.is_file() {
                    let sz = meta.len();
                    let mt = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                    total = total.saturating_add(sz);
                    entries_list.push((mt, sz, p));
                }
            }
        }

        if total <= max_bytes {
            return total;
        }

        entries_list.sort_by_key(|(mt, _, _)| *mt);
        for (_, sz, p) in entries_list {
            if total <= target_bytes {
                break;
            }
            if fs::remove_file(&p).is_ok() {
                total = total.saturating_sub(sz);
            }
        }
        total
    }
}

pub fn compute_cover_hash(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let d = hasher.finalize();
    format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        d[0], d[1], d[2], d[3], d[4], d[5]
    )
}

pub fn find_folder_cover(audio_path: &Path) -> Option<PathBuf> {
    let parent = audio_path.parent()?;
    for stem in ["cover", "folder", "front", "album", "Cover", "Folder"] {
        for ext in ["jpg", "jpeg", "png", "webp"] {
            let cand = parent.join(format!("{stem}.{ext}"));
            if let Ok(meta) = fs::symlink_metadata(&cand) {
                if !meta.file_type().is_symlink()
                    && meta.is_file()
                    && meta.len() > 0
                    && meta.len() <= MAX_EMBEDDED_PIC_BYTES as u64
                {
                    return Some(cand);
                }
            }
        }
    }
    None
}

fn extract_cover_bytes(audio_path: &Path) -> Option<(Vec<u8>, &'static str)> {
    if let Ok(tf) = Probe::open(audio_path).and_then(|p| p.read()) {
        if let Some(tag) = tf.primary_tag().or_else(|| tf.first_tag()) {
            if let Some(pic) = tag.pictures().first() {
                let raw = pic.data();
                if raw.is_empty() || raw.len() > MAX_EMBEDDED_PIC_BYTES {
                    return None;
                }
                let bytes = raw.to_vec();
                let mime = match pic.mime_type() {
                    Some(MimeType::Png) => "image/png",
                    Some(MimeType::Gif) => "image/gif",
                    Some(MimeType::Jpeg) => "image/jpeg",
                    _ => detect_image_mime(&bytes),
                };
                return Some((bytes, mime));
            }
        }
    }
    let folder = find_folder_cover(audio_path)?;
    let bytes = fs::read(&folder).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_EMBEDDED_PIC_BYTES {
        return None;
    }
    let mime = detect_image_mime(&bytes);
    Some((bytes, mime))
}

pub fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else {
        "image/jpeg"
    }
}

pub fn validate_image_dimensions(raw: &[u8]) -> Result<(u32, u32), String> {
    let mut reader = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .map_err(|_| "Unsupported artwork format".to_string())?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let (w, h) = reader
        .into_dimensions()
        .map_err(|_| "Invalid or oversized artwork dimensions".to_string())?;
    if w == 0 || h == 0 || w > 8192 || h > 8192 || (w as u64) * (h as u64) > 16_000_000 {
        return Err("Artwork exceeds 8192px / 16MP safety limit".to_string());
    }
    Ok((w, h))
}

fn encode_fast_thumb(raw: &[u8], max_edge: u32) -> Option<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().ok()?;
    let w = img.width();
    let h = img.height();
    let resized = if w > max_edge || h > max_edge {
        img.resize(max_edge, max_edge, FilterType::Triangle)
    } else {
        img
    };
    let rgb = resized.to_rgb8();
    let mut out = Vec::with_capacity(8192);
    let mut enc = JpegEncoder::new_with_quality(&mut out, 82);
    enc.encode_image(&rgb).ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};
    use std::time::Instant;

    #[test]
    fn generates_thumb_and_achieves_sub_millisecond_l1_hit() {
        let base = std::env::temp_dir().join(format!("cachy_art_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let img = RgbImage::from_pixel(512, 512, Rgb([42, 128, 220]));
        let cover_path = base.join("cover.jpg");
        img.save(&cover_path).unwrap();
        let fake_audio = base.join("01.flac");
        File::create(&fake_audio).unwrap();

        let engine = ArtworkEngine::new(&base);
        let first = engine.get_or_build(7, &fake_audio, true, None).unwrap();
        assert_eq!(first.mime, "image/jpeg");
        assert!(first.bytes.len() < 16384);

        let t0 = Instant::now();
        for _ in 0..100 {
            let hit = engine.get_or_build(7, &fake_audio, true, None).unwrap();
            assert_eq!(hit.etag, first.etag);
        }
        let elapsed = t0.elapsed();
        assert!(elapsed.as_millis() < 50, "100 L1 hits took {:?}", elapsed);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_oversized_image_bomb_dimensions_and_prunes_sharded_l2() {
        // Synthetic PNG header claiming 20000x20000 pixels (decompression bomb)
        let mut fake_png = Vec::new();
        fake_png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        fake_png.extend_from_slice(&13u32.to_be_bytes());
        fake_png.extend_from_slice(b"IHDR");
        fake_png.extend_from_slice(&20000u32.to_be_bytes());
        fake_png.extend_from_slice(&20000u32.to_be_bytes());
        fake_png.extend_from_slice(&[8, 2, 0, 0, 0]);
        fake_png.extend_from_slice(&0u32.to_be_bytes());
        assert!(validate_image_dimensions(&fake_png).is_err());
        assert!(encode_fast_thumb(&fake_png, 128).is_none());

        let base = std::env::temp_dir().join(format!("cachy_art_prune_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let eng = ArtworkEngine::new(&base);
        for tid in 1u64..=10 {
            eng.put_staged(tid, "abc", &vec![0xAA; 1024], "image/jpeg");
        }
        let after = eng.prune_l2_with_budget(4096, 2048);
        assert!(after <= 2048);
        let _ = fs::remove_dir_all(&base);
    }
}
