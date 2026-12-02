// CachyMusic - Directional Artwork Prefetcher & Bounded Image Decode Cache

const DEFAULT_COVER = 'resources/images/default.svg';

/**
 * Resolves the lightweight thumbnail URL for a library track row.
 */
const thumbMemo=new WeakMap();
export function resolveTrackThumbUrl(track) {
    if(!track||typeof track!=='object')return DEFAULT_COVER;
    const old=thumbMemo.get(track);
    if(old&&old.cover===track.cover&&old.thumb===track.coverThumb)return old.url;
    const url=computeTrackThumbUrl(track);
    thumbMemo.set(track,{cover:track.cover,thumb:track.coverThumb,url});
    return url;
}
function computeTrackThumbUrl(track) {
    if (!track) return DEFAULT_COVER;
    if (track.coverThumb) return track.coverThumb;
    const raw = track.cover;
    if (!raw || typeof raw !== 'string') return DEFAULT_COVER;
    if (raw.startsWith('data:') || raw.startsWith('blob:') || raw.includes('default.svg')) return raw;
    // Only our thumbnail endpoints understand this parameter. Preserve external
    // signed URLs, fragments, and ordinary artwork paths exactly.
    try {
        const base = globalThis.location?.href || 'https://appassets.androidplatform.net/index.html';
        const u = new URL(raw, base);
        if (u.origin !== new URL(base).origin || !/(?:^|\/)php\/api\/cover\.php$|^\/android-media-art$/.test(u.pathname)) return raw;
        if (u.searchParams.has('thumb')) return raw;
        const hashAt = raw.indexOf('#');
        const path = hashAt < 0 ? raw : raw.slice(0, hashAt);
        return path + (path.includes('?') ? '&thumb=1' : '?thumb=1') + (hashAt < 0 ? '' : raw.slice(hashAt));
    } catch (_) { return raw; }
}

// Managed PHP can acknowledge a queued cover with an empty 202 response.
// An img cannot inspect HTTP status; explicit deferred requests make pending
// work an image error rather than a successful, permanently blank placeholder.
function deferredCover(url) {
    try {
        const base=globalThis.location?.href;
        const u=new URL(url,base);
        if(u.origin===new URL(base).origin && /(?:^|\/)php\/api\/cover\.php$/.test(u.pathname)) {
            u.searchParams.set('defer','1');return u.href;
        }
    } catch {}
    return null;
}
const bindings=new WeakMap();
export function releaseTrackArtwork(img) {
    const old=bindings.get(img);
    if(old){clearTimeout(old.timer);img.removeEventListener('error',old.error);bindings.delete(img);}
    img.removeAttribute('src');
}
export function bindTrackArtwork(img,track,highPriority=false) {
    const thumb=resolveTrackThumbUrl(track), full=track?.cover||DEFAULT_COVER;
    const previous=bindings.get(img);
    if('fetchPriority' in img)img.fetchPriority=highPriority?'high':'low';
    if(previous?.thumb===thumb&&previous.full===full)return;
    if(previous)releaseTrackArtwork(img);
    const candidates=[...new Set([thumb,full].filter(x=>x&&x!==DEFAULT_COVER))];
    const job={thumb,full,index:0,retries:0,timer:null,error:null};
    bindings.set(img,job);
    const assign=()=>{if(bindings.get(img)!==job)return;const raw=candidates[job.index];img.src=raw?(deferredCover(raw)||raw):DEFAULT_COVER;};
    job.error=()=>{
        if(bindings.get(img)!==job||!candidates[job.index]||img.getAttribute('src')===DEFAULT_COVER)return;
        const raw=candidates[job.index];
        // Retry transient managed-cover admission/extraction, then try the
        // original if the thumbnail is unavailable. No global retry queue.
        if(deferredCover(raw)&&job.retries<6){
            const delay=[120,250,500,1000,2000,4000][job.retries++];
            img.src=DEFAULT_COVER;
            clearTimeout(job.timer);job.timer=setTimeout(()=>{job.timer=null;if(img.isConnected)assign();},delay);
        }else{job.index++;job.retries=0;assign();}
    };
    img.addEventListener('error',job.error);assign();
}

function extractIndexedUri(thumbUrl) {
    if (!thumbUrl || !thumbUrl.includes('/android-media-art?')) return '';
    try {
        const u = new URL(thumbUrl, 'https://appassets.androidplatform.net');
        if (u.pathname !== '/android-media-art') return '';
        const raw = u.searchParams.get('uri') || '';
        return raw.startsWith('content://') ? raw : '';
    } catch (_) {
        return '';
    }
}

/**
 * Bounded LRU thumbnail prefetcher that keeps upcoming rows decoded and notifies
 * the native Android artwork engine of high-priority scroll targets ahead of paint.
 */
export function createArtworkPrefetcher({
    maxEntries = 192,
    maxInFlight = 6,
    maxDecodedBytes = 48 * 1024 * 1024,
    maxNativeBatch = 48,
    bridge = typeof window !== 'undefined' ? window.AndroidBridge : null,
    ImageCtor = typeof Image !== 'undefined' ? Image : null
} = {}) {
    const decoded = new Map();
    const inFlight = new Map();
    const queue = [];
    let activeCount = 0;
    let decodedBytes = 0;
    let paused = false;

    function touch(url, img) {
        const bytes = Math.max(0, (img.naturalWidth || 0) * (img.naturalHeight || 0) * 4);
        drop(url);
        if (bytes > maxDecodedBytes) return;
        decoded.set(url, {img, bytes});
        decodedBytes += bytes;
        while (decoded.size > maxEntries || decodedBytes > maxDecodedBytes) drop(decoded.keys().next().value);
    }

    function drop(url) {
        const entry = decoded.get(url);
        if (entry) decodedBytes -= entry.bytes;
        decoded.delete(url);
    }

    function drain() {
        if (!ImageCtor || paused) return;
        while (activeCount < maxInFlight && queue.length > 0) {
            const url = queue.shift();
            if (!url || decoded.has(url) || inFlight.has(url)) continue;
            const job = {valid: true};
            inFlight.set(url, job);
            activeCount++;
            const img = new ImageCtor();
            img.decoding = 'async';
            const finish = (keep) => {
                if (inFlight.get(url) !== job) return;
                inFlight.delete(url);
                activeCount--;
                if (keep && job.valid && !paused) touch(url, img);
                drain();
            };
            if (typeof img.decode === 'function') {
                img.src = url;
                Promise.resolve().then(() => img.decode()).then(() => finish(true), () => finish(false));
            } else {
                img.onload = () => finish(true);
                img.onerror = () => finish(false);
                img.src = url;
            }
        }
    }

    function scheduleUrl(url) {
        if (!url || url === DEFAULT_COVER || url.includes('default.svg')) return;
        if (decoded.has(url)) {
            touch(url, decoded.get(url).img);
            return;
        }
        if (inFlight.has(url) || queue.includes(url) || queue.length >= maxEntries) return;
        queue.push(url);
    }

    function prefetchWindow(tracks, startIdx, endIdx, direction = 1, velocityPxPerMs = 0) {
        if (paused || !Array.isArray(tracks) || tracks.length === 0) return;
        const fastBoost = Math.min(48, Math.floor(Math.abs(velocityPxPerMs) * 18));
        const ahead = 36 + fastBoost;
        const behind = 12;
        const dir = direction < 0 ? -1 : 1;

        const lo = Math.max(0, startIdx - (dir < 0 ? ahead : behind));
        const hi = Math.min(tracks.length, endIdx + (dir > 0 ? ahead : behind));

        const orderedIndices = [];
        if (dir >= 0) {
            for (let i = startIdx; i < hi; i++) orderedIndices.push(i);
            for (let i = startIdx - 1; i >= lo; i--) orderedIndices.push(i);
        } else {
            for (let i = endIdx - 1; i >= lo; i--) orderedIndices.push(i);
            for (let i = endIdx; i < hi; i++) orderedIndices.push(i);
        }

        // Replace stale unstarted queue entries from prior scroll positions with current priority targets.
        queue.length = 0;
        const androidBatch = [];
        for (const i of orderedIndices) {
            const url = resolveTrackThumbUrl(tracks[i]);
            if (!url || url.includes('default.svg') || decoded.has(url)) continue;
            scheduleUrl(url);
            if (androidBatch.length < maxNativeBatch) {
                const rawUri = extractIndexedUri(url);
                if (rawUri) androidBatch.push(rawUri);
            }
        }

        if (androidBatch.length > 0 && typeof bridge?.prefetchArtwork === 'function') {
            try {
                bridge.prefetchArtwork(JSON.stringify(androidBatch));
            } catch (_) {}
        }
        drain();
    }

    function invalidate(url) {
        if (!url) return;
        drop(url);
        if (inFlight.has(url)) inFlight.get(url).valid = false;
        const queued = queue.indexOf(url);
        if (queued >= 0) queue.splice(queued, 1);
        const rawUri = extractIndexedUri(url);
        if (rawUri && typeof bridge?.invalidateArtwork === 'function') {
            try { bridge.invalidateArtwork(rawUri); } catch (_) {}
        }
    }

    function clear() {
        decoded.clear();
        decodedBytes = 0;
        queue.length = 0;
        for (const job of inFlight.values()) job.valid = false;
    }

    function setPaused(value) {
        paused = Boolean(value);
        if (paused) {
            queue.length = 0;
            for (const job of inFlight.values()) job.valid = false;
        }
    }

    return {
        prefetchWindow,
        invalidate,
        clear,
        setPaused,
        has: url => decoded.has(url),
        get cachedCount() { return decoded.size; }
    };
}
