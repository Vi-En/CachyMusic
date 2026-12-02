<?php
// Authenticated, bounded loopback transport. The endpoint descriptor belongs to this launcher session.
function cachy_soulseek_port(): ?int {
    $descriptor = getenv('CACHYMUSIC_SOULSEEK_ENDPOINT');
    if ($descriptor !== false && $descriptor !== '') {
        if (is_link($descriptor) || !is_file($descriptor)) return null;
        $raw = @file_get_contents($descriptor, false, null, 0, 1025);
        if ($raw === false || strlen($raw) > 1024) return null;
        $data = json_decode($raw, true);
        $instance = getenv('CACHYMUSIC_LAUNCH_INSTANCE');
        if (!$instance || !is_array($data) || !is_string($data['instance'] ?? null) || !hash_equals($instance, $data['instance'])) return null;
        $port = $data['port'] ?? null;
    } else {
        $port = filter_var(getenv('CACHYMUSIC_SOULSEEK_PORT') ?: '12339', FILTER_VALIDATE_INT);
    }
    return is_int($port) && $port >= 1024 && $port <= 65535 ? $port : null;
}
function cachy_soulseek_local_request(string $method, string $path, $payload = null, int $timeout = 4): array {
    $fail = static fn($error, $code = 503) => ['ok'=>false,'code'=>$code,'error'=>$error];
    if (getenv('CACHYMUSIC_SOULSEEK_DISABLED') === '1') return $fail('Soulseek runtime missing from this installation.');
    $port = cachy_soulseek_port();
    if ($port === null) return $fail('Integrated Soulseek service is starting or recovering.');
    if (!in_array($method, ['GET','POST'], true) || !preg_match('#^/[a-zA-Z0-9_/?&=%+.,~:-]*$#D', $path)) return $fail('Invalid local service request',400);
    $headers = "Content-Type: application/json\r\nX-Cachy-Local: 1\r\nConnection: close\r\n";
    $token = getenv('CACHYMUSIC_SOULSEEK_TOKEN');
    if ($token !== false && $token !== '') {
        if (preg_match('/[\r\n]/', $token)) return $fail('Invalid local service token');
        $headers .= "X-Cachy-Token: $token\r\n";
    }
    $body = $method === 'POST' ? (is_string($payload) ? $payload : json_encode($payload ?? new stdClass())) : '';
    if ($body === false || strlen($body)>1048576) return $fail('Local request too large',400);
    $context = stream_context_create(['http'=>['method'=>$method,'header'=>$headers,'content'=>$body,'timeout'=>$timeout,'ignore_errors'=>true,'follow_location'=>0,'max_redirects'=>0,'protocol_version'=>1.1]]);
    $stream = @fopen("http://127.0.0.1:$port$path", 'rb', false, $context);
    if (!$stream) return $fail('Integrated Soulseek service is not responding.');
    $deadline = microtime(true) + $timeout;
    try {
        $meta = stream_get_meta_data($stream); $code=0;
        foreach (($meta['wrapper_data'] ?? []) as $header) if (preg_match('#^HTTP/\S+ (\d{3})#', $header, $m)) $code=(int)$m[1];
        if ($code < 200 || $code >= 600 || ($code >= 300 && $code < 400)) return $fail('Unexpected local HTTP response',502);
        $raw='';
        while (!feof($stream)) {
            $remaining=$deadline-microtime(true); if($remaining<=0) return $fail('Local service response timed out',504);
            stream_set_timeout($stream,(int)$remaining,(int)(($remaining-floor($remaining))*1000000));
            $chunk=fread($stream, min(65536,16777217-strlen($raw)));
            if ($chunk===false || stream_get_meta_data($stream)['timed_out']) return $fail('Local service response timed out',504);
            $raw.=$chunk; if(strlen($raw)>16777216) return $fail('Local service response too large',502);
        }
        $data=json_decode($raw,true);
        if (!is_array($data)) return $fail('Invalid local service response',502);
        return ['ok'=>$code>=200 && $code<300 && ($data['ok']??true)!==false,'code'=>$code,'data'=>$data];
    } finally { fclose($stream); }
}
