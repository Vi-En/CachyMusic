use crate::artwork::{compute_cover_hash, validate_image_dimensions, ArtworkEngine};
use crate::scanner::{extract_file_metadata, make_track_record};
use crate::state::AppState;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, Tag};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

static META_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
pub struct MetadataEditInput {
    pub tid: u64,
    #[serde(default)]
    pub write_file: Option<bool>,
    #[serde(default)]
    pub title: Option<Value>,
    #[serde(default)]
    pub artist: Option<Value>,
    #[serde(default)]
    pub album: Option<Value>,
    #[serde(default)]
    pub genre: Option<Value>,
    #[serde(default)]
    pub year: Option<Value>,
    #[serde(default)]
    pub track_num: Option<Value>,
    #[serde(default)]
    pub lyrics: Option<Value>,
    #[serde(default)]
    pub comment: Option<Value>,
    #[serde(default)]
    pub cover_data: Option<String>,
}

fn value_to_opt_string(v: &Value, max_len: usize) -> Result<Option<String>, String> {
    match v {
        Value::Null => Ok(None),
        Value::String(s) => {
            if s.len() > max_len {
                return Err("Metadata field exceeds maximum length.".to_string());
            }
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Value::Number(n) => Ok(Some(n.to_string())),
        _ => Err("Invalid metadata field type.".to_string()),
    }
}

fn decode_cover_data_uri(data_uri: &str) -> Result<(Vec<u8>, MimeType), String> {
    let (header, b64) = data_uri
        .split_once(',')
        .ok_or_else(|| "Unsupported artwork encoding".to_string())?;
    let mime = if header.starts_with("data:image/png;base64") {
        MimeType::Png
    } else if header.starts_with("data:image/jpeg;base64")
        || header.starts_with("data:image/jpg;base64")
    {
        MimeType::Jpeg
    } else {
        return Err("Unsupported artwork format (PNG or JPEG required)".to_string());
    };
    let bytes = STANDARD
        .decode(b64.trim())
        .map_err(|_| "Invalid base64 artwork payload".to_string())?;
    if bytes.is_empty() || bytes.len() > 10 * 1024 * 1024 {
        return Err("Artwork exceeds 10 MB limit".to_string());
    }
    validate_image_dimensions(&bytes)?;
    Ok((bytes, mime))
}

pub fn get_metadata(state: &Arc<AppState>, tid: u64) -> Result<Value, (u16, String)> {
    let track = {
        let guard = state.lock_library();
        guard.tracks.get(&tid).cloned()
    }
    .ok_or_else(|| (404, "Track not found.".to_string()))?;

    if state.resolve_track_path(Some(tid), None).is_none() {
        return Err((
            403,
            "Track is outside authorized library directories.".to_string(),
        ));
    }
    Ok(json!({ "success": true, "track": track }))
}

pub fn edit_metadata(
    state: &Arc<AppState>,
    artwork: &Arc<ArtworkEngine>,
    input: MetadataEditInput,
) -> Result<Value, (u16, String)> {
    let Some((_, canon_path)) = state.resolve_track_path(Some(input.tid), None) else {
        return Err((
            404,
            "Track not found or outside authorized directories.".to_string(),
        ));
    };

    // Validate all supplied fields upfront before any disk writes.
    let title = input
        .title
        .as_ref()
        .map(|v| value_to_opt_string(v, 4096))
        .transpose()
        .map_err(|e| (400, e))?;
    let artist = input
        .artist
        .as_ref()
        .map(|v| value_to_opt_string(v, 4096))
        .transpose()
        .map_err(|e| (400, e))?;
    let album = input
        .album
        .as_ref()
        .map(|v| value_to_opt_string(v, 4096))
        .transpose()
        .map_err(|e| (400, e))?;
    let genre = input
        .genre
        .as_ref()
        .map(|v| value_to_opt_string(v, 4096))
        .transpose()
        .map_err(|e| (400, e))?;
    let year = input
        .year
        .as_ref()
        .map(|v| value_to_opt_string(v, 32))
        .transpose()
        .map_err(|e| (400, e))?
        .map(|opt| match opt {
            None => Ok(None),
            Some(s) => match s.parse::<i32>() {
                Ok(y) if (1..=9999).contains(&y) => Ok(Some(y)),
                _ => Err((400, "Year must be between 1 and 9999.".to_string())),
            },
        })
        .transpose()?;
    let track_num = input
        .track_num
        .as_ref()
        .map(|v| value_to_opt_string(v, 50))
        .transpose()
        .map_err(|e| (400, e))?;
    let lyrics = input
        .lyrics
        .as_ref()
        .map(|v| value_to_opt_string(v, 262_144))
        .transpose()
        .map_err(|e| (400, e))?;
    let comment = input
        .comment
        .as_ref()
        .map(|v| value_to_opt_string(v, 4096))
        .transpose()
        .map_err(|e| (400, e))?;

    let decoded_cover = match input.cover_data.as_deref() {
        Some(uri) if !uri.trim().is_empty() => {
            Some(decode_cover_data_uri(uri).map_err(|e| (400, e))?)
        }
        _ => None,
    };

    let write_file = input.write_file.unwrap_or(false);
    let mut tag_write_success = false;

    if write_file {
        write_tags_to_audio_file_safe(
            &canon_path,
            title.as_ref().map(|x| x.as_deref()),
            artist.as_ref().map(|x| x.as_deref()),
            album.as_ref().map(|x| x.as_deref()),
            genre.as_ref().map(|x| x.as_deref()),
            year.map(|x| x.map(|y| y as u32)),
            track_num.as_ref().map(|x| x.as_deref()),
            lyrics.as_ref().map(|x| x.as_deref()),
            comment.as_ref().map(|x| x.as_deref()),
            decoded_cover.as_ref(),
        )
        .map_err(|e| (409, e))?;
        tag_write_success = true;
    }

    // Preserve previously staged library-only artwork on text-only edits.
    if write_file || decoded_cover.is_some() {
        artwork.invalidate(input.tid);
    }

    let updated = {
        let mut guard = state.lock_library();
        let prev = guard
            .tracks
            .get(&input.tid)
            .cloned()
            .ok_or_else(|| (404, "Track not found.".to_string()))?;

        let mut next = if write_file {
            let fs_meta = fs::symlink_metadata(&canon_path)
                .map_err(|_| (409, "Audio file unavailable after tag update".to_string()))?;
            let mtime = fs_meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(prev.last_modified);
            let extracted = extract_file_metadata(&canon_path);
            make_track_record(input.tid, &canon_path, fs_meta.len(), mtime, extracted)
        } else {
            prev
        };

        if let Some(v) = title {
            next.title = v;
        }
        if let Some(v) = artist {
            next.artist = v;
        }
        if let Some(v) = album {
            next.album = v;
        }
        if let Some(v) = genre {
            next.genre = v;
        }
        if let Some(v) = year {
            next.year = v;
        }
        if let Some(v) = track_num {
            next.track = v;
        }
        if let Some(v) = lyrics {
            next.lyrics = v;
        }
        if let Some(v) = comment {
            next.comment = v;
        }
        if let Some((ref bytes, ref mime)) = decoded_cover {
            let h = compute_cover_hash(bytes);
            let mime_str = match mime {
                MimeType::Png => "image/png",
                _ => "image/jpeg",
            };
            artwork.put_staged(input.tid, &h, bytes, mime_str);
            next.has_cover = true;
            next.artwork_hash = Some(h.clone());
            next.cover = Some(format!("php/api/cover.php?tid={}&v={h}", input.tid));
        }

        let backup = guard.tracks.insert(input.tid, next.clone());
        if let Err(e) = state.save_library(&guard) {
            if let Some(old) = backup {
                guard.tracks.insert(input.tid, old);
            }
            return Err((503, format!("Failed saving library: {e}")));
        }
        next
    };

    Ok(json!({
        "success": true,
        "message": if write_file { "Metadata and audio file tags updated." } else { "Library metadata updated." },
        "track": updated,
        "tagWriteAttempted": write_file,
        "tagWriteSuccess": tag_write_success
    }))
}

#[allow(clippy::too_many_arguments)]
fn write_tags_to_audio_file_safe(
    path: &Path,
    title: Option<Option<&str>>,
    artist: Option<Option<&str>>,
    album: Option<Option<&str>>,
    genre: Option<Option<&str>>,
    year: Option<Option<u32>>,
    track_num: Option<Option<&str>>,
    lyrics: Option<Option<&str>>,
    comment: Option<Option<&str>>,
    cover: Option<&(Vec<u8>, MimeType)>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Missing parent directory".to_string())?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("tmp");
    let seq = META_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".cachy_tag_{}_{}.{}",
        std::process::id(),
        seq,
        ext
    ));

    fs::copy(path, &tmp_path).map_err(|e| format!("Failed staging audio file copy: {e}"))?;

    let write_res = (|| -> Result<(), String> {
        let mut tagged_file = Probe::open(&tmp_path)
            .and_then(|p| p.read())
            .map_err(|e| format!("Cannot open audio tags: {e}"))?;

        let tag_type = tagged_file.primary_tag_type();
        if tagged_file.primary_tag().is_none() {
            tagged_file.insert_tag(Tag::new(tag_type));
        }
        let tag = tagged_file
            .primary_tag_mut()
            .ok_or_else(|| "No writable metadata container available".to_string())?;

        if let Some(v) = title {
            match v {
                Some(s) => tag.set_title(s.to_string()),
                None => tag.remove_title(),
            }
        }
        if let Some(v) = artist {
            match v {
                Some(s) => tag.set_artist(s.to_string()),
                None => tag.remove_artist(),
            }
        }
        if let Some(v) = album {
            match v {
                Some(s) => tag.set_album(s.to_string()),
                None => tag.remove_album(),
            }
        }
        if let Some(v) = genre {
            match v {
                Some(s) => tag.set_genre(s.to_string()),
                None => tag.remove_genre(),
            }
        }
        if let Some(v) = year {
            match v {
                Some(y) => tag.set_year(y),
                None => tag.remove_year(),
            }
        }
        if let Some(v) = track_num {
            let cleaned = v.and_then(|s| {
                s.split('/')
                    .next()
                    .and_then(|n| n.trim().parse::<u32>().ok())
            });
            match cleaned {
                Some(n) => tag.set_track(n),
                None => tag.remove_track(),
            }
        }
        if let Some(v) = comment {
            match v {
                Some(s) => tag.set_comment(s.to_string()),
                None => tag.remove_comment(),
            }
        }
        if let Some(v) = lyrics {
            tag.remove_key(&ItemKey::Lyrics);
            if let Some(s) = v {
                tag.insert_text(ItemKey::Lyrics, s.to_string());
            }
        }
        if let Some((bytes, mime)) = cover {
            let pic = Picture::new_unchecked(
                PictureType::CoverFront,
                Some(mime.clone()),
                None,
                bytes.clone(),
            );
            tag.set_picture(0, pic);
        }

        tagged_file
            .save_to_path(&tmp_path, WriteOptions::default())
            .map_err(|e| format!("Failed writing audio file tags: {e}"))?;

        Probe::open(&tmp_path)
            .and_then(|p| p.read())
            .map_err(|e| format!("Audio file verification failed after tag write: {e}"))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    for attempt in 0..5 {
        match fs::rename(&tmp_path, path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::PermissionDenied && attempt < 4 => {
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Audio file is locked or read-only: {e}"));
            }
        }
    }
    let _ = fs::remove_file(&tmp_path);
    Err("Failed replacing audio file after tag write.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scanner::{extract_file_metadata, make_track_record};
    use std::fs::File;

    #[test]
    fn text_only_edit_preserves_staged_cover() {
        let base = std::env::temp_dir().join(format!("cachy_meta_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let music = base.join("music");
        fs::create_dir_all(&music).unwrap();
        let file_path = music.join("song.flac");
        File::create(&file_path).unwrap();

        let state = Arc::new(AppState::with_dirs(base.join("data"), base.join("cache")).unwrap());
        let art = Arc::new(ArtworkEngine::new(&base.join("cache")));
        {
            let mut g = state.lock_library();
            let canon = fs::canonicalize(&file_path).unwrap();
            let canon_root = fs::canonicalize(&music).unwrap();
            g.allowed_roots
                .push(canon_root.to_string_lossy().into_owned());
            let rec = make_track_record(1, &canon, 0, 0, extract_file_metadata(&canon));
            g.path_to_tid
                .insert(canon.to_string_lossy().into_owned(), 1);
            g.tracks.insert(1, rec);
        }

        // Stage library-only cover
        art.put_staged(1, "deadbeef", &[0x89, 0x50, 0x4E, 0x47], "image/png");
        let input = MetadataEditInput {
            tid: 1,
            write_file: Some(false),
            title: Some(json!("New Title")),
            artist: None,
            album: None,
            genre: None,
            year: Some(json!(2026)),
            track_num: None,
            lyrics: None,
            comment: None,
            cover_data: None,
        };
        let res = edit_metadata(&state, &art, input).unwrap();
        assert_eq!(res["track"]["title"], json!("New Title"));
        let still_cached = art.get_or_build(1, Path::new(&file_path), true, Some("deadbeef"));
        assert!(still_cached.is_some());

        let _ = fs::remove_dir_all(&base);
    }
}
