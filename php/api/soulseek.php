<?php
require_once(__DIR__ . '/../platform.php');
require_once(__DIR__ . '/../soulseek_local.php');
header('Content-Type: application/json; charset=utf-8');
cachy_send_local_cors('GET, POST, OPTIONS', false);
header('Cache-Control: no-store');

if (isset($_SERVER['REQUEST_METHOD']) && $_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit;
}

function get_project_downloads_dir() {
    if(getenv('CACHYMUSIC_PACKAGED')==='1'||getenv('CACHYMUSIC_MANAGED_SERVICES')==='1'){ $d=cachy_data_dir().DIRECTORY_SEPARATOR.'downloads'; if(!is_dir($d))@mkdir($d,0700,true);return $d; }
    $projectDir = realpath(__DIR__ . '/../../');
    $localDownloads = $projectDir . DIRECTORY_SEPARATOR . 'downloads';
    if (!is_dir($localDownloads) && is_writable($projectDir)) {
        @mkdir($localDownloads, 0750, true);
    }
    if (!is_dir($localDownloads) || !is_writable($localDownloads)) {
        $localDownloads = cachy_data_dir() . DIRECTORY_SEPARATOR . 'downloads';
        if (!is_dir($localDownloads)) @mkdir($localDownloads, 0750, true);
    }
    return $localDownloads;
}

$DOWNLOADS_DIR = get_project_downloads_dir();

@require_once(__DIR__ . '/../database.php');

function is_safe_soulseek_directory($dir) {
    if (!is_string($dir) || empty(trim($dir))) return false;
    $trimmed = trim($dir);
    if (strpos($trimmed, "\0") !== false) return false;
    $real = realpath($trimmed);
    if ($real !== false) return is_dir($real) && cachy_is_allowed_scan_path($real);
    $parent = realpath(dirname($trimmed));
    return $parent !== false && cachy_is_allowed_scan_path($parent)
        && !in_array(basename($trimmed), ['.', '..'], true);
}

function sanitize_soulseek_directory($candidate, $fallback) {
    if (!empty($candidate) && is_safe_soulseek_directory($candidate)) {
        return $candidate;
    }
    return $fallback;
}

function soulseek_save_failure($fallback) {
    $busy=Storage::$lastWriteFailure==='recording_busy';
    return ['ok'=>false,'reason'=>$busy?'recording_busy':'storage_failed','error'=>$busy?'Folder access cannot change while a recording is reserved. Pause playback, wait for its reservation to release, then retry.':$fallback];
}
function get_db_soulseek_account() {
    return Storage::getSoulseekAccount();
}

$action = $_GET['action'] ?? 'status';
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$readActions = ['status','account','results','transfers','uploads'];
if (!is_string($action) || !in_array($method, ['GET','POST'], true) || ($method === 'GET' && !in_array($action,$readActions,true))) {
    http_response_code(405); header('Allow: GET, POST'); echo json_encode(['ok'=>false,'error'=>'Method not allowed']); exit;
}
if ($method === 'POST' && ((int)($_SERVER['CONTENT_LENGTH'] ?? 0)>1048576 || (int)($_SERVER['CONTENT_LENGTH'] ?? 0)>0 && strtolower(trim(explode(';',$_SERVER['CONTENT_TYPE']??'')[0]))!=='application/json')) {
    http_response_code(400); echo json_encode(['ok'=>false,'error'=>'Expected bounded JSON request']); exit;
}
$soulseekInput = [];
if ($method === 'POST') {
    $rawBody = file_get_contents('php://input',false,null,0,1048577);
    if ($rawBody === false || strlen($rawBody)>1048576) { http_response_code(413); echo json_encode(['ok'=>false,'error'=>'Request too large']); exit; }
    if ($rawBody !== '') {
        $obj = json_decode($rawBody);
        if (!is_object($obj)) { http_response_code(400); echo json_encode(['ok'=>false,'error'=>'Expected JSON object']); exit; }
        $soulseekInput = json_decode($rawBody,true);
    }
    foreach (['username','password','directory','downloads_dir','download_dir','shared_dir','folder_path','query','mode','state','file','path','virtual_path','status'] as $field) {
        if (array_key_exists($field,$soulseekInput) && !is_string($soulseekInput[$field])) { http_response_code(400); echo json_encode(['ok'=>false,'error'=>'Invalid request field']); exit; }
    }
}
function soulseek_login_failure(array $res): array {
    $reason = $res['data']['reason'] ?? '';
    $err = (string)($res['data']['error'] ?? $res['error'] ?? 'Login failed');
    if ($reason === 'invalid_credentials' || preg_match('/\bINVALIDPASS\b|\bINVALIDUSER\b|incorrect (?:username|password)|invalid (?:username|password)/i',$err)) return ['reason'=>'invalid_credentials','error'=>'Soulseek rejected the login. An existing username requires its original password; try another username if it is taken.'];
    if ($reason === 'network_unreachable' || preg_match('/timeout|timed out|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH/i',$err)) return ['reason'=>'network_unreachable','error'=>'Could not reach the Soulseek network. Retry after checking connectivity.'];
    if (!isset($res['data'])) return ['reason'=>'daemon_offline','error'=>'Integrated service unavailable. Retry after automatic recovery.'];
    return ['reason'=>'network_error','error'=>'Soulseek login did not complete. Check account details and connection, then retry.'];
}

function soulseek_unavailable_message() {
    return getenv('CACHYMUSIC_SOULSEEK_DISABLED')==='1' ? 'This installation is missing the integrated Soulseek runtime. Install a complete CachyMusic package.' : 'The integrated service is recovering or could not start. Retry Connect; no separate service or terminal is required.';
}
function ensure_standalone_service_running() {
    $health = @call_nicotine_api('GET', '/health', null, 1);
    if ($health['ok']) return true;

    $logDir = cachy_cache_dir();

    // Packaged desktop launches the integrated child itself. Never modify or launch Nicotine+.
    if(getenv('CACHYMUSIC_PACKAGED')==='1' || getenv('CACHYMUSIC_MANAGED_SERVICES')==='1') {
        if(getenv('CACHYMUSIC_SOULSEEK_DISABLED')==='1') return false;
        // The launcher owns recovery; never spawn another broker from a request.
        if ($endpoint=getenv('CACHYMUSIC_SOULSEEK_ENDPOINT')) @file_put_contents($endpoint.'.retry', 'retry', LOCK_EX);
        $deadline=microtime(true)+5;
        do { usleep(200000); if(call_nicotine_api('GET','/health',null,1)['ok']) return true; } while(microtime(true)<$deadline);
        return false;
    }
    // Legacy developer mode may start the included service with an already installed Node runtime.
    $projectDir = realpath(__DIR__ . '/../../');
    $serviceScript = $projectDir . DIRECTORY_SEPARATOR . 'server' . DIRECTORY_SEPARATOR . 'soulseek-service.js';
    $nodeBin = cachy_find_binary('node');
    if (file_exists($serviceScript) && $nodeBin !== null) {
        cachy_spawn_detached($nodeBin, [$serviceScript], $logDir . DIRECTORY_SEPARATOR . 'soulseek-node.log');
        for ($i = 0; $i < 12; $i++) {
            usleep(250000);
            $check = @call_nicotine_api('GET', '/health', null, 1);
            if ($check['ok']) return true;
        }
    }
    return false;
}

function call_nicotine_api($method, $path, $payload = null, $timeout = 4) {
    return cachy_soulseek_local_request($method, $path, $payload, $timeout);
}

switch ($action) {
    case 'status':
        $dbAcc = get_db_soulseek_account();
        $dbUser = $dbAcc['username'] ?? '';
        

        // Passive status never starts the service.


        $statusRes = call_nicotine_api('GET', '/status', null, 2);
        $statusData = $statusRes['ok'] ? ($statusRes['data'] ?? []) : [];
        $connected = !empty($statusData['connected']);
        $connecting = !empty($statusData['connecting']);

        $isPowered = ($connected || $connecting);
        $loginUser = !empty($statusData['login_username']) && $statusData['login_username'] !== 'Not logged in'
            ? $statusData['login_username']
            : ($dbUser ?: 'Not configured');

        $nicDownDir = $statusData['downloads_dir'] ?? '';
        $dbDownDir = $dbAcc['downloads_dir'] ?? '';
        $activeDownDir = $isPowered && is_safe_soulseek_directory($nicDownDir)
            ? $nicDownDir
            : (is_safe_soulseek_directory($dbDownDir) ? $dbDownDir : $DOWNLOADS_DIR);

        $nicShareDir = $statusData['shared_dir'] ?? '';
        $dbShareDir = $dbAcc['shared_dir'] ?? '';
        $activeShareDir = ($isPowered && $nicShareDir==='') ? '' : ($isPowered && is_safe_soulseek_directory($nicShareDir)
            ? $nicShareDir
            : (is_safe_soulseek_directory($dbShareDir) ? $dbShareDir : ''));

        // Auto-heal poisoned or unauthorized directory paths in Storage and Nicotine+
        if ($method==='POST' && ((!empty($dbDownDir) && !is_safe_soulseek_directory($dbDownDir)) || (!empty($dbShareDir) && !is_safe_soulseek_directory($dbShareDir)))) {
            $healAcc = Storage::getSoulseekAccount();
            $healAcc['downloads_dir'] = $activeDownDir;
            $healAcc['shared_dir'] = $activeShareDir;
            Storage::saveSoulseekAccount($healAcc);
        }
        if ($method==='POST' && $statusRes['ok'] && !empty($nicDownDir) && !is_safe_soulseek_directory($nicDownDir)) {
            @call_nicotine_api('POST', '/directory', ['directory' => $activeDownDir], 2);
        }
        if ($method==='POST' && $statusRes['ok'] && !empty($nicShareDir) && !is_safe_soulseek_directory($nicShareDir)) {
            @call_nicotine_api('POST', '/shared_directory', ['directory' => $activeShareDir], 2);
        }

        echo json_encode([
            'ok' => true,
            'daemon_running' => $statusRes['ok'],
            'client' => 'cachymusic-integrated',
            'connected' => $connected,
            'connecting' => $connecting,
            'powered_on' => $isPowered,
            'has_credentials' => !empty($statusData['has_credentials']),
            'login_username' => $loginUser,
            'login_status' => $connected ? 2 : ($connecting ? 1 : 0),
            'uploads_total' => $statusData['uploads_total'] ?? 0,
            'uploads_supported' => $statusData['uploads_supported'] ?? true,
            'share_state' => $statusData['share_state'] ?? 'disabled',
            'shared_files' => $statusData['shared_files'] ?? 0,
            'uploads_completed' => $statusData['uploads_completed'] ?? 0,
            'downloads_total' => $statusData['downloads_total'] ?? 0,
            'downloads_dir' => $activeDownDir,
            'shared_dir' => $activeShareDir,
            'standalone' => false,
            'nicotine' => false,
            'error' => $statusRes['ok'] ? ($statusData['error'] ?? null) : ($statusRes['error'] ?? 'Integrated service health request failed'),
            'raw' => $statusData
        ]);
        exit;

    case 'start_daemon':
        $started = ensure_standalone_service_running();
        echo json_encode([
            'ok' => $started,
            'daemon_running' => $started,
            'client' => 'cachymusic-integrated',
            'message' => $started ? 'Integrated Soulseek service is running.' : soulseek_unavailable_message()
        ]);
        exit;

    case 'power':
        $input = $soulseekInput;
        $state = strtolower(trim($input['state'] ?? ''));

        if($state==='on' && !ensure_standalone_service_running()){echo json_encode(['ok'=>false,'reason'=>'daemon_offline','error'=>soulseek_unavailable_message()]);exit;}
        $dbAcc = get_db_soulseek_account();

        if ($state === 'off') {
            call_nicotine_api('POST', '/power', ['state' => 'off'], 5);
            $curAcc = Storage::getSoulseekAccount();
            $curAcc['is_powered_on'] = 0;
            if (!Storage::saveSoulseekAccount($curAcc)) { echo json_encode(['ok'=>false,'error'=>'Power-off requested, but local preferences could not be saved.']); exit; }
            echo json_encode([
                'ok' => true,
                'powered_on' => false,
                'connected' => false,
                'message' => 'Soulseek disconnected. Disconnected from network and files unshared.'
            ]);
            exit;
        }

        if ($state === 'on') {
            $nicAcc = call_nicotine_api('GET', '/account');
            $nicData = $nicAcc['ok'] ? ($nicAcc['data'] ?? []) : [];
            $nicUser = $nicData['username'] ?? '';
            $nicHasPass = !empty($nicData['hasPassword']);

            $username = $nicUser;
            if (!$nicHasPass || empty($username)) {
                echo json_encode([
                    'ok' => false,
                    'powered_on' => false,
                    'error' => 'No Soulseek credentials found. Please configure username and password in Settings.'
                ]);
                exit;
            }

            $safeDown = sanitize_soulseek_directory($dbAcc['downloads_dir'] ?? '', $DOWNLOADS_DIR);
            $safeShare = sanitize_soulseek_directory($dbAcc['shared_dir'] ?? '', '');
            if(!call_nicotine_api('POST','/directory',['directory'=>$safeDown])['ok']||!call_nicotine_api('POST','/shared_directory',['directory'=>$safeShare])['ok']){echo json_encode(['ok'=>false,'reason'=>'directory_unavailable','error'=>'Soulseek cannot access the configured folders.']);exit;}

            $powerPayload = ['state' => 'on'];
            if (!empty($username)) $powerPayload['username'] = $username;

            $loginRes = call_nicotine_api('POST', '/power', $powerPayload, 12);

            if (!$loginRes['ok']) {
                $curAcc = Storage::getSoulseekAccount();
                $curAcc['is_powered_on'] = 0;
                Storage::saveSoulseekAccount($curAcc);
                echo json_encode(['ok'=>false,'powered_on'=>false]+soulseek_login_failure($loginRes));
                exit;
            }

            $curAcc = Storage::getSoulseekAccount();
            $curAcc['is_powered_on'] = 1;
            if (!Storage::saveSoulseekAccount($curAcc)) { call_nicotine_api('POST','/power',['state'=>'off']);echo json_encode(soulseek_save_failure('Connected, but state could not be saved. Disconnected safely.')); exit; }

            echo json_encode([
                'ok' => true,
                'powered_on' => true,
                'connected' => true,
                'username' => $username,
                'message' => 'Connected to Soulseek network!'
            ]);
            exit;
        }

        echo json_encode(['ok' => false, 'error' => 'Invalid power state']);
        exit;

    case 'login':
    case 'account':
        $input = $soulseekInput;
        if ($_SERVER['REQUEST_METHOD'] === 'GET') {
            $dbAcc = get_db_soulseek_account();
            $accRes = call_nicotine_api('GET', '/account');
            $nicData = $accRes['ok'] ? ($accRes['data'] ?? []) : [];

            $uname = !empty($dbAcc['username']) ? $dbAcc['username'] : ($nicData['username'] ?? '');
            $hasPass = !empty($nicData['hasPassword']);
            $nicDown = $nicData['downloads_dir'] ?? '';
            $dbDown = $dbAcc['downloads_dir'] ?? '';
            $downDir = is_safe_soulseek_directory($nicDown)
                ? $nicDown
                : (is_safe_soulseek_directory($dbDown) ? $dbDown : $DOWNLOADS_DIR);

            $nicShare = $nicData['shared_dir'] ?? '';
            $dbShare = $dbAcc['shared_dir'] ?? '';
            $shareDir = is_safe_soulseek_directory($nicShare)
                ? $nicShare
                : (is_safe_soulseek_directory($dbShare) ? $dbShare : '');

            echo json_encode([
                'ok' => true,
                'username' => $uname,
                'hasPassword' => $hasPass,
                'is_powered_on' => !empty($nicData['powered_on']),
                'downloads_dir' => $downDir,
                'shared_dir' => $shareDir
            ]);
            exit;
        }

        $username = trim($input['username'] ?? '');
        $password = (string)($input['password'] ?? '');
        $downloadsDir = trim($input['downloads_dir'] ?? $input['download_dir'] ?? '');
        $sharedDir = trim($input['shared_dir'] ?? '');


        $dbAcc = get_db_soulseek_account();
        $plainPassword = $password;
        if ($password === '') {
            $live = call_nicotine_api('GET','/account');
            $account = $live['ok'] ? ($live['data'] ?? []) : [];
            if (empty($account['hasPassword']) || $username !== ($account['username'] ?? '')) {
                echo json_encode(['ok'=>false,'error'=>'Username and password are required.']); exit;
            }
        }

        if(($downloadsDir!==''&&!is_safe_soulseek_directory($downloadsDir))||($sharedDir!==''&&!is_safe_soulseek_directory($sharedDir))){echo json_encode(['ok'=>false,'reason'=>'invalid_directory','error'=>'Selected folder is unavailable or outside permitted storage. Choose it again.']);exit;}
        $curDown = sanitize_soulseek_directory($downloadsDir ?: ($dbAcc['downloads_dir'] ?? ''), $DOWNLOADS_DIR);
        $curShare = sanitize_soulseek_directory($sharedDir, '');
        if($username===''){echo json_encode(['ok'=>false,'error'=>'Username is required.']);exit;}

        if (!Storage::saveSoulseekAccount([
            'username' => $username,
            'password' => '',
            'is_powered_on' => 0,
            'downloads_dir' => $curDown,
            'shared_dir' => $curShare
        ])) { echo json_encode(soulseek_save_failure('Soulseek preferences could not be saved. Check profile storage permissions and free space.')); exit; }

        $serviceUp = ensure_standalone_service_running();
        if (!$serviceUp) {
            $curAcc = Storage::getSoulseekAccount();
            $curAcc['is_powered_on'] = 0;
            Storage::saveSoulseekAccount($curAcc);
            echo json_encode([
                'ok' => false,
                'powered_on' => false,
                'error' => soulseek_unavailable_message(),
                'reason' => 'daemon_offline'
            ]);
            exit;
        }

        $dlRes=call_nicotine_api('POST','/directory',['directory'=>$curDown]);
        $shareRes=call_nicotine_api('POST','/shared_directory',['directory'=>$curShare]);
        if(!$dlRes['ok']||!$shareRes['ok']){echo json_encode(['ok'=>false,'reason'=>'directory_unavailable','error'=>'Soulseek service could not access the selected folder.']);exit;}

        $res = call_nicotine_api('POST', '/power', [
            'state' => 'on',
            'username' => $username,
            'password' => $plainPassword
        ], 12);

        if (!$res['ok']) {
            $curAcc = Storage::getSoulseekAccount();
            $curAcc['is_powered_on'] = 0;
            Storage::saveSoulseekAccount($curAcc);
            echo json_encode(['ok'=>false,'powered_on'=>false]+soulseek_login_failure($res));
            exit;
        }

        $curAcc=Storage::getSoulseekAccount();$curAcc['is_powered_on']=1;
        if(!Storage::saveSoulseekAccount($curAcc)){call_nicotine_api('POST','/logout');echo json_encode(soulseek_save_failure('Connected, but state could not be saved. Disconnected safely.'));exit;}
        echo json_encode([
            'ok' => true,
            'username' => $username,
            'powered_on' => true,
            'message' => 'Connected. Password kept in session memory only.'
        ]);
        exit;

    case 'logout':
        call_nicotine_api('POST', '/logout');
        $curAcc = Storage::getSoulseekAccount();
        $curAcc['username'] = '';
        $curAcc['password'] = '';
        $curAcc['is_powered_on'] = 0;
        if (!Storage::saveSoulseekAccount($curAcc)) { echo json_encode(['ok'=>false,'error'=>'Local account preferences could not be cleared; service logout was requested.']); exit; }
        echo json_encode(['ok' => true, 'message' => 'Credentials removed from database and disconnected.']);
        exit;

    case 'directory':
    case 'config/directory':
        $input = $soulseekInput;
        $newDir = trim($input['directory'] ?? $input['downloads_dir'] ?? '');
        if(!empty($input['reset']))$newDir=$DOWNLOADS_DIR;
        if (!empty($newDir)) {
            if (!is_safe_soulseek_directory($newDir)) {echo json_encode(['ok'=>false,'reason'=>'invalid_directory','error'=>'Download folder is unavailable or outside permitted storage.']);exit;}
            $curAcc = Storage::getSoulseekAccount();
            $curAcc['downloads_dir'] = $newDir;
            if (!Storage::saveSoulseekAccount($curAcc)) { echo json_encode(soulseek_save_failure('Download directory could not be saved. Check profile storage permissions and free space.')); exit; }
            $health=call_nicotine_api('GET','/health',null,1);
            if($health['ok']&&!call_nicotine_api('POST','/directory',['directory'=>$newDir])['ok']){echo json_encode(['ok'=>false,'reason'=>'directory_unavailable','error'=>'Folder saved locally, but the service rejected it. Check access and reconnect.']);exit;}
        } else {
            $newDir = sanitize_soulseek_directory(Storage::getSoulseekAccount()['downloads_dir']??'', $DOWNLOADS_DIR);
        }
        echo json_encode(['ok' => true, 'downloads_dir' => $newDir]);
        exit;

    case 'shared_directory':
    case 'config/shared_directory':
        $input = $soulseekInput;
        $newDir = trim((string)($input['directory'] ?? $input['shared_dir'] ?? ''));
        if($newDir!=='' && !is_safe_soulseek_directory($newDir)) {http_response_code(400);echo json_encode(['ok'=>false,'error'=>'Invalid shared directory']);exit;}
        $curAcc = Storage::getSoulseekAccount();
        $curAcc['shared_dir'] = $newDir;
        if (!Storage::saveSoulseekAccount($curAcc)) { echo json_encode(soulseek_save_failure('Shared directory could not be saved. Check profile storage permissions and free space.')); exit; }
        $health=call_nicotine_api('GET','/health',null,1);
        if($health['ok']&&!call_nicotine_api('POST','/shared_directory',['directory'=>$newDir])['ok']){echo json_encode(['ok'=>false,'reason'=>'directory_unavailable','error'=>'Share saved locally, but the service rejected it. Check access and reconnect.']);exit;}
        echo json_encode(['ok'=>true,'shared_dir'=>$newDir]);exit;

    case 'search':
        $input = $soulseekInput;
        $query = trim($input['query'] ?? '');
        $mode = $input['mode'] ?? 'global';

        if (empty($query)) {
            echo json_encode(['ok' => false, 'message' => 'Search query is required.']);
            exit;
        }

        $res = call_nicotine_api('POST', '/search', [
            'query' => $query,
            'mode' => $mode,
            'switch_page' => false
        ]);

        if (!$res['ok']) {
            echo json_encode([
                'ok' => false,
                'message' => $res['data']['error'] ?? $res['error'] ?? 'Search request failed'
            ]);
            exit;
        }

        echo json_encode([
            'ok' => true,
            'token' => $res['data']['token'] ?? null,
            'query' => $query
        ]);
        exit;

    case 'results':
        $token = $_GET['token'] ?? null;
        $limit = isset($_GET['limit']) ? (int)$_GET['limit'] : 150;
        $offset = isset($_GET['offset']) ? (int)$_GET['offset'] : 0;

        $path = '/search/results?limit=' . urlencode($limit) . '&offset=' . urlencode($offset);
        if ($token !== null && $token !== '') {
            $path .= '&token=' . urlencode($token);
        }

        $res = call_nicotine_api('GET', $path);
        if (!$res['ok']) {
            echo json_encode([
                'ok' => false,
                'message' => $res['data']['error'] ?? $res['error'] ?? 'Could not fetch results'
            ]);
            exit;
        }

        $data = $res['data'] ?? [];
        $items = $data['items'] ?? [];
        $enrichedItems = [];

        foreach ($items as $idx => $item) {
            $filePath = $item['file_path'] ?? '';
            // Split path into clean parts (support both \ and / from Windows/Linux peers)
            $normalizedPath = str_replace('\\', '/', $filePath);
            $parts = explode('/', $normalizedPath);
            $filename = end($parts);

            $ext = strtolower($item['extension'] ?? pathinfo($filename, PATHINFO_EXTENSION));
            $attrs = $item['file_attributes'] ?? [];

            // Soulseek file attributes mapping:
            // 0: bitrate (kbps)
            // 1: duration (seconds)
            // 2: vbr (0 or 1)
            // 3: samplerate (Hz)
            // 4: bitdepth (bits)
            $bitrate = isset($attrs['0']) ? (int)$attrs['0'] : (isset($attrs[0]) ? (int)$attrs[0] : null);
            $duration = isset($attrs['1']) ? (int)$attrs['1'] : (isset($attrs[1]) ? (int)$attrs[1] : null);
            $sampleRate = isset($attrs['3']) ? (int)$attrs['3'] : (isset($attrs[3]) ? (int)$attrs[3] : null);
            $bitDepth = isset($attrs['4']) ? (int)$attrs['4'] : (isset($attrs[4]) ? (int)$attrs[4] : null);

            $sizeBytes = $item['size'] ?? 0;
            $sizeStr = $sizeBytes > 0 ? format_size_human($sizeBytes) : 'Unknown';

            $isLossless = in_array($ext, ['flac', 'wav', 'alac', 'aiff']);

            // Reported bitrate or an explicitly labelled file-size estimate.
            $bitrateSource = ($bitrate !== null && $bitrate > 0) ? 'reported' : 'unknown';
            if ($bitrateSource === 'unknown') {
                $bitrate = null;
                if ($sizeBytes > 0 && $duration > 0) {
                    $calcBitrate = (int)round(($sizeBytes * 8) / ($duration * 1000));
                    if ($calcBitrate > 0 && $calcBitrate <= 9216) {
                        $bitrate = $calcBitrate;
                        $bitrateSource = 'estimated';
                    }
                }
            }

            // Clean title & artist guess from folder structure and filename
            $artistGuess = count($parts) >= 3 ? $parts[count($parts) - 3] : (count($parts) >= 2 ? $parts[count($parts) - 2] : '');
            $albumGuess = count($parts) >= 2 ? $parts[count($parts) - 2] : '';

            $enrichedItems[] = [
                'index' => $offset + $idx,
                'username' => $item['username'] ?? '',
                'filePath' => $filePath,
                'filename' => $filename,
                'extension' => strtoupper($ext),
                'size' => $sizeBytes,
                'sizeFormatted' => $sizeStr,
                'freeSlots' => !empty($item['free_upload_slots']),
                'queuePosition' => (int)($item['queue_position'] ?? 0),
                'speed' => (int)($item['upload_speed'] ?? 0),
                'speedFormatted' => format_speed_human((int)($item['upload_speed'] ?? 0)),
                'bitrate' => $bitrate,
                'bitrateSource' => $bitrateSource,
                'duration' => $duration,
                'sampleRate' => $sampleRate,
                'bitDepth' => $bitDepth,
                'artistGuess' => $artistGuess,
                'albumGuess' => $albumGuess,
                'isLossless' => $isLossless,
                'isHighBitrate' => ($bitrate !== null && $bitrate >= 320) || $isLossless,
            ];
        }

        echo json_encode([
            'ok' => true,
            'token' => $data['token'] ?? $token,
            'total' => $data['total'] ?? count($items),
            'state' => $data['state'] ?? null,
            'count' => count($enrichedItems),
            'items' => $enrichedItems
        ], JSON_UNESCAPED_SLASHES);
        exit;

    case 'download':
        $input = $soulseekInput;
        $dbAcc = get_db_soulseek_account();
        $reqFolder = trim($input['folder_path'] ?? '');
        if (!empty($reqFolder) && !is_safe_soulseek_directory($reqFolder)) {
            http_response_code(400);
            echo json_encode(['ok' => false, 'message' => 'Invalid or unauthorized download folder path.']);
            exit;
        }
        $targetFolder = !empty($reqFolder)
            ? $reqFolder
            : sanitize_soulseek_directory($dbAcc['downloads_dir'] ?? '', $DOWNLOADS_DIR);

        if (isset($input['items']) && is_array($input['items'])) {
            // 1-Click Album / Multi-Track Batch Download
            $queued = 0;
            $failed = 0;
            foreach ($input['items'] as $item) {
                if (!empty($item['username']) && !empty($item['virtual_path'])) {
                    $res = call_nicotine_api('POST', '/downloads/enqueue', [
                        'username' => $item['username'],
                        'virtual_path' => $item['virtual_path'],
                        'folder_path' => $targetFolder,
                        'size' => (int)($item['size'] ?? 0),
                        'bypass_filter' => false
                    ]);
                    if ($res['ok']) $queued++;
                    else $failed++;
                }
            }
            echo json_encode(['ok' => true, 'queued' => true, 'count' => $queued, 'failed' => $failed]);
            exit;
        } else if (isset($input['token']) && isset($input['index'])) {
            // Queue via search token & index
            $res = call_nicotine_api('POST', '/search/download', [
                'token' => (int)$input['token'],
                'index' => (int)$input['index'],
                'folder_path' => $targetFolder,
                'bypass_filter' => false
            ]);
        } else if (!empty($input['username']) && !empty($input['virtual_path'])) {
            // Queue directly via user and path
            $res = call_nicotine_api('POST', '/downloads/enqueue', [
                'username' => $input['username'],
                'virtual_path' => $input['virtual_path'],
                'folder_path' => $targetFolder,
                'size' => (int)($input['size'] ?? 0),
                'bypass_filter' => false
            ]);
        } else {
            echo json_encode(['ok' => false, 'message' => 'Missing download parameters (token + index or username + virtual_path required).']);
            exit;
        }

        if (!$res['ok']) {
            echo json_encode([
                'ok' => false,
                'message' => $res['data']['error'] ?? $res['error'] ?? 'Download enqueue failed'
            ]);
            exit;
        }

        echo json_encode([
            'ok' => true,
            'queued' => true,
            'id' => $res['data']['id'] ?? null,
            'data' => $res['data']
        ]);
        exit;

    case 'pause_download':
        $input = $soulseekInput;
        $res   = call_nicotine_api('POST', '/downloads/abort', [
            'id'           => $input['id']           ?? '',
            'username'     => $input['username']     ?? '',
            'virtual_path' => $input['virtual_path'] ?? '',
            'status'       => 'Paused',
        ]);
        echo json_encode(['ok' => $res['ok'], 'data' => $res['data'] ?? null, 'error' => $res['data']['error'] ?? $res['error'] ?? null]);
        exit;

    case 'cancel_download':
        $input = $soulseekInput;
        // Clear the exact transfer in one operation, not an abort followed by
        // a second broad path lookup after the first has removed the entry.
        $res = call_nicotine_api('POST', '/downloads/clear', [
            'id' => $input['id'] ?? '',
            'username' => $input['username'] ?? '',
            'virtual_path' => $input['virtual_path'] ?? '',
        ]);
        echo json_encode(['ok' => $res['ok'], 'cleared' => $res['ok'], 'error' => $res['data']['error'] ?? $res['error'] ?? null]);
        exit;

    case 'resume_download':
        $input = $soulseekInput;
        $res   = call_nicotine_api('POST', '/downloads/retry', [
            'id'           => $input['id']           ?? '',
            'username'     => $input['username']     ?? '',
            'virtual_path' => $input['virtual_path'] ?? '',
            'size'         => $input['size']         ?? 0,
        ]);
        echo json_encode(['ok' => $res['ok'], 'data' => $res['data'] ?? null, 'error' => $res['data']['error'] ?? $res['error'] ?? null]);
        exit;

    case 'resume_all':
        $res = call_nicotine_api('POST', '/downloads/resume_all');
        echo json_encode(['ok' => $res['ok'], 'data' => $res['data'] ?? null, 'error' => $res['data']['error'] ?? $res['error'] ?? null]);
        exit;

    case 'pause_all':
        $res = call_nicotine_api('POST', '/downloads/pause_all');
        echo json_encode(['ok' => $res['ok'], 'data' => $res['data'] ?? null, 'error' => $res['data']['error'] ?? $res['error'] ?? null]);
        exit;

    case 'clear_download':
        $input = $soulseekInput;
        $res   = call_nicotine_api('POST', '/downloads/clear', [
            'id'           => $input['id'] ?? '',
            'username'     => $input['username']     ?? '',
            'virtual_path' => $input['virtual_path'] ?? '',
        ]);
        echo json_encode(['ok' => $res['ok'], 'data' => $res['data'] ?? null]);
        exit;

    case 'transfers':
        $res = call_nicotine_api('GET', '/downloads?active_only=false');
        if (!$res['ok']) {
            echo json_encode(['ok' => false, 'items' => []]);
            exit;
        }

        $items = $res['data']['items'] ?? [];
        $formatted = [];

        if ($method==='POST' && !Storage::beginBatch()) { echo json_encode(['ok'=>false,'error'=>'Library storage unreadable.']); exit; }
        foreach ($items as $item) {
            $virtPath = $item['virtual_path'] ?? '';
            $norm = str_replace('\\', '/', $virtPath);
            $fn = !empty($item['filename']) ? $item['filename'] : basename($norm);
            $status = $item['status'] ?? 'Unknown';
            $progress = round((float)($item['progress_pct'] ?? 0), 1);

            // Only the exact backend-owned final path can identify a download.
            // A matching basename in another folder may be a different song.
            $targetLocalFile = !empty($item['local_file']) && is_string($item['local_file']) ? $item['local_file'] : '';
            $fileExists = $targetLocalFile !== '' && !is_link($targetLocalFile) && is_file($targetLocalFile) && is_safe_soulseek_directory(dirname($targetLocalFile));
            $isFin = $status === 'Finished';

            // Instant Auto-Indexing (deduplicated against cached mtime & size to prevent re-index storms on polling)
            if ($method==='POST' && $isFin && $fileExists) {
                $ext = strtolower(pathinfo($targetLocalFile, PATHINFO_EXTENSION));
                if (in_array($ext, ['mp3', 'flac', 'm4a', 'wav', 'ogg', 'aac', 'opus'])) {
                    $fileMtime = @filemtime($targetLocalFile) ?: 0;
                    $fileSize = @filesize($targetLocalFile) ?: 0;
                    $cachedTrack = Storage::getTrackByPath($targetLocalFile);
                    $alreadyIndexed = is_array($cachedTrack)
                        && (int)($cachedTrack['mtime'] ?? -1) === (int)$fileMtime
                        && (int)($cachedTrack['file_size'] ?? -1) === (int)$fileSize
                        && !empty($cachedTrack['title']);
                    if (!$alreadyIndexed) {
                        @require_once(__DIR__ . '/scan.php');
                        if (function_exists('extract_actual_audio_metadata')) {
                            $meta = extract_actual_audio_metadata($targetLocalFile, $ext, $fileSize);
                            Storage::upsertTrack([
                                'file_path' => $targetLocalFile,
                                'full_path' => $targetLocalFile,
                                'title' => $meta['title'] ?: pathinfo($targetLocalFile, PATHINFO_FILENAME),
                                'artist' => $meta['artist'] ?: 'Soulseek Download',
                                'album' => $meta['album'] ?: 'Downloads',
                                'genre' => $meta['genre'] ?: 'Audio',
                                'year' => $meta['year'] ?: null,
                                'track_num' => $meta['track'] ?: null,
                                'duration' => $meta['duration'] ?: 0,
                                'bitrate' => $meta['bitrate'] ?: null,
                                'sample_rate' => $meta['sampleRate'] ?: 44100,
                                'channels' => $meta['channels'] ?: 2,
                                'bit_depth' => $meta['bitDepth'] ?? 16,
                                'format' => strtoupper($ext),
                                'file_size' => $fileSize,
                                'mtime' => $fileMtime,
                                'has_cover' => !empty($meta['hasCover']),
                                'lyrics' => $meta['lyrics'] ?? null,
                                'replay_gain' => $meta['replayGain'] ?? null,
                                'replay_peak' => $meta['replayPeak'] ?? null
                            ]);
                        }
                    }
                }
            }

            $partFile = !empty($item['part_file']) ? $item['part_file'] : ($targetLocalFile !== '' ? $targetLocalFile . '.part' : '');
            $partExists = $partFile !== '' && is_file($partFile) && is_safe_soulseek_directory(dirname($partFile));
            $bytesDownloaded = !empty($item['bytes_downloaded']) ? (int)$item['bytes_downloaded'] : ($partExists ? filesize($partFile) : ($fileExists ? filesize($targetLocalFile) : 0));

            $formatted[] = [
                'id' => $item['id'] ?? (($item['username'] ?? '') . ':' . $virtPath),
                'username' => $item['username'] ?? '',
                'virtualPath' => $virtPath,
                'filename' => $fn,
                'size' => $item['size'] ?? 0,
                'sizeFormatted' => format_size_human($item['size'] ?? 0),
                'speed' => $item['speed'] ?? 0,
                'speedFormatted' => format_speed_human($item['speed'] ?? 0),
                'status' => $status,
                'progress' => $progress,
                'queuePosition' => $item['queue_position'] ?? 0,
                'isFinished' => $isFin,
                'localFile' => $targetLocalFile,
                'partFile' => $partFile,
                'partExists' => $partExists,
                'bytesDownloaded' => $bytesDownloaded,
                'fileExists' => $fileExists
            ];
        }
        if ($method==='POST' && !Storage::commitBatch()) { echo json_encode(['ok'=>false,'error'=>'Library changed during indexing or storage commit failed. Retry indexing.']); exit; }

        echo json_encode([
            'ok' => true,
            'count' => count($formatted),
            'items' => $formatted
        ]);
        exit;

    case 'uploads':
        $res = call_nicotine_api('GET', '/uploads?active_only=false');
        if (!$res['ok']) {
            echo json_encode(['ok' => false, 'items' => []]);
            exit;
        }
        $uploadItems = $res['data']['items'] ?? [];
        echo json_encode([
            'ok' => true,
            'count' => count($uploadItems),
            'items' => $uploadItems
        ]);
        exit;

    case 'import_track':
        // Imports a downloaded track into CachyMusic format
        $input = $soulseekInput;
        $targetFile = $input['file'] ?? $input['path'] ?? '';

        if (empty($targetFile)) {
            echo json_encode(['ok' => false, 'message' => 'No file specified for import.']);
            exit;
        }

        if (!is_string($targetFile) || is_link($targetFile)) { echo json_encode(['ok'=>false,'message'=>'Invalid download reference']); exit; }
        $realPath = realpath($targetFile);
        $transfers = call_nicotine_api('GET','/downloads?active_only=false');
        $owned = false;
        if ($realPath && $transfers['ok']) foreach (($transfers['data']['items'] ?? []) as $transfer) {
            if (($transfer['status'] ?? '') === 'Finished' && ($transfer['local_file'] ?? '') === $realPath && (int)($transfer['size'] ?? 0)>0 && @filesize($realPath)===(int)$transfer['size']) { $owned=true; break; }
        }
        $ext = strtolower(pathinfo($realPath ?: '', PATHINFO_EXTENSION));
        $allowedAudioExts = ['mp3','flac','m4a','wav','ogg','aac','opus','wma','alac','aiff','aif','ape','wv','dsf','dff'];
        if (!$owned || !$realPath || !is_file($realPath) || !in_array($ext,$allowedAudioExts,true) || !is_safe_soulseek_directory(dirname($realPath))) {
            echo json_encode(['ok'=>false,'message'=>'Only completed, verified downloads can be imported here.']); exit;
        }
        $fileSize = filesize($realPath);
        $filename = basename($realPath);

        // Include metadata extractor from scan.php
        @require_once(__DIR__ . '/../database.php');
        @require_once(__DIR__ . '/scan.php');

        $meta = function_exists('extract_actual_audio_metadata')
            ? extract_actual_audio_metadata($realPath, $ext, $fileSize)
            : [
                'title' => pathinfo($filename, PATHINFO_FILENAME),
                'artist' => 'Soulseek Download',
                'album' => 'Downloads',
                'genre' => 'Audio',
                'year' => date('Y'),
                'track' => null,
                'duration' => 0,
                'bitrate' => null,
                'sampleRate' => 44100,
                'channels' => 2,
                'codec' => $ext,
                'cover' => null
            ];

        $tid = null;
        if (class_exists('Storage')) {
            $tid = Storage::upsertTrack([
                'file_path' => $realPath,
                'full_path' => $realPath,
                'title' => $meta['title'] ?: pathinfo($filename, PATHINFO_FILENAME),
                'artist' => $meta['artist'] ?: 'Soulseek Download',
                'album' => $meta['album'] ?: 'Downloads',
                'genre' => $meta['genre'] ?: 'Audio',
                'year' => $meta['year'] ?: null,
                'track_num' => $meta['track'] ?: null,
                'duration' => $meta['duration'] ?: 0,
                'bitrate' => $meta['bitrate'] ?: null,
                'sample_rate' => $meta['sampleRate'] ?: 44100,
                'channels' => $meta['channels'] ?: 2,
                'bit_depth' => $meta['bitDepth'] ?? 16,
                'format' => strtoupper($meta['codec'] ?: $ext),
                'file_size' => $fileSize,
                'mtime' => filemtime($realPath),
                'has_cover' => !empty($meta['hasCover']) || !empty($meta['cover']),
                'lyrics' => $meta['lyrics'] ?? null,
                'replay_gain' => $meta['replayGain'] ?? null,
                'replay_peak' => $meta['replayPeak'] ?? null
            ]);
        }

        // Storage allocated and verified the authoritative identity. Never
        // reselect by basename: two different downloads may share a filename.
        if (!$tid) { echo json_encode(['ok'=>false,'error'=>'Track could not be indexed. Check library storage.']); exit; }

        $trackObj = [
            'id' => $tid ?: $filename,
            'tid' => $tid,
            'filename' => $filename,
            'fullPath' => $realPath,
            'title' => $meta['title'] ?: pathinfo($filename, PATHINFO_FILENAME),
            'artist' => $meta['artist'] ?: 'Soulseek Download',
            'album' => $meta['album'] ?: 'Soulseek',
            'genre' => $meta['genre'] ?: 'Audio',
            'year' => $meta['year'] ?: null,
            'track' => $meta['track'] ?: null,
            'duration' => $meta['duration'] ?: 0,
            'bitrate' => $meta['bitrate'] ?: null,
            'sampleRate' => $meta['sampleRate'] ?: null,
            'channels' => $meta['channels'] ?: 2,
            'format' => strtoupper($meta['codec'] ?: $ext),
            'size' => format_size_human($fileSize),
            'cover' => $meta['cover'] ?? null,
            'hasCover' => !empty($meta['cover']),
            'src' => $tid ? ('php/api/stream.php?tid=' . $tid) : ('php/api/stream.php?path=' . urlencode($realPath))
        ];

        echo json_encode([
            'ok' => true,
            'track' => $trackObj
        ], JSON_UNESCAPED_SLASHES);
        exit;

    default:
        echo json_encode(['ok' => false, 'message' => "Unknown action: $action"]);
        exit;
}

function format_size_human($bytes) {
    if ($bytes <= 0) return '0 B';
    $units = ['B', 'KB', 'MB', 'GB'];
    $i = floor(log($bytes, 1024));
    return round($bytes / pow(1024, $i), 1) . ' ' . $units[$i];
}

function format_speed_human($bytesPerSec) {
    if ($bytesPerSec <= 0) return '0 B/s';
    if ($bytesPerSec < 1024) return $bytesPerSec . ' B/s';
    if ($bytesPerSec < 1048576) return round($bytesPerSec / 1024, 1) . ' KB/s';
    return round($bytesPerSec / 1048576, 2) . ' MB/s';
}
