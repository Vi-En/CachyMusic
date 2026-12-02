<?php
require_once __DIR__ . "/php/platform.php";
// CachyMusic Audio Workstation - Router Script & Index Handler (Deny-by-default)
//
// Under `php -S` there is no .htaccess support, so every file below the project root would
// otherwise be served raw (including data/library.json with credentials, source code, scripts).
// This router therefore only exposes an explicit allowlist of static assets and PHP endpoints.

function cachy_deny(int $code, string $msg): void {
    http_response_code($code);
    header('Content-Type: text/plain; charset=UTF-8');
    header('X-Content-Type-Options: nosniff');
    echo $msg;
    exit;
}

// Resolve the exact requested path. An allowlisted public alias must never
// resolve through a symlink/junction into a private file inside the same tree.
function cachy_public_file(string $uri): ?string {
    $root=realpath(__DIR__);
    $real=realpath(__DIR__.$uri);
    if ($root===false || $real===false || !is_file($real)) return null;
    // realpath cannot distinguish a hard link to a private inode.
    clearstatcache(true,$real); $stat=@lstat($real);
    if (!$stat || ($stat['mode']&0170000)!==0100000 || $stat['nlink']!==1) return null;
    $expected=rtrim(str_replace('\\','/',$root),'/').$uri;
    $actual=str_replace('\\','/',$real);
    if(cachy_is_windows()){ $expected=strtolower($expected); $actual=strtolower($actual); }
    return $actual===$expected?$real:null;
}

// This local-only distribution must not expose music, metadata or credentials over LAN.
if (PHP_SAPI === 'cli-server' && !in_array($_SERVER['REMOTE_ADDR'] ?? '', ['127.0.0.1', '::1'], true)) {
    cachy_deny(403, 'CachyMusic is local-only');
}
// Reject rebinding and cross-origin browser requests before any local API is reached.
$host = strtolower($_SERVER['HTTP_HOST'] ?? '');
if (!preg_match('/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/D',$host)) cachy_deny(403,'Untrusted host');
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
if ($origin !== '' && !in_array($origin,['http://'.$host,'https://'.$host],true)) cachy_deny(403,'Untrusted origin');
if (in_array(strtolower($_SERVER['HTTP_SEC_FETCH_SITE'] ?? ''),['cross-site','same-site'],true)) cachy_deny(403,'Cross-origin request blocked');
header('Referrer-Policy: no-referrer');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()');
// Frame protection must be a response header, not a meta tag.
header("Content-Security-Policy: frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
$rawPath = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if (!is_string($rawPath) || $rawPath === '') $rawPath = '/';
$uri = rawurldecode($rawPath);

// 0. Reject malformed / traversal-style paths and every dotfile segment (.git, .htaccess, .auth_secret ...)
if (strpos($uri, "\0") !== false || strpos($uri, '\\') !== false || $uri[0] !== '/'
    || preg_match('#(^|/)\.#', $uri) || strpos($uri, '//') !== false) {
    cachy_deny(400, 'Bad request');
}

// Managed browser mode authenticates APIs without exposing tokens to player JavaScript.
// Electron retains its existing injected header for all requests.
$appToken=getenv('CACHYMUSIC_LOCAL_TOKEN') ?: '';
$browserMode=getenv('CACHYMUSIC_BROWSER_SESSION')==='1';
$managed=getenv('CACHYMUSIC_MANAGED_SERVICES')==='1';
$headerOk=$appToken!=='' && hash_equals($appToken,$_SERVER['HTTP_X_CACHY_APP_TOKEN']??'');
if ($managed && $appToken==='') cachy_deny(503,'Managed authentication unavailable');
if ($browserMode && $appToken==='') cachy_deny(503,'Browser authentication unavailable');
if ($browserMode) {
    $cookieName='cachy_session_'.substr(hash('sha256',$host),0,12);
    $cookieValue=hash_hmac('sha256','browser-cookie:'.$host,$appToken);
    if ($uri==='/__cachy_bootstrap') {
        header('Cache-Control: no-store');
        if (($_SERVER['REQUEST_METHOD']??'GET')==='POST') {
            if ($origin!=='http://'.$host || strtolower(trim(explode(';',$_SERVER['CONTENT_TYPE']??'')[0]))!=='application/json') cachy_deny(403,'Invalid bootstrap origin');
            $body=file_get_contents('php://input',false,null,0,1025);
            if (!is_string($body)||strlen($body)>1024) cachy_deny(413,'Invalid bootstrap payload');
            $data=json_decode($body,true);
            if (!is_array($data)||!is_string($data['key']??null)||!hash_equals(hash_hmac('sha256','browser-bootstrap',$appToken),$data['key'])) cachy_deny(403,'Invalid launch credential');
            setcookie($cookieName,$cookieValue,['path'=>'/php/','httponly'=>true,'samesite'=>'Strict','secure'=>true]);
            http_response_code(204); exit;
        }
        if (($_SERVER['REQUEST_METHOD']??'GET')!=='GET') cachy_deny(405,'Method not allowed');
        $nonce=base64_encode(random_bytes(18));
        header("Content-Security-Policy: default-src 'none'; script-src 'nonce-$nonce'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        header('Content-Type: text/html; charset=UTF-8');
        echo '<!doctype html><html lang="en"><meta charset="utf-8"><title>CachyMusic</title><p role="status" id="status">Opening CachyMusic…</p><script nonce="'.$nonce.'">';
        echo <<<'JS'
const key=location.hash.slice(1);const dest=new URL('/',location.origin);const p=new URLSearchParams(location.search).get('local-port-fallback');if(p&&/^\d{1,5}$/.test(p))dest.searchParams.set('local-port-fallback',p);history.replaceState(null,'',location.pathname);fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key}),cache:'no-store',redirect:'error'}).then(r=>{if(!r.ok)throw Error();location.replace(dest.href)}).catch(()=>{document.getElementById('status').textContent='Session unavailable. Open CachyMusic from your app launcher.'});
JS;
        echo '</script></html>';exit;
    }
    $cookie=$_COOKIE[$cookieName]??'';
    $cookieOk=is_string($cookie)&&hash_equals($cookieValue,$cookie);
    if (preg_match('#^/php/#i',$uri) && !$headerOk && !$cookieOk) cachy_deny(403,'Application authentication required');
} elseif ($appToken!=='' && !$headerOk) cachy_deny(403,'Application authentication required');

// 1. Legacy /redirect aliases and direct hits on the router itself go to the canonical root
if (preg_match('#^/redirect(?:/index\.html)?/?$#i', $uri) || $uri === '/index.php') {
    $qs = !empty($_SERVER['QUERY_STRING']) ? ('?' . $_SERVER['QUERY_STRING']) : '';
    header('Location: /' . $qs, true, 302);
    exit;
}

// 1b. Favicon router fallback (serves SVG app icon if favicon.ico not explicitly present)
if ($uri === '/favicon.ico') {
    if (cachy_public_file('/favicon.ico')!==null) {
        header('Content-Type: image/x-icon');
        readfile(__DIR__ . '/favicon.ico');
        exit;
    }
    header('Content-Type: image/svg+xml; charset=UTF-8');
    header('Cache-Control: public, max-age=604800, stale-while-revalidate=2592000');
    if(cachy_public_file('/resources/images/app-icon.svg')===null)cachy_deny(404,'Icon unavailable');
    readfile(__DIR__ . '/resources/images/app-icon.svg');
    exit;
}

// 2. PHP endpoints: only php/api/* may be executed directly
if (preg_match('#\.php$#i', $uri)) {
    if (preg_match('#^/php/api/[A-Za-z0-9_\-]+\.php$#', $uri) && cachy_public_file($uri)!==null) {
        return false; // let the built-in server execute it
    }
    cachy_deny(404, '404 Not Found');
}

// 3. Static allowlist
$publicFiles = [
    '/index.html', '/manifest.json', '/sw.js',
    '/install.sh', '/uninstall.sh',
    '/bin/cachymusic.bat', '/bin/cachymusic-mac.command',
];
$publicPrefixes = ['/stylesheets/', '/scripts/', '/resources/images/', '/resources/fonts/'];
$publicExts = ['js', 'css', 'html', 'json', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico',
               'woff', 'woff2', 'ttf', 'sh', 'bat', 'command'];

$ext = strtolower(pathinfo($uri, PATHINFO_EXTENSION));
$isPublic = in_array($uri, $publicFiles, true);
if (!$isPublic) {
    foreach ($publicPrefixes as $prefix) {
        if (strncmp($uri, $prefix, strlen($prefix)) === 0) { $isPublic = true; break; }
    }
}

if ($uri !== '/' && $ext !== '') {
    $file = __DIR__ . $uri;
    $real = cachy_public_file($uri);
    $root = realpath(__DIR__);
    // Must be an allowlisted, existing regular file that lives inside the project (blocks symlink escapes)
    if (!$isPublic || !in_array($ext, $publicExts, true) || $real === null || !is_file($real)
        || $root === false || !cachy_path_within($real, $root)) {
        cachy_deny(404, '404 Not Found: Asset does not exist');
    }
    if (in_array($ext, ['js', 'css', 'html'], true)) {
        // Versioned ?v=<pkg_version> JS/CSS modules are immutable for their build; HTML/sw.js stay no-store.
        static $pkgVersion = null;
        if ($pkgVersion === null) {
            $pkgRaw = @file_get_contents(__DIR__ . '/package.json');
            $pkgJson = $pkgRaw ? json_decode($pkgRaw, true) : null;
            $pkgVersion = (is_array($pkgJson) && isset($pkgJson['version'])) ? (string)$pkgJson['version'] : '';
        }
        $mimeMap = [
            'js'   => 'application/javascript; charset=UTF-8',
            'css'  => 'text/css; charset=UTF-8',
            'html' => 'text/html; charset=UTF-8',
        ];
        header('Content-Type: ' . $mimeMap[$ext]);
        $reqVer = $_GET['v'] ?? '';
        $isImmutableBuildAsset = ($ext === 'js' || $ext === 'css')
            && $uri !== '/sw.js'
            && $pkgVersion !== ''
            && is_string($reqVer)
            && hash_equals($pkgVersion, $reqVer);
        if ($isImmutableBuildAsset) {
            header('Cache-Control: public, max-age=31536000, immutable');
        } else {
            header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
            header('Pragma: no-cache');
        }
        header('X-Content-Type-Options: nosniff');
        readfile($real);
        exit;
    }
    return false; // binary / misc assets: built-in server sets the correct MIME + Range support
}

// 4. Non-allowlisted physical files/directories on disk must never be served or masked
$candidateDiskFile = __DIR__ . $uri;
if (file_exists($candidateDiskFile) && $uri !== '/' && $uri !== '') {
    cachy_deny(404, '404 Not Found');
}

// 5. Root route or client-side SPA routing fallback (virtual paths): serve index.html
header('Content-Type: text/html; charset=UTF-8');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
if(cachy_public_file('/index.html')===null)cachy_deny(404,'Application unavailable');
readfile(__DIR__ . '/index.html');
exit;
