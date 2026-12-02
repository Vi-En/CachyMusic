use std::collections::BTreeSet;
use std::fs;
use std::io::{self, IsTerminal, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::Duration;

extern "C" {
    fn getuid() -> u32;
    fn geteuid() -> u32;
    fn kill(pid: i32, sig: i32) -> i32;
}

const APP_DIR_NAMES: &[&str] = &["CachyMusic", "cachymusic", "org.cachymusic.desktop", "cachymusic-desktop"];
const DESKTOP_FILES: &[&str] = &["cachymusic.desktop", "CachyMusic.desktop", "org.cachymusic.desktop.desktop"];
const ICON_SIZES: &[&str] = &["16x16", "24x24", "32x32", "48x48", "64x64", "128x128", "256x256", "512x512", "scalable"];
const ICON_NAMES: &[&str] = &["cachymusic.png", "cachymusic.svg", "CachyMusic.png", "org.cachymusic.desktop.png"];
const LEGACY_BROWSERS: &[&str] = &[
    "org.chromium.Chromium",
    "com.google.Chrome",
    "com.brave.Browser",
    "com.microsoft.Edge",
];
const SYSTEM_DEB_BIN: &str = "/usr/bin/cachymusic";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootInstallKind {
    AppImage(PathBuf),
    PortableDir(PathBuf),
    SystemDebPackage,
}

#[derive(Debug, Clone)]
pub struct UninstallEnv {
    pub home: PathBuf,
    pub xdg_config: PathBuf,
    pub xdg_data: PathBuf,
    pub xdg_cache: PathBuf,
    pub xdg_state: PathBuf,
    pub xdg_runtime: Option<PathBuf>,
    pub tmp_dir: Option<PathBuf>,
    pub appimage_env: Option<PathBuf>,
    pub current_exe: Option<PathBuf>,
    pub uid: u32,
}

impl UninstallEnv {
    pub fn from_host() -> Option<Self> {
        let home = dirs::home_dir()?;
        Some(Self::for_user(
            home,
            unsafe { getuid() },
            true,
        ))
    }

    pub fn for_user(home: PathBuf, uid: u32, use_host_env: bool) -> Self {
        let env_path = |key: &str, fallback: PathBuf| -> PathBuf {
            if use_host_env {
                if let Some(v) = std::env::var_os(key).filter(|v| !v.is_empty()) {
                    return PathBuf::from(v);
                }
            }
            fallback
        };
        Self {
            xdg_config: env_path("XDG_CONFIG_HOME", home.join(".config")),
            xdg_data: env_path("XDG_DATA_HOME", home.join(".local/share")),
            xdg_cache: env_path("XDG_CACHE_HOME", home.join(".cache")),
            xdg_state: env_path("XDG_STATE_HOME", home.join(".local/state")),
            xdg_runtime: if use_host_env {
                std::env::var_os("XDG_RUNTIME_DIR")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
            } else {
                let rt = PathBuf::from(format!("/run/user/{uid}"));
                rt.is_dir().then_some(rt)
            },
            tmp_dir: Some(std::env::temp_dir()),
            appimage_env: if use_host_env {
                std::env::var_os("APPIMAGE")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
            } else {
                None
            },
            current_exe: std::env::current_exe().ok(),
            uid,
            home,
        }
    }
}

fn parse_passwd_user(contents: &str, username: &str) -> Option<(u32, PathBuf)> {
    for line in contents.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = trimmed.split(':').collect();
        if parts.len() >= 6 && parts[0] == username {
            if let Ok(uid) = parts[2].parse::<u32>() {
                let home = PathBuf::from(parts[5]);
                if home.is_absolute() {
                    return Some((uid, home));
                }
            }
        }
    }
    None
}

fn resolve_sudo_user_env() -> Option<UninstallEnv> {
    if unsafe { geteuid() } != 0 {
        return None;
    }
    let user = std::env::var("SUDO_USER").ok()?;
    let user = user.trim();
    if user.is_empty() || user == "root" {
        return None;
    }
    let passwd = fs::read_to_string("/etc/passwd").ok()?;
    let (uid, home) = parse_passwd_user(&passwd, user)?;
    Some(UninstallEnv::for_user(home, uid, false))
}

#[derive(Debug, Clone, Default)]
pub struct UninstallPlan {
    pub user_targets: Vec<PathBuf>,
    pub root_install: Option<RootInstallKind>,
}

/// Handle `cachymusic uninstall` / `--uninstall` CLI invocations before GUI startup.
pub fn maybe_handle_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let first = args.first()?.as_str();
    if !matches!(first, "uninstall" | "--uninstall") {
        return None;
    }

    let mut yes = false;
    let mut dry_run = false;
    let mut keep_binary = false;
    for arg in args.iter().skip(1) {
        match arg.as_str() {
            "--yes" | "-y" => yes = true,
            "--dry-run" | "-n" => dry_run = true,
            "--keep-binary" => keep_binary = true,
            "--help" | "-h" => {
                print_help();
                return Some(0);
            }
            other => {
                eprintln!("Unknown uninstall option: {other}");
                print_help();
                return Some(2);
            }
        }
    }

    let Some(env) = UninstallEnv::from_host() else {
        eprintln!("Could not resolve user home directory.");
        return Some(1);
    };

    let sudo_env = resolve_sudo_user_env();
    match run_uninstall_for(&env, sudo_env.as_ref(), yes, dry_run, keep_binary) {
        Ok(()) => Some(0),
        Err(msg) => {
            eprintln!("Uninstall failed: {msg}");
            Some(1)
        }
    }
}

fn print_help() {
    println!("Usage: cachymusic uninstall [--dry-run] [--yes] [--keep-binary]");
    println!("Removes CachyMusic app files, desktop entries, icons, cache, and config.");
    println!("External user Music and Downloads folders outside app storage are preserved.");
}

pub fn collect_targets(env: &UninstallEnv, keep_binary: bool) -> UninstallPlan {
    let mut paths: BTreeSet<PathBuf> = BTreeSet::new();

    let xdg_bases = [
        env.xdg_config.clone(),
        env.xdg_data.clone(),
        env.xdg_cache.clone(),
        env.xdg_state.clone(),
        env.home.join(".config"),
        env.home.join(".local/share"),
        env.home.join(".cache"),
        env.home.join(".local/state"),
    ];
    for base in &xdg_bases {
        for name in APP_DIR_NAMES {
            paths.insert(base.join(name));
        }
    }

    for browser in LEGACY_BROWSERS {
        paths.insert(env.home.join(".var/app").join(browser).join("data/cachymusic-browser"));
    }

    paths.insert(env.home.join(".local/bin/cachymusic"));
    paths.insert(env.home.join(".local/bin/cachymusic-uninstall"));

    for data_base in [&env.xdg_data, &env.home.join(".local/share")] {
        for desktop in DESKTOP_FILES {
            paths.insert(data_base.join("applications").join(desktop));
        }
        for pix in ["cachymusic.png", "CachyMusic.png"] {
            paths.insert(data_base.join("pixmaps").join(pix));
        }
        for size in ICON_SIZES {
            for icon in ICON_NAMES {
                paths.insert(data_base.join("icons/hicolor").join(size).join("apps").join(icon));
            }
        }
    }

    if let Some(rt) = &env.xdg_runtime {
        if let Ok(entries) = fs::read_dir(rt) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if name.starts_with("cachymusic") || name.starts_with("org.cachymusic.desktop") {
                    paths.insert(entry.path());
                }
            }
        }
    }

    if let Some(tmp) = &env.tmp_dir {
        let fb = tmp.join("CachyMusicFallback");
        if let Ok(meta) = fs::symlink_metadata(&fb) {
            if meta.uid() == env.uid {
                paths.insert(fb);
            }
        }
    }

    let root_install = if keep_binary {
        None
    } else {
        detect_root_install(env)
    };

    UninstallPlan {
        user_targets: paths.into_iter().collect(),
        root_install,
    }
}

fn detect_root_install(env: &UninstallEnv) -> Option<RootInstallKind> {
    if let Some(appimage) = &env.appimage_env {
        let name = appimage.file_name()?.to_string_lossy().to_ascii_lowercase();
        if name.contains("cachymusic") && (appimage.exists() || fs::symlink_metadata(appimage).is_ok()) {
            return Some(RootInstallKind::AppImage(appimage.clone()));
        }
    }

    if let Some(exe) = &env.current_exe {
        let canon = fs::canonicalize(exe).unwrap_or_else(|_| exe.clone());
        if canon == Path::new(SYSTEM_DEB_BIN) || is_deb_installed() && exe == Path::new(SYSTEM_DEB_BIN) {
            return Some(RootInstallKind::SystemDebPackage);
        }
        if let Some(parent) = canon.parent() {
            if is_portable_install_dir(parent, &env.home) {
                return Some(RootInstallKind::PortableDir(parent.to_path_buf()));
            }
        }
    }

    None
}

fn is_portable_install_dir(dir: &Path, home: &Path) -> bool {
    if !dir.is_dir() || dir.join(".git").exists() {
        return false;
    }
    let protected = [
        PathBuf::from("/"),
        PathBuf::from("/bin"),
        PathBuf::from("/opt"),
        PathBuf::from("/tmp"),
        PathBuf::from("/usr"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/usr/local"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/home"),
        home.to_path_buf(),
        home.join(".local"),
        home.join(".local/bin"),
        home.join(".local/share"),
    ];
    if protected.iter().any(|p| p == dir) {
        return false;
    }
    let dir_name = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if !dir_name.starts_with("cachymusic") {
        return false;
    }
    let has_bin = dir.join("cachymusic").is_file() || dir.join("CachyMusic").is_file();
    let has_marker = ["README-Linux.txt", "cachymusic.desktop", "uninstall.sh", "cachymusic.png"]
        .iter()
        .any(|m| dir.join(m).exists());
    has_bin && has_marker
}

fn is_deb_installed() -> bool {
    Command::new("dpkg-query")
        .args(["-W", "-f=${Status}", "cachymusic"])
        .output()
        .map(|o| {
            o.status.success()
                && String::from_utf8_lossy(&o.stdout).contains("install ok installed")
        })
        .unwrap_or(false)
}

fn has_symlinked_ancestor(path: &Path) -> bool {
    let mut cur = path.parent();
    while let Some(p) = cur {
        if let Ok(meta) = fs::symlink_metadata(p) {
            if meta.file_type().is_symlink() {
                return true;
            }
        }
        cur = p.parent();
    }
    false
}

fn remove_path_safely(path: &Path) -> Result<bool, String> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(false);
    };
    if !path.is_absolute() || has_symlinked_ancestor(path) {
        return Err(format!("Refusing path with symlinked parent: {}", path.display()));
    }
    if meta.file_type().is_symlink() || meta.is_file() {
        fs::remove_file(path).map_err(|e| format!("{}: {e}", path.display()))?;
        return Ok(true);
    }
    if meta.is_dir() {
        fs::remove_dir_all(path).map_err(|e| format!("{}: {e}", path.display()))?;
        return Ok(true);
    }
    Ok(false)
}

fn stop_running_instances(uid: u32) {
    let self_pid = std::process::id();
    let Ok(entries) = fs::read_dir("/proc") else {
        return;
    };
    let mut pids: Vec<i32> = Vec::new();
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if pid == self_pid {
            continue;
        }
        let proc_dir = entry.path();
        let Ok(meta) = fs::metadata(&proc_dir) else {
            continue;
        };
        if meta.uid() != uid {
            continue;
        }
        let exe_matches = fs::read_link(proc_dir.join("exe"))
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()))
            .map(|n| matches!(n.as_str(), "cachymusic" | "cachymusic-desktop"))
            .unwrap_or(false);
        let comm_matches = fs::read_to_string(proc_dir.join("comm"))
            .ok()
            .map(|c| {
                let s = c.trim().to_ascii_lowercase();
                s == "cachymusic" || s == "cachymusic-deskt"
            })
            .unwrap_or(false);
        if exe_matches || comm_matches {
            pids.push(pid as i32);
        }
    }

    if pids.is_empty() {
        return;
    }
    for &pid in &pids {
        unsafe {
            kill(pid, 15);
        }
    }
    for _ in 0..30 {
        thread::sleep(Duration::from_millis(100));
        if pids.iter().all(|&p| !PathBuf::from(format!("/proc/{p}")).exists()) {
            return;
        }
    }
    for &pid in &pids {
        if PathBuf::from(format!("/proc/{pid}")).exists() {
            unsafe {
                kill(pid, 9);
            }
        }
    }
}

fn refresh_desktop_caches(env: &UninstallEnv) {
    let app_dir = env.xdg_data.join("applications");
    if app_dir.is_dir() {
        let _ = Command::new("update-desktop-database").arg(&app_dir).output();
    }
    let icon_dir = env.xdg_data.join("icons/hicolor");
    if icon_dir.is_dir() {
        let _ = Command::new("gtk-update-icon-cache").arg(&icon_dir).output();
    }
}

fn confirm_or_fail(plan: &UninstallPlan, yes: bool) -> Result<(), String> {
    if yes {
        return Ok(());
    }
    if !io::stdin().is_terminal() {
        return Err("Re-run with --yes to confirm permanent removal (or --dry-run to preview).".to_string());
    }
    println!("This will permanently remove all CachyMusic app data and installation files:");
    for p in &plan.user_targets {
        if fs::symlink_metadata(p).is_ok() {
            println!("  - {}", p.display());
        }
    }
    match &plan.root_install {
        Some(RootInstallKind::AppImage(p)) => println!("  - {} (AppImage)", p.display()),
        Some(RootInstallKind::PortableDir(p)) => println!("  - {} (portable root directory)", p.display()),
        Some(RootInstallKind::SystemDebPackage) => println!("  - system package: cachymusic (dpkg --purge)"),
        None => {}
    }
    print!("Continue? [y/N]: ");
    io::stdout().flush().map_err(|e| e.to_string())?;
    let mut input = String::new();
    io::stdin().read_line(&mut input).map_err(|e| e.to_string())?;
    if matches!(input.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
        Ok(())
    } else {
        Err("Cancelled by user.".to_string())
    }
}

#[cfg(test)]
pub fn run_uninstall(env: &UninstallEnv, yes: bool, dry_run: bool, keep_binary: bool) -> Result<(), String> {
    run_uninstall_for(env, None, yes, dry_run, keep_binary)
}

pub fn run_uninstall_for(
    env: &UninstallEnv,
    sudo_env: Option<&UninstallEnv>,
    yes: bool,
    dry_run: bool,
    keep_binary: bool,
) -> Result<(), String> {
    let mut plan = collect_targets(env, keep_binary);
    if let Some(extra) = sudo_env {
        let extra_plan = collect_targets(extra, true);
        let merged: BTreeSet<PathBuf> = plan
            .user_targets
            .into_iter()
            .chain(extra_plan.user_targets)
            .collect();
        plan.user_targets = merged.into_iter().collect();
    }

    if dry_run {
        for p in &plan.user_targets {
            if fs::symlink_metadata(p).is_ok() {
                println!("Would remove: {}", p.display());
            }
        }
        match &plan.root_install {
            Some(RootInstallKind::AppImage(p)) => println!("Would remove AppImage: {}", p.display()),
            Some(RootInstallKind::PortableDir(p)) => println!("Would remove portable folder: {}", p.display()),
            Some(RootInstallKind::SystemDebPackage) => println!("Would purge deb package: cachymusic"),
            None => {}
        }
        return Ok(());
    }

    confirm_or_fail(&plan, yes)?;
    stop_running_instances(env.uid);
    if let Some(extra) = sudo_env {
        stop_running_instances(extra.uid);
    }

    for path in &plan.user_targets {
        if remove_path_safely(path)? {
            println!("Removed: {}", path.display());
        }
    }

    refresh_desktop_caches(env);
    if let Some(extra) = sudo_env {
        refresh_desktop_caches(extra);
    }

    match &plan.root_install {
        Some(RootInstallKind::AppImage(p)) => {
            if remove_path_safely(p)? {
                println!("Removed AppImage: {}", p.display());
            }
        }
        Some(RootInstallKind::PortableDir(dir)) => {
            if remove_path_safely(dir)? {
                println!("Removed portable installation: {}", dir.display());
            }
        }
        Some(RootInstallKind::SystemDebPackage) => {
            let euid = unsafe { geteuid() };
            let status = if euid == 0 {
                Command::new("dpkg").args(["--purge", "cachymusic"]).status()
            } else if io::stdin().is_terminal() {
                Command::new("sudo").args(["dpkg", "--purge", "cachymusic"]).status()
            } else {
                Command::new("pkexec").args(["dpkg", "--purge", "cachymusic"]).status()
            };
            match status {
                Ok(st) if st.success() => println!("Purged deb package: cachymusic"),
                Ok(st) => return Err(format!("dpkg --purge exited with {st}")),
                Err(e) => return Err(format!("Failed to purge deb package: {e}")),
            }
        }
        None => {}
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    fn make_sandbox(name: &str) -> (PathBuf, UninstallEnv) {
        let base = std::env::temp_dir().join(format!("cachy_uninst_test_{name}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let home = base.join("home");
        let xdg_config = base.join("cfg");
        let xdg_data = base.join("data");
        let xdg_cache = base.join("cache");
        let xdg_state = base.join("state");
        let xdg_runtime = base.join("run");
        let tmp_dir = base.join("tmp");
        for d in [&home, &xdg_config, &xdg_data, &xdg_cache, &xdg_state, &xdg_runtime, &tmp_dir] {
            fs::create_dir_all(d).unwrap();
        }
        let env = UninstallEnv {
            home,
            xdg_config,
            xdg_data,
            xdg_cache,
            xdg_state,
            xdg_runtime: Some(xdg_runtime),
            tmp_dir: Some(tmp_dir),
            appimage_env: None,
            current_exe: None,
            uid: unsafe { getuid() },
        };
        (base, env)
    }

    #[test]
    fn dry_run_leaves_all_files_and_uninstall_erases_app_only() {
        let (base, env) = make_sandbox("xdg");
        let app_dirs = [
            env.xdg_config.join("CachyMusic"),
            env.xdg_data.join("org.cachymusic.desktop"),
            env.xdg_cache.join("CachyMusic"),
            env.xdg_state.join("cachymusic"),
        ];
        for d in &app_dirs {
            fs::create_dir_all(d).unwrap();
            File::create(d.join("state.db")).unwrap();
        }
        let desktop = env.xdg_data.join("applications/cachymusic.desktop");
        let icon = env.xdg_data.join("icons/hicolor/256x256/apps/cachymusic.png");
        let rt_sock = env.xdg_runtime.as_ref().unwrap().join("cachymusic.sock");
        let fallback = env.tmp_dir.as_ref().unwrap().join("CachyMusicFallback");
        let external_music = env.home.join("Music");
        fs::create_dir_all(desktop.parent().unwrap()).unwrap();
        fs::create_dir_all(icon.parent().unwrap()).unwrap();
        fs::create_dir_all(&fallback).unwrap();
        fs::create_dir_all(&external_music).unwrap();
        File::create(&desktop).unwrap();
        File::create(&icon).unwrap();
        File::create(&rt_sock).unwrap();
        File::create(external_music.join("track.flac")).unwrap();

        run_uninstall(&env, false, true, false).unwrap();
        assert!(desktop.exists());
        assert!(app_dirs[0].exists());

        run_uninstall(&env, true, false, false).unwrap();
        for d in &app_dirs {
            assert!(!d.exists(), "expected removed: {}", d.display());
        }
        assert!(!desktop.exists());
        assert!(!icon.exists());
        assert!(!rt_sock.exists());
        assert!(!fallback.exists());
        assert!(external_music.join("track.flac").exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn appimage_self_uninstall_removes_only_appimage_and_app_state() {
        let (base, mut env) = make_sandbox("appimage");
        let dl = base.join("Downloads");
        fs::create_dir_all(&dl).unwrap();
        let appimg = dl.join("CachyMusic-3.0.0-linux-x86_64.AppImage");
        let keep_other = dl.join("other-file.txt");
        File::create(&appimg).unwrap();
        File::create(&keep_other).unwrap();
        env.appimage_env = Some(appimg.clone());

        run_uninstall(&env, true, false, false).unwrap();
        assert!(!appimg.exists());
        assert!(keep_other.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn portable_dir_uninstall_removes_entire_portable_root_directory() {
        let (base, mut env) = make_sandbox("portable");
        let opt = base.join("opt");
        let portable = opt.join("CachyMusic-3.0.0-linux-x86_64");
        let bin = portable.join("cachymusic");
        fs::create_dir_all(portable.join("lib")).unwrap();
        File::create(&bin).unwrap();
        File::create(portable.join("README-Linux.txt")).unwrap();
        File::create(portable.join("lib/libfoo.so")).unwrap();
        env.current_exe = Some(bin);

        run_uninstall(&env, true, false, false).unwrap();
        assert!(!portable.exists());
        assert!(opt.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_passwd_home_resolves_sudo_user_home() {
        let passwd = "root:x:0:0:root:/root:/bin/bash\n# comment\ntestuser:x:1001:1001:Test User:/home/testuser:/bin/bash\n";
        assert_eq!(
            parse_passwd_user(passwd, "testuser"),
            Some((1001, PathBuf::from("/home/testuser")))
        );
        assert_eq!(parse_passwd_user(passwd, "missing"), None);
    }
}
