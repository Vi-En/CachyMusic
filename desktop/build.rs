use std::env;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
    paths.sort();
    for p in paths {
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.starts_with('.') {
            continue;
        }
        if p.is_dir() {
            collect_files(root, &p, out);
        } else if p.is_file() {
            if let Ok(rel) = p.strip_prefix(root) {
                let web = format!("/{}", rel.to_string_lossy().replace('\\', "/"));
                out.push((web, p));
            }
        }
    }
}

fn mime_for(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".wasm") {
        "application/wasm"
    } else {
        "application/octet-stream"
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo_root = manifest_dir.parent().unwrap().canonicalize().unwrap();
    let mut entries: Vec<(String, PathBuf)> = Vec::new();

    for root_file in ["index.html", "manifest.json", "sw.js", "LICENSE", "THIRD-PARTY-NOTICES.md"] {
        let p = repo_root.join(root_file);
        if p.is_file() {
            println!("cargo:rerun-if-changed={}", p.display());
            entries.push((format!("/{root_file}"), p));
        }
    }
    for sub in ["scripts", "stylesheets", "resources"] {
        let d = repo_root.join(sub);
        if d.is_dir() {
            println!("cargo:rerun-if-changed={}", d.display());
            collect_files(&repo_root, &d, &mut entries);
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let dest = out_dir.join("embedded_assets.rs");
    let mut f = File::create(&dest).unwrap();
    writeln!(f, "pub fn lookup(path: &str) -> Option<(&'static str, &'static [u8])> {{").unwrap();
    writeln!(f, "    match path {{").unwrap();
    for (web, abs) in &entries {
        println!("cargo:rerun-if-changed={}", abs.display());
        let mime = mime_for(web);
        let abs_str = abs.to_string_lossy().replace('\\', "/");
        writeln!(
            f,
            "        {:?} => Some(({:?}, include_bytes!({:?}))),",
            web, mime, abs_str
        )
        .unwrap();
    }
    writeln!(f, "        _ => None,").unwrap();
    writeln!(f, "    }}").unwrap();
    writeln!(f, "}}").unwrap();

    tauri_build::build();
}
