// CachyMusic Audio Workstation - Tiered Service Worker (Critical Shell + Lazy Runtime)
// Cache Storage is shared by every installation on an origin. Scope the
// cache name so a subdirectory installation cannot evict another one.
const CACHE_PREFIX = 'cachymusic-shell:' + encodeURIComponent(self.registration.scope) + ':';
const CACHE_VERSION = '3.0.0-dev.7.57.4';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;
const CACHE_RUNTIME_NAME = CACHE_PREFIX + 'runtime:' + CACHE_VERSION;
const MAX_RUNTIME_ENTRIES = 128;

const CRITICAL_PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './stylesheets/homepage.css',
  './stylesheets/task-feedback.css',
  './stylesheets/playlist-workspace.css',
  './stylesheets/interaction-refinement.css',
  './stylesheets/custom-theme.css',
  './stylesheets/capri-signal.css',
  './stylesheets/activity-settings.css',
  './resources/images/prints/capri-signal.svg',
  './resources/images/prints/capri-signal-mobile.svg',
  './resources/images/seasonal/vernal.svg',
  './resources/images/seasonal/solstice.svg',
  './resources/images/seasonal/harvest.svg',
  './resources/images/seasonal/frost.svg',
  './resources/images/seasonal/vernal-mobile.svg',
  './resources/images/seasonal/solstice-mobile.svg',
  './resources/images/seasonal/harvest-mobile.svg',
  './resources/images/seasonal/frost-mobile.svg',


  './stylesheets/interaction.css',
  './stylesheets/library-rows.css',
  './stylesheets/settings-navigation.css',
  './stylesheets/surface-shapes.css',
  './stylesheets/metadata-editor.css',
  './stylesheets/volume-controls.css',
  './stylesheets/eq-spectrum.css',
  './stylesheets/tokens.css',
  './stylesheets/themes.css',
  './stylesheets/layout.css',
  './stylesheets/components.css',
  './stylesheets/refined.css',
  './stylesheets/soulseek-responsive.css',
  './stylesheets/theme-identities.css',
  './stylesheets/layout-adjustments.css',
  './stylesheets/visualizer-platter.css',
  './scripts/theme-preload.js',
  './scripts/pwa-init.js',
  './scripts/dsp-worklet-processor.js',
  './scripts/modules/frame-scheduler.js',
  './scripts/modules/keyboard-shortcuts.js',
  './scripts/modules/listening-history.js',
  './scripts/modules/listening-history-ui.js',
  './scripts/modules/listening-image.js',
  './scripts/modules/recording-lease.js',
  './scripts/modules/listening-history-model.js',
  './scripts/modules/library-query-controller.js',
  './scripts/modules/transport-controls.js',
  './scripts/modules/settings-navigation.js',
  './scripts/modules/preference-storage.js',
  './scripts/modules/utils.js',
  './scripts/modules/notification-center.js',
  './scripts/modules/icons.js',
  './scripts/modules/state.js',
  './scripts/modules/runtime-capabilities.js',
  './scripts/modules/tag-parser.js',
  './scripts/modules/genre-normalization.js',
  './scripts/modules/tag-parser-impl.js',
  './scripts/modules/local-library.js',
  './scripts/modules/offline-write-journal.js',
  './scripts/modules/modal-focus.js',
  './scripts/modules/local-source.js',
  './scripts/modules/decode-budget.js',
  './scripts/modules/artwork-cache.js',
  './scripts/modules/indexing-worker.js',
  './scripts/modules/indexing-client.js',
  './scripts/modules/media-session.js',
  './scripts/modules/ui-elements.js',
  './scripts/modules/desktop-motion.js',
  './scripts/modules/control-ui.js',
  './scripts/modules/themes.js',
  './scripts/modules/audio-context-policy.js',
  './scripts/modules/audio-feature-routing.js',
  './scripts/modules/audio-graph-lifecycle.js',
  './scripts/modules/eq-spectrum.js',
  './scripts/modules/spectrum-bands.js',
  './scripts/modules/peq-curve.js',
  './scripts/modules/ultrasonic-status.js',
  './scripts/modules/audio-engine.js',
  './scripts/modules/audio-policies.js',
  './scripts/modules/playback-profile.js',
  './scripts/modules/audio-settings-status.js',
  './scripts/modules/audio-change-policy.js',
  './scripts/modules/dsp-control-transaction.js',
  './scripts/modules/mixer-write-queue.js',
  './scripts/modules/audio-output-hold.js',
  './scripts/modules/worklet-ack.js',
  './scripts/modules/platter-gesture.js',
  './scripts/modules/player-core.js',
  './scripts/modules/track-session.js',
  './scripts/modules/player-marquee.js',
  './scripts/modules/player-presentation.js',
  './scripts/modules/track-analysis-ui.js',
  './scripts/modules/track-analysis-worker.js',
  './scripts/modules/mpris-client.js',
  './scripts/modules/signal-path-model.js',
  './scripts/modules/signal-path-ui.js',
  './scripts/modules/progress-scrubber.js',
  './scripts/modules/library.js',
  './scripts/modules/server-scan.js',
  './scripts/modules/library-transition.js',
  './scripts/modules/playlist-model.js',
  './scripts/modules/playlist-playback.js',
  './scripts/modules/peq-workstation.js',
  './scripts/modules/peq-extras.js',
  './scripts/modules/dynamics-settings.js',
  './scripts/modules/eq-presets.js',
  './scripts/modules/signal-live.js',
  './scripts/modules/software-audio-decoder.js',
  './scripts/modules/player-progress.js',
  './scripts/modules/media-element-events.js',
  './scripts/modules/audio-preferences-ui.js',
  './scripts/modules/library-query.js',
  './scripts/modules/library-query-worker.js',
  './scripts/modules/metadata-providers.js',
  './scripts/modules/artwork-validation.js',
  './scripts/modules/ogg-tag-writer.js',
  './scripts/modules/mp4-tag-writer.js',
  './scripts/modules/lyrics.js',
  './scripts/modules/theme-catalog.js',
  './scripts/modules/settings.js',
  './scripts/modules/android-native-playback.js',
  './scripts/modules/android-pcm-reader.js',
  './scripts/modules/artwork-loader.js',
  './scripts/modules/app.js',
  './scripts/modules/peak-limiter.js',
  './scripts/modules/pcm-reader.js',
  './scripts/modules/flac-reader.js',
  './scripts/modules/pcm-range.js',
  './scripts/modules/pcm-worker.js',
  './scripts/modules/pcm-stream.js',
  './scripts/modules/pcm-transition.js',
  './scripts/modules/permission-preflight.js',
  './resources/images/music-hanzi.svg',
  './resources/images/app-icon.svg',
  './resources/images/icon-192.png',
  './resources/images/icon-512.png',
  './resources/images/icon-maskable-192.png',
  './resources/images/icon-maskable-512.png',
  './resources/images/default.svg',
  './resources/images/theme-previews/vernal.webp',
  './resources/images/theme-previews/solstice.webp',
  './resources/images/theme-previews/harvest.webp',
  './resources/images/theme-previews/frost.webp',
  './resources/images/theme-previews/indigo-tide.svg',
  './resources/images/prints/indigo-tide.svg',
  './resources/images/prints/indigo-tide-mobile.svg',
  './scripts/modules/visualizers/indigo-tide.js',
  './scripts/modules/visualizers/ink-scenes.js',
  './scripts/modules/visualizers/ink-plates/indigo-tide.js',
  './scripts/modules/visualizers/ink-renderer.js',
  './scripts/modules/visualizers/ink-artwork.js',
  // REVIEWED_PRINT_ASSETS
  './resources/images/theme-previews/abyssal-void.webp',
  './resources/images/theme-previews/alien-paradise.webp',
  './resources/images/theme-previews/blue-note-console.webp',
  './resources/images/theme-previews/carbon-signal.webp',
  './resources/images/theme-previews/copper-reel.webp',
  './resources/images/theme-previews/default.webp',
  './resources/images/theme-previews/dissonance.webp',
  './resources/images/theme-previews/euclid-horizon.webp',
  './resources/images/theme-previews/minimalist-dark.webp',
  './resources/images/theme-previews/minimalist-light.webp',
  './resources/images/theme-previews/minimalist-obsidian.webp',
  './resources/images/theme-previews/minimalist-warm.webp',
  './resources/images/theme-previews/nms.webp',
  './resources/images/theme-previews/orchid-matrix.webp',
  './resources/images/theme-previews/paper-sonata.webp',
  './resources/images/theme-previews/sentinel.webp',
  './resources/images/prints/night-district.svg',
  './resources/images/prints/afterimage-runner.svg',
  './resources/images/prints/afterimage-runner-mobile.svg',
  './resources/images/theme-previews/night-district.webp',
  './scripts/modules/visualizers/night-district.js',
  './resources/images/theme-previews/afterimage-runner.webp',
  './scripts/modules/visualizers/afterimage-runner.js',
  './resources/images/theme-previews/capri-signal.webp',
  './scripts/modules/visualizers/capri-signal.js',
  './scripts/modules/visualizers/neon-editions.js',
  './scripts/modules/visualizers/capri-artwork.js',
  // CAPRI_REVIEWED_ASSETS
  './resources/images/capri/neutral-7e69bfdabc367bbe.webp',
  './resources/images/capri/smile-7bc970b8e54ad957.webp',
  './scripts/modules/visualizers/print-wave.js',
  './resources/images/theme-previews/solar-eclipse.webp'
];

const OPTIONAL_RUNTIME_ASSETS = [
  './scripts/modules/color-contrast.js',
  './scripts/modules/custom-theme-textures.js',
  './scripts/modules/custom-theme-schema.js',
  './scripts/modules/theme-asset-worker.js',
  './scripts/modules/custom-theme-store.js',
  './scripts/modules/custom-theme-engine.js',
  './scripts/modules/custom-theme-studio-ui.js',
  './scripts/modules/pwa-install.js',
  './scripts/modules/app-badge.js',
  './scripts/modules/soulseek-ui-budget.js',
  './scripts/modules/soulseek-transport.js',
  './scripts/modules/soulseek-result-metadata.js',
  './scripts/modules/metadata-editor.js',
  './scripts/modules/soulseek-client.js',
  './scripts/modules/soulseek-controls.js',
  './scripts/modules/flac-tag-writer.js',
  './scripts/modules/mp3-tag-writer.js',
  './scripts/modules/container-tag-writer.js',
  './scripts/modules/visualizers/alloy.js',
  './scripts/modules/visualizers/amethyst.js',
  './scripts/modules/visualizers/bloom.js',
  './scripts/modules/visualizers/blue-note-console.js',
  './scripts/modules/visualizers/canvas-geometry.js',
  './scripts/modules/visualizers/canvas-shadow.js',
  './scripts/modules/visualizers/carbon-signal.js',
  './scripts/modules/visualizers/copper-reel.js',
  './scripts/modules/visualizers/crimson.js',
  './scripts/modules/visualizers/graphite.js',
  './scripts/modules/visualizers/instrument-rim.js',
  './scripts/modules/visualizers/jade.js',
  './scripts/modules/visualizers/midnight.js',
  './scripts/modules/visualizers/orbit.js',
  './scripts/modules/visualizers/orchid-matrix.js',
  './scripts/modules/visualizers/paper.js',
  './scripts/modules/visualizers/paper-sonata.js',
  './scripts/modules/visualizers/particles.js',
  './scripts/modules/visualizers/record-dial.js',
  './scripts/modules/visualizers/registry.js',
  './scripts/modules/visualizers/vernal.js',
  './scripts/modules/visualizers/solstice.js',
  './scripts/modules/visualizers/harvest.js',
  './scripts/modules/visualizers/frost.js',

  './scripts/modules/visualizers/liquid-wave.js',
  './scripts/modules/visualizers/segmented-bars.js',
  './scripts/modules/visualizers/sleeve.js',
  './scripts/modules/visualizers/station.js',
  './scripts/modules/visualizers/studio.js',
  './scripts/modules/visualizers/themed-wave.js',
  './scripts/modules/visualizer-budget.js',
  './scripts/modules/visualizer.js',
  './scripts/modules/p2p.js',
  './scripts/modules/android-soulseek-bridge.js'
];

// Cache only the immutable application shell & allowlisted optional modules.
// No private metadata, covers, audio or API responses.
const scopePath = (asset) => new URL(asset, self.registration.scope).pathname;
const CRITICAL_SHELL = new Set(CRITICAL_PRECACHE_ASSETS.map(scopePath));
const OPTIONAL_SHELL = new Set(OPTIONAL_RUNTIME_ASSETS.map(scopePath));

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Installation fails if even one required critical asset is missing. Keep old active build.
    await cache.addAll(
      CRITICAL_PRECACHE_ASSETS.map(asset => new Request(new URL(asset, self.registration.scope), { cache: 'reload' }))
    );
  })());
});

self.addEventListener('message', event => {
  if (event?.data && event.data.type === 'CACHY_SKIP_WAITING' && typeof self.skipWaiting === 'function') {
    event.waitUntil(Promise.resolve(self.skipWaiting()));
  }
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(key => key !== CACHE_NAME && key !== CACHE_RUNTIME_NAME && key.startsWith(CACHE_PREFIX))
        .map(key => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

// Artwork misses are deferred only for controlled image requests. API/media
// responses are never stored in CacheStorage. Unmanaged servers remain compatible.
let coverInFlight = 0;
async function fetchCover(request) {
  const fallback = async () => {
    const cache = await caches.open(CACHE_NAME);
    return (await cache.match(new Request(new URL('resources/images/default.svg', self.registration.scope))))
      || new Response('', { status: 503 });
  };
  if (coverInFlight >= 24) return fallback();
  coverInFlight++;
  const deadline = Date.now() + 15000;
  const url = new URL(request.url);
  url.searchParams.set('defer', '1');
  try {
    while (Date.now() < deadline) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
      let response;
      try {
        response = await fetch(url.href, {
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal
        });
      } finally {
        clearTimeout(timer);
      }
      if (response.status !== 202 && response.status !== 503) return response;
      // A 503 without the pending protocol's retry header is a real error.
      if (response.headers.get('Retry-After') !== '1') return response;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return fallback();
  } catch (_) {
    return fallback();
  } finally {
    coverInFlight--;
  }
}

async function fetchOptionalAsset(request) {
  const cache = await caches.open(CACHE_RUNTIME_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const response = await fetch(request, { credentials: 'same-origin', redirect: 'error' });
    if (response && response.ok && (response.type === 'basic' || !response.type)) {
      if (typeof cache.put === 'function') {
        await cache.put(request, response.clone());
        if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
          const entries = await cache.keys();
          while (entries.length > MAX_RUNTIME_ENTRIES) {
            const oldest = entries.shift();
            if (oldest) await cache.delete(oldest);
          }
        }
      }
    }
    return response;
  } catch (_) {
    return new Response('Optional module unavailable offline', { status: 503 });
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.destination === 'image' && url.pathname === scopePath('php/api/cover.php')) {
    // Explicit deferred requests are owned by the virtual row. Avoid duplicate
    // polling and successful temporary placeholders from the service worker.
    if (url.searchParams.get('defer') === '1') return;
    event.respondWith(fetchCover(request));
    return;
  }
  if (CRITICAL_SHELL.has(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request, { ignoreSearch: true });
      return cached || new Response('Application asset unavailable', { status: 503 });
    })());
    return;
  }
  if (OPTIONAL_SHELL.has(url.pathname)) {
    event.respondWith(fetchOptionalAsset(request));
  }
});
