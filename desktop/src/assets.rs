include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

pub fn asset_with_headers(path_with_query: &str) -> Option<(&'static str, &'static [u8], &'static str)> {
    let (clean_path, query) = match path_with_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_with_query, None),
    };
    let normalized = if clean_path == "/" || clean_path.is_empty() {
        "/index.html"
    } else {
        clean_path
    };
    let (mime, bytes) = lookup(normalized)?;
    let has_version = query
        .map(|q| q.split('&').any(|part| part.starts_with("v=")))
        .unwrap_or(false);
    let cache_control = if normalized == "/index.html" || normalized == "/sw.js" {
        "no-cache, no-store, must-revalidate"
    } else if has_version {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=3600"
    };
    Some((mime, bytes, cache_control))
}
