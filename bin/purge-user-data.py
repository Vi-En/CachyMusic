#!/usr/bin/env python3
"""Explicit Linux per-user CachyMusic purge. Never erase shared browser profiles or music folders."""
import argparse, json, os, shutil, signal, subprocess, sys, time
from pathlib import Path

BROWSERS=('org.chromium.Chromium','com.google.Chrome','com.brave.Browser','com.microsoft.Edge')

def targets(home):
    config=Path(os.environ.get('XDG_CONFIG_HOME') or home/'.config')
    data=Path(os.environ.get('XDG_DATA_HOME') or home/'.local/share')
    cache=Path(os.environ.get('XDG_CACHE_HOME') or home/'.cache')
    state=Path(os.environ.get('XDG_STATE_HOME') or home/'.local/state')
    names=('cachymusic','CachyMusic','org.cachymusic.desktop','cachymusic-desktop')
    dirs=[base/name for base in (config,data,cache,state,home/'.config',home/'.local/share',home/'.cache',home/'.local/state') for name in names]
    dirs += [home/'.var/app'/app/'data/cachymusic-browser' for app in BROWSERS]
    rt=os.environ.get('XDG_RUNTIME_DIR')
    if rt and Path(rt).is_dir():
        for entry in Path(rt).iterdir():
            low=entry.name.lower()
            if low.startswith('cachymusic') or low.startswith('org.cachymusic.desktop'):
                dirs.append(entry)
    fb=Path('/tmp/CachyMusicFallback')
    try:
        if fb.lstat().st_uid==os.getuid():dirs.append(fb)
    except OSError:pass
    files=[home/'.local/bin/cachymusic',home/'.local/bin/cachymusic-uninstall']
    sizes=('16x16','24x24','32x32','48x48','64x64','128x128','256x256','512x512','scalable')
    for base in (data,home/'.local/share'):
        for d in ('cachymusic.desktop','CachyMusic.desktop','org.cachymusic.desktop.desktop'):
            files.append(base/'applications'/d)
        for p in ('cachymusic.png','CachyMusic.png'):
            files.append(base/'pixmaps'/p)
        for sz in sizes:
            for ic in ('cachymusic.png','cachymusic.svg','CachyMusic.png','org.cachymusic.desktop.png'):
                files.append(base/'icons/hicolor'/sz/'apps'/ic)
    return sorted(set(dirs+files),key=str)

def profile_processes(home):
    # Only exact dedicated browser profiles; do not kill general browser sessions.
    profiles={str(home/'.config/cachymusic'),'/var/data/cachymusic-browser'} | {str(home/'.var/app'/a/'data/cachymusic-browser') for a in BROWSERS}
    result=[]
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            if proc.stat().st_uid != os.getuid(): continue
            args=(proc/'cmdline').read_bytes().split(b'\0')
            if any(os.fsdecode(arg) in {'--user-data-dir='+v for v in profiles} for arg in args):
                result.append(int(proc.name))
        except (OSError, ValueError): pass
    return result

def native_processes():
    """Find running native CachyMusic desktop processes owned by the current user."""
    self_pid=os.getpid()
    result=[]
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            pid=int(proc.name)
            if pid==self_pid or proc.stat().st_uid != os.getuid():continue
            exe_match=False
            try:
                exe_match=Path(os.readlink(proc/'exe')).name.lower() in ('cachymusic','cachymusic-desktop')
            except OSError:pass
            comm_match=(proc/'comm').read_text(errors='ignore').strip().lower() in ('cachymusic','cachymusic-deskt')
            if exe_match or comm_match:result.append(pid)
        except (OSError, ValueError):pass
    return result

def refresh_desktop_caches(home):
    data=Path(os.environ.get('XDG_DATA_HOME') or home/'.local/share')
    apps=data/'applications'
    icons=data/'icons/hicolor'
    if apps.is_dir() and shutil.which('update-desktop-database'):
        subprocess.run(['update-desktop-database',str(apps)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    if icons.is_dir() and shutil.which('gtk-update-icon-cache'):
        subprocess.run(['gtk-update-icon-cache',str(icons)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)

def remove(path):
    # Refuse symlinked ancestors. Unlink a symlink itself without following it.
    if any(p.is_symlink() for p in path.parents): raise RuntimeError(f'Symlinked parent; review manually: {path}')
    if path.is_symlink() or path.is_file(): path.unlink()
    elif path.is_dir(): shutil.rmtree(path)

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('-y','--yes',action='store_true',help='Confirm permanent deletion of app-owned data and installation files');p.add_argument('-n','--dry-run',action='store_true');p.add_argument('--flatpak-id',action='append',default=[],help='Explicit CachyMusic Flatpak application ID (not a browser ID)');a=p.parse_args()
    if os.getuid()==0 and not a.dry_run:p.error('Run as the actual desktop user, not root.')
    home=Path.home(); paths=targets(home); flatpak=shutil.which('flatpak')
    if a.flatpak_id:
        import re
        for app in a.flatpak_id:
            if not re.fullmatch(r'[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*){2,}',app) or app in BROWSERS or 'cachymusic' not in app.lower():p.error('Refusing non-CachyMusic or invalid Flatpak ID: '+app)
            paths.append(home/'.var/app'/app)
    if a.dry_run:
        for path in paths:
            if path.exists() or path.is_symlink():print('Would remove:',path)
        for app in a.flatpak_id:print('Would uninstall user Flatpak:',app)
        return
    if not a.yes:
        if sys.stdin.isatty():
            existing=[path for path in paths if path.exists() or path.is_symlink()]
            print('This will permanently remove CachyMusic user data and desktop entries:')
            for path in existing:print('  -',path)
            ans=input('Continue? [y/N]: ').strip().lower()
            if ans not in ('y','yes'):sys.exit('Cancelled by user.')
        else:
            p.error('Use --dry-run first, then --yes to confirm irreversible removal.')
    for path in paths:
        if not path.is_absolute() or any(p.is_symlink() for p in path.parents):
            p.error(f'Nonabsolute path or symlinked parent; review manually: {path}')
    if a.flatpak_id and not flatpak:p.error('Flatpak is unavailable; cannot verify or remove selected installations.')
    # Source launcher has authenticated stop protocol. Fail closed if it cannot stop.
    state=Path(os.environ.get('XDG_STATE_HOME') or home/'.local/state')/'cachymusic'
    if (state/'launcher-session.json').exists():
        subprocess.run([sys.executable,str(Path(__file__).with_name('desktop-launcher.py')),'--stop'],check=True)
    for app in a.flatpak_id:
        if subprocess.run([flatpak,'info','--system',app],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0:
            raise RuntimeError(f'System Flatpak still installed: {app}. Remove through your package manager before purging.')
    for app in a.flatpak_id:
        subprocess.run([flatpak,'kill',app],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        # The user install is removable without touching system-wide installations.
        if subprocess.run([flatpak,'info','--user',app],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0:
            subprocess.run([flatpak,'uninstall','--user','--delete-data','--noninteractive',app],check=True)
    for pid in native_processes():
        try:os.kill(pid,signal.SIGTERM)
        except ProcessLookupError:pass
    for _ in range(30):
        if not native_processes():break
        time.sleep(.1)
    for pid in profile_processes(home):
        try:os.kill(pid,signal.SIGTERM)
        except ProcessLookupError:pass
    for _ in range(50):
        if not profile_processes(home):break
        time.sleep(.1)
    else:raise RuntimeError('Dedicated browser processes still running; close them and retry.')
    for path in paths:
        if path.exists() or path.is_symlink():remove(path);print('Removed:',path)
    refresh_desktop_caches(home)
    remaining=[str(p) for p in paths if p.exists() or p.is_symlink()]
    if remaining:raise RuntimeError('Residual paths: '+', '.join(remaining))
    print('Known per-user CachyMusic paths removed. Check package manager, explicitly selected portable builds, custom paths and shared browser site data separately.')

if __name__=='__main__':
    try:main()
    except (OSError,RuntimeError,subprocess.SubprocessError) as e:sys.exit('Purge incomplete: '+str(e))
