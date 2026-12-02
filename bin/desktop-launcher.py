#!/usr/bin/env python3
"""Source-mode desktop launcher. Owns child processes; no raw static server fallback."""
import argparse
import errno
import json
import hashlib
import hmac
import tempfile
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request
import webbrowser

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = os.name == 'nt'
HOME = Path.home()
STATE = (Path(os.environ.get('LOCALAPPDATA', HOME / 'AppData/Local')) / 'CachyMusic' / 'Launcher' if WINDOWS else
         Path(os.environ.get('XDG_STATE_HOME', HOME / '.local/state')) / 'cachymusic')
STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
SESSION = STATE / 'launcher-session.json'
STOP = STATE / 'launcher-stop'
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def source_version():
    return json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']

def assert_matching_session(active):
    # Old sessions remain stoppable, but cannot masquerade as an upgraded build.
    if active.get('version') != source_version() or active.get('root') != str(ROOT):
        raise RuntimeError('A different CachyMusic build is running. Close its player, run --stop, then start this build again.')
    if os.environ.get('CACHY_PORT') and int(os.environ['CACHY_PORT']) not in (active['port'], active.get('requested_port',active['port'])):
        raise RuntimeError('The running service uses a different port. Run --stop before changing it.')
    for key, field in [('CACHYMUSIC_DATA_DIR', 'data'), ('CACHYMUSIC_CACHE_DIR', 'cache')]:
        if os.environ.get(key) and os.path.normcase(str(Path(os.environ[key]).resolve())) != os.path.normcase(active.get(field, '')):
            raise RuntimeError('The running service uses different storage. Run --stop before changing it.')


def read_session():
    try:
        data = json.loads(SESSION.read_text())
        if 1 <= int(data['port']) <= 65535 and len(data['instance']) == 48:
            return data
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return None


def health(port, instance, token=""):
    try:
        with HTTP.open(urllib.request.Request(f'http://127.0.0.1:{port}/php/api/launcher_health.php', headers={'X-Cachy-App-Token':token}), timeout=.4) as reply:
            data = json.load(reply)
            return data == {'app': 'CachyMusic', 'instance': instance}
    except (OSError, ValueError):
        return False


def active_session():
    data = read_session()
    return data if data and health(data['port'], data['instance'], data.get('token','')) else None


def choose_port():
    # Prefer the established origin; fall back only when its port is occupied.
    default = os.environ.get('CACHY_PORT')
    if not default:
        try:
            default = (STATE / 'port').read_text().strip()
        except OSError:
            default = '8000'
    port = int(default)
    if not 1 <= port <= 65535:
        raise ValueError('CACHY_PORT must be between 1 and 65535')
    return port


def require_free(port):
    with socket.socket() as sock:
        # Match the POSIX PHP server's reuse policy: an orderly shutdown can
        # leave TCP TIME_WAIT entries even though no listener owns the port.
        # Do not enable SO_REUSEPORT or loosen Windows exclusive binding.
        if not WINDOWS: sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(('127.0.0.1', port))


def nearest_free_port(preferred, excluded=()):
    # Symmetric bounded search, upward tie-break. The service must still prove
    # its identity after binding; probing alone does not reserve a port.
    for delta in range(65):
        for port in ([preferred] if delta == 0 else [preferred + delta, preferred - delta]):
            if port in excluded or not 1 <= port <= 65535:
                continue
            try:
                require_free(port)
                return port
            except OSError as error:
                if error.errno not in (errno.EADDRINUSE, errno.EACCES): raise
    # A saturated neighborhood is not a startup failure. Let the kernel select
    # an ephemeral candidate; this is still advisory until PHP binds and proves ownership.
    for _ in range(16):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            candidate = sock.getsockname()[1]
        if candidate not in excluded: return candidate
    raise RuntimeError('Unable to select a free loopback port.')


def project_runtime_paths(name):
    suffix = '.exe' if WINDOWS else ''
    roots = [
        ROOT / 'runtime',
        ROOT / 'packaged-runtime',
        ROOT,
    ]
    candidates = []
    for base in roots:
        if name == 'php':
            candidates.extend([
                base / 'php' / ('php' + suffix),
                base / 'php-runtime' / ('php' + suffix),
                base / 'php' / 'bin' / ('php' + suffix),
            ])
        elif name == 'node':
            candidates.extend([
                base / 'node' / ('node' + suffix),
                base / 'node-runtime' / ('node' + suffix),
                base / 'node' / 'bin' / ('node' + suffix),
            ])
    return candidates


def find_php():
    if WINDOWS:
        for path in [ROOT / 'php-win/php.exe', *project_runtime_paths('php')]:
            if path.is_file():
                return str(path)
    else:
        for path in project_runtime_paths('php'):
            if path.is_file():
                return str(path)
    return shutil.which('php')


def find_node():
    for path in project_runtime_paths('node'):
        if path.is_file():
            return str(path)
    return shutil.which('node')


def php_ini_path(php_executable):
    php_path = Path(php_executable).resolve()
    candidates = [
        php_path.parent / 'php.ini',
        php_path.parent.parent / 'php.ini',
        ROOT / 'runtime' / 'php' / 'php.ini',
        ROOT / 'php' / 'php.ini',
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def php_command(php_executable):
    ini = php_ini_path(php_executable)
    if ini is None:
        return [php_executable]
    return [php_executable, '-n', '-c', str(ini)]


def clean_runtime_env(env, php_executable=None):
    env = dict(env)
    env.pop('PHPRC', None)
    env.pop('PHP_INI_SCAN_DIR', None)
    if php_executable:
        ini = php_ini_path(php_executable)
        if ini is not None:
            env['PHPRC'] = str(ini.parent)
            env['PHP_INI_SCAN_DIR'] = ''
    return env


def lock_file():
    lock = (STATE / 'launcher.lock').open('a+b')
    if WINDOWS:
        import msvcrt
        lock.seek(0)
        if not lock.read(1):
            lock.write(b'0'); lock.flush()
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return lock


def terminate(child):
    if not WINDOWS:
        # PHP's POSIX worker processes share the owned child process group.
        try: os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError: pass
    if child.poll() is None:
        if WINDOWS: child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            if WINDOWS: child.kill()
            else:
                try: os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError: pass
            child.wait()


def serve(port):
    lock = lock_file()
    children = []
    instance = secrets.token_hex(24)
    token = secrets.token_hex(32)
    stopping = False
    def on_stop(*_):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGTERM, on_stop)
    signal.signal(signal.SIGINT, on_stop)
    def launch(args, env, name):
        log = (STATE / (name + '.log')).open('wb')
        try:
            child = subprocess.Popen(args, cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=not WINDOWS)
        finally:
            log.close()
        children.append(child)
        return child
    try:
        requested_port = port
        port = nearest_free_port(port)
        if port != requested_port:
            print(f'Port {requested_port} occupied; using {port}. Browser-local data remains at the old origin.', file=sys.stderr, flush=True)
        php = find_php()
        if not php:
            raise RuntimeError('PHP 8.1+ is required; no unrestricted static server will be started.')
        php_cmd = php_command(php)
        env = clean_runtime_env(dict(os.environ, CACHYMUSIC_LAUNCH_INSTANCE=instance, CACHYMUSIC_LOCAL_TOKEN=token, CACHYMUSIC_BROWSER_SESSION='1', CACHYMUSIC_MANAGED_SERVICES='1', CACHYMUSIC_SOULSEEK_DISABLED='1'), php)
        env.pop('PHP_CLI_SERVER_WORKERS', None)
        env.pop('CACHYMUSIC_LOOKUP_KEY', None)
        if not WINDOWS: env['PHP_CLI_SERVER_WORKERS'] = '4'  # Managed process group.
        env.pop('CACHYMUSIC_MPRIS_ACTIVE', None)
        use_mpris = not WINDOWS and env.get('CACHYMUSIC_MPRIS') == '1' and subprocess.run([sys.executable, '-c', 'import dbus; from gi.repository import GLib; dbus.SessionBus()'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
        if use_mpris: env['CACHYMUSIC_MPRIS_ACTIVE'] = '1' 
        # Validate runtime and both storage roots before starting any child service.
        subprocess.run([*php_cmd, '-r', 'if (PHP_VERSION_ID < 80100) { fwrite(STDERR, "PHP 8.1+ required\\n"); exit(1); }'], cwd=ROOT, env=env, check=True, timeout=10)
        for key, function in [('CACHYMUSIC_DATA_DIR', 'cachy_data_dir'), ('CACHYMUSIC_CACHE_DIR', 'cachy_cache_dir')]:
            env[key] = subprocess.check_output([*php_cmd, '-r', f'require "php/platform.php"; echo {function}();'], cwd=ROOT, env=env, timeout=10).decode('utf-8').strip()
        # Use PHP's authoritative bounded descriptor reader, not an independent
        # unbounded JSON decode in the supervisor. Never repair existing bytes.
        preflight = subprocess.run([*php_cmd, '-r', 'require "php/storage.php"; exit(Storage::preflightLibrary()?0:1);'], cwd=ROOT, env=env, timeout=15, capture_output=True)
        if preflight.returncode != 0:
            raise RuntimeError('Existing library.json is unsafe, invalid or exceeds its configured limit. Back up the profile and inspect it before starting; it has not been changed.')
        node = find_node()
        peer = None
        peer_endpoint = None
        peer_failures = 0
        peer_retry_at = 0.0
        peer_started = 0.0
        peer_health_at = 0.0
        peer_health_misses = 0
        if node and (ROOT / 'server/soulseek-service.js').is_file() and subprocess.run([node, '-e', "if(+process.versions.node.split('.')[0]<22||typeof require('slsk-client').SlskClient!=='function')process.exit(1)"], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
            preferred_peer = int(env.get('CACHYMUSIC_SOULSEEK_PORT', '12339'))
            env['CACHYMUSIC_SOULSEEK_TOKEN'] = secrets.token_hex(32)
            peer_endpoint = Path(env['CACHYMUSIC_CACHE_DIR']) / f'soulseek-{instance}.json'
            env['CACHYMUSIC_SOULSEEK_ENDPOINT'] = str(peer_endpoint)
            env['CACHYMUSIC_SOULSEEK_DISABLED'] = '0'
            def start_peer():
                nonlocal peer, peer_started, peer_retry_at, peer_failures, peer_health_at, peer_health_misses
                peer_endpoint.unlink(missing_ok=True)
                excluded_peer = [port]
                for _attempt in range(8):
                    candidate = None
                    try:
                        slsk_port = nearest_free_port(preferred_peer, excluded_peer)
                        candidate = launch([node, str(ROOT / 'server/soulseek-service.js')], {**env,'CACHYMUSIC_SOULSEEK_PORT':str(slsk_port)}, 'soulseek')
                        for _ in range(30):
                            if candidate.poll() is not None or stopping: break
                            try:
                                req = urllib.request.Request(f'http://127.0.0.1:{slsk_port}/health', headers={'X-Cachy-Local':'1','X-Cachy-Token':env['CACHYMUSIC_SOULSEEK_TOKEN']})
                                with HTTP.open(req, timeout=.3) as reply:
                                    result=json.load(reply)
                                    if result.get('ok') is True and result.get('app')=='CachyMusic' and result.get('instance')==instance:
                                        tmp=peer_endpoint.with_suffix('.tmp')
                                        with os.fdopen(os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600),'w') as f: json.dump({'instance':instance,'port':slsk_port},f)
                                        tmp.replace(peer_endpoint)
                                        env['CACHYMUSIC_SOULSEEK_PORT']=str(slsk_port)
                                        peer=candidate;peer_started=time.monotonic();peer_health_at=peer_started+5;peer_health_misses=0;return
                            except (OSError, ValueError): pass
                            time.sleep(.1)
                        collision=False
                        if candidate.poll() is not None:
                            try: require_free(slsk_port)
                            except OSError as error: collision=error.errno==errno.EADDRINUSE
                            try:
                                with (STATE/'soulseek.log').open('rb') as log: collision=collision or b'eaddrinuse' in log.read(8192).lower()
                            except OSError: pass
                        terminate(candidate)
                        children.remove(candidate)
                        if not collision: break
                        excluded_peer.append(slsk_port)
                    except (OSError,ValueError,RuntimeError):
                        if candidate is not None:
                            terminate(candidate)
                            if candidate in children: children.remove(candidate)
                        break
                peer=None;peer_retry_at=time.monotonic()+min(8,.25*2**peer_failures);peer_failures+=1
            start_peer()
        # Enable the bounded Windows helper only after a real Job Object probe.
        # No implicit runtime download or assumption about nested-job support.
        env.pop('CACHYMUSIC_WINDOWS_PYTHON', None)
        env.pop('CACHYMUSIC_WINDOWS_PROCESS_HELPER', None)
        env.pop('CACHYMUSIC_WINDOWS_REQUIRE_SUPERVISOR', None)
        if WINDOWS:
            env['CACHYMUSIC_WINDOWS_REQUIRE_SUPERVISOR']='1'
            helper=ROOT/'bin/cachymusic-process.py'
            try:
                probe=subprocess.run([sys.executable,str(helper),'--probe'],cwd=ROOT,env=env,capture_output=True,timeout=5)
                if probe.returncode!=0 or probe.stdout.strip()!=b'CMP1':
                    raise RuntimeError('Windows Job Object unavailable')
                env['CACHYMUSIC_WINDOWS_PYTHON']=sys.executable
                env['CACHYMUSIC_WINDOWS_PROCESS_HELPER']=str(helper)
            except (OSError,RuntimeError,subprocess.TimeoutExpired):
                print('Warning: Windows subprocess supervisor unavailable; external PHP tools are disabled for this launch. Core playback and supported PHP-only metadata remain available.',file=sys.stderr,flush=True)
        if WINDOWS: env['CACHYMUSIC_LOOKUP_KEY'] = secrets.token_hex(32)
        # The scan worker is a separate owned process, not a request-spawned daemon.
        if env.get('CACHYMUSIC_DB_ENABLED') != '1' and env.get('CACHYMUSIC_PLAYLIST_SQL') != '1':
            env['CACHYMUSIC_SCAN_SESSION'] = instance
            scan_worker = launch([*php_cmd, str(ROOT/'php/scan_worker.php')], env, 'scan-worker')
        else:
            env.pop('CACHYMUSIC_SCAN_SESSION', None)
            scan_worker = None
        excluded = [int(env['CACHYMUSIC_SOULSEEK_PORT'])] if peer is not None else []
        for attempt in range(8):
            port = nearest_free_port(requested_port, excluded)
            php_child = launch([*php_cmd, '-S', f'127.0.0.1:{port}', 'index.php'], env, 'php-server')
            ready = False
            for _ in range(50):
                if php_child.poll() is not None: break
                if health(port, instance, token): ready = True; break
                time.sleep(.1)
            if ready: break
            if php_child.poll() is None: raise RuntimeError('PHP identity/readiness check failed')
            # Only retry a confirmed port collision; unrelated PHP failures fail closed.
            collision = False
            try: require_free(port)
            except OSError as error: collision = error.errno == errno.EADDRINUSE
            try:
                # The competing listener may have already released its port.
                with (STATE / 'php-server.log').open('rb') as log:
                    collision = collision or b'address already in use' in log.read(8192).lower()
            except OSError: pass
            if collision and attempt < 7:
                excluded.append(port)
                continue
            raise RuntimeError('PHP exited; inspect php-server.log')
        else: raise RuntimeError('Unable to bind the local server')
        if use_mpris:
            launch([sys.executable, str(ROOT/'bin/cachymusic-mpris.py'), '--port', str(port)], env, 'mpris')
        fd, name = tempfile.mkstemp(prefix='launcher-session-', dir=STATE)
        tmp = Path(name)
        try:
            with os.fdopen(fd,'w') as f:
                json.dump({'port':port, 'requested_port':requested_port, 'instance':instance, 'token':token, 'mpris':use_mpris, 'version':source_version(), 'root':str(ROOT), 'data':env['CACHYMUSIC_DATA_DIR'], 'cache':env['CACHYMUSIC_CACHE_DIR']},f)
            tmp.replace(SESSION)
        finally:
            tmp.unlink(missing_ok=True)
        (STATE / 'port').write_text(str(requested_port))
        (STATE / 'last-bound-port').write_text(str(port))
        while not stopping and php_child.poll() is None:
            # Do not tear down playback if optional indexing has failed.
            # Its endpoint reports unavailable/uncertain until an explicit restart.
            try:
                if STOP.read_text() == instance: break
            except OSError: pass
            if peer_endpoint is not None and not stopping:
                if peer is not None and peer.poll() is None and time.monotonic() >= peer_health_at:
                    peer_health_at = time.monotonic() + 5
                    try:
                        request = urllib.request.Request(f"http://127.0.0.1:{env['CACHYMUSIC_SOULSEEK_PORT']}/health", headers={'X-Cachy-Local':'1','X-Cachy-Token':env['CACHYMUSIC_SOULSEEK_TOKEN']})
                        with HTTP.open(request, timeout=.5) as response:
                            status = json.loads(response.read(2049))
                            healthy = status.get('ok') is True and status.get('app') == 'CachyMusic' and status.get('instance') == instance
                    except (OSError, ValueError, AttributeError): healthy = False
                    peer_health_misses = 0 if healthy else peer_health_misses + 1
                    if peer_health_misses >= 3: terminate(peer)
                if peer is not None and peer.poll() is not None:
                    peer_endpoint.unlink(missing_ok=True)
                    if time.monotonic()-peer_started>60:peer_failures=0
                    if peer in children: children.remove(peer)
                    peer=None;peer_retry_at=time.monotonic()+min(8,.25*2**peer_failures);peer_failures+=1
                retry_request=Path(str(peer_endpoint)+'.retry')
                if retry_request.exists():
                    retry_request.unlink(missing_ok=True)
                    if peer is None and peer_failures>=5:peer_failures=0;peer_retry_at=0
                if peer is None and peer_failures<5 and time.monotonic()>=peer_retry_at: start_peer()
            time.sleep(.25)
    finally:
        if 'peer_endpoint' in locals() and peer_endpoint is not None:
            peer_endpoint.unlink(missing_ok=True);Path(str(peer_endpoint)+'.retry').unlink(missing_ok=True)
        for child in reversed(children): terminate(child)
        recorded = read_session()
        if recorded and recorded['instance'] == instance: SESSION.unlink(missing_ok=True)
        lock.close()


def launch_browser_process(args):
    # Preserve browser diagnostics separately from backend failures. Do not
    # suppress GLib/GPU errors or disable the sandbox/graphics acceleration.
    log_path = STATE / 'browser-runtime.log'
    if log_path.exists() and log_path.stat().st_size > 2*1024*1024:
        log_path.replace(STATE / 'browser-runtime.previous.log')
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, 'O_NOFOLLOW', 0)
    with os.fdopen(os.open(log_path, flags, 0o600), 'ab') as log:
        log.write((f'\n[{time.strftime("%Y-%m-%d %H:%M:%S")}] Browser launcher: {Path(args[0]).name}\n').encode())
        log.flush()
        options = {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS} if WINDOWS else {'start_new_session': True}
        return subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log, stderr=log, **options)


def open_browser(url, mpris=False):
    candidates = ['chromium', 'google-chrome-stable', 'google-chrome', 'brave', 'brave-browser', 'microsoft-edge', 'msedge', 'chrome']
    paths = [shutil.which(name) for name in candidates]
    if sys.platform=="darwin":
        paths.extend(str(Path("/Applications")/name/"Contents/MacOS"/binary) for name,binary in [("Google Chrome.app","Google Chrome"),("Brave Browser.app","Brave Browser"),("Chromium.app","Chromium"),("Microsoft Edge.app","Microsoft Edge")])
    if WINDOWS:
        for base in [os.environ.get('PROGRAMFILES'), os.environ.get('PROGRAMFILES(X86)'), os.environ.get('LOCALAPPDATA')]:
            if base:
                paths.extend(str(Path(base)/sub) for sub in ['Microsoft/Edge/Application/msedge.exe','Google/Chrome/Application/chrome.exe','BraveSoftware/Brave-Browser/Application/brave.exe'])
    browser = next((p for p in paths if p and Path(p).is_file()), None)
    if browser:
        profile = Path(os.environ.get('LOCALAPPDATA', HOME / 'AppData/Local')) / 'CachyMusic' if WINDOWS else HOME / '.config/cachymusic'
        launch_browser_process([browser, f'--app={url}', f'--user-data-dir={profile}'] + (['--disable-features=HardwareMediaKeyHandling'] if mpris else []))
    else:
        flatpak = shutil.which('flatpak') if not WINDOWS else None
        if flatpak:
            for app_id in ('org.chromium.Chromium','com.google.Chrome','com.brave.Browser','com.microsoft.Edge'):
                if subprocess.run([flatpak,'info',app_id],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode == 0:
                    launch_browser_process([flatpak,'run',app_id,f'--app={url}','--user-data-dir=/var/data/cachymusic-browser'] + (['--disable-features=HardwareMediaKeyHandling'] if mpris else []))
                    return
        if not webbrowser.open(url): raise RuntimeError('Browser unavailable. Install a supported browser and reopen CachyMusic.')


def main():
    parser = argparse.ArgumentParser(description='CachyMusic desktop launcher')
    parser.add_argument('--serve', type=int, help=argparse.SUPPRESS)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--background','-b',action='store_true')
    modes.add_argument('--status',action='store_true')
    modes.add_argument('--stop',action='store_true')
    modes.add_argument('--tray',action='store_true')
    args = parser.parse_args()
    if args.serve is not None: serve(args.serve); return
    for key in ('CACHYMUSIC_DATA_DIR', 'CACHYMUSIC_CACHE_DIR'):
        if os.environ.get(key):
            os.environ[key] = str(Path(os.environ[key]).resolve())
    active = active_session()
    if args.status:
        print(f'CachyMusic {active.get("version", "(legacy build)")} running at http://127.0.0.1:{active["port"]}' if active else 'No managed CachyMusic session.'); return
    if args.stop:
        recorded = read_session()
        if recorded:
            STOP.write_text(recorded['instance'])
            for _ in range(120):
                if not SESSION.exists(): break
                time.sleep(.1)
            else: raise RuntimeError('Shutdown not confirmed; inspect launcher log')
        print('Managed service stopped or not running.'); return
    if not active:
        port = choose_port()
        if not find_php(): raise RuntimeError('Install PHP 8.1+ or provide a local CachyMusic runtime bundle.')
        options = {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS} if WINDOWS else {'start_new_session':True}
        with (STATE/'launcher.log').open('wb') as log:
            child = subprocess.Popen([sys.executable, __file__, '--serve', str(port)], stdin=subprocess.DEVNULL, stdout=log, stderr=log, **options)
        for _ in range(100):
            active = active_session()
            if active: break
            # Another concurrent launcher may own the lock and still be starting.
            time.sleep(.1)
        if not active: raise RuntimeError(f'Server failed to start. See {STATE / "launcher.log"}')
    assert_matching_session(active)
    url = f'http://127.0.0.1:{active["port"]}'
    print(url)
    if active.get('requested_port',active['port']) != active['port']:
        print('Local port changed: browser-local settings/history remain at the previous origin.',file=sys.stderr)
    if args.tray:
        if WINDOWS: raise RuntimeError('The optional GTK tray is Linux-only.')
        subprocess.run([sys.executable, str(ROOT/'bin/cachymusic-tray.py'), '--port', str(active['port'])] + (['--media-controls'] if active.get('mpris') else []), check=True, env={**os.environ,'CACHYMUSIC_LOCAL_TOKEN':active.get('token','')})
    elif not args.background:
        preferred=active.get('requested_port',active['port'])
        key=hmac.new(active['token'].encode(),b'browser-bootstrap',hashlib.sha256).hexdigest()
        query='' if preferred==active['port'] else f'?local-port-fallback={preferred}'
        open_browser(f'{url}/__cachy_bootstrap{query}#{key}', active.get('mpris', False))

if __name__ == '__main__':
    try: main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f'CachyMusic: {error}', file=sys.stderr); sys.exit(1)
