// CachyMusic - Cross-Platform Standalone Runtime Capability Detector & UI Adapter

let cachedRuntime = null;

function detectOsFamily() {
    if (typeof navigator === 'undefined') return 'linux';
    const ua = navigator.userAgent || '';
    const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    if (/Android/i.test(ua)) return 'android';
    if (/iPad|iPhone|iPod/i.test(ua) || (platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
    if (/Win/i.test(platform) || /Windows/i.test(ua)) return 'windows';
    if (/Mac|Darwin/i.test(platform) || /Macintosh|Mac OS X/i.test(ua)) return 'darwin';
    return 'linux';
}

export async function detectRuntimeCapabilities(forceRefresh = false) {
    if (cachedRuntime && !forceRefresh) return cachedRuntime;

    const osFamily = detectOsFamily();
    const isDesktopApp = typeof window !== 'undefined' && Boolean(window.CachyDesktop?.isDesktop);
    const isAndroidNative = typeof window !== 'undefined'
        && Boolean(window.AndroidBridge && typeof window.AndroidBridge.isAndroid === 'function' && window.AndroidBridge.isAndroid());
    const isStandalonePwa = typeof window !== 'undefined'
        && ((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
            || (typeof navigator !== 'undefined' && navigator.standalone === true));

    if (typeof document !== 'undefined' && document.documentElement) {
        if (!document.documentElement.dataset.os) document.documentElement.dataset.os = osFamily;
    }

    let hasPhpBackend = false;
    let phpOsFamily = null;
    let lanUrl = null;
    let mprisBridge = false, hardwareGain = false;

    if (!isAndroidNative && typeof fetch === 'function' && typeof window !== 'undefined' && ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), isDesktopApp ? 3000 : 900) : null;
        try {
            const res = await fetch('php/api/lan_info.php', {
                method: 'GET',
                cache: 'no-store',
                signal: controller ? controller.signal : undefined
            });
            const ctype = (res.headers.get('content-type') || '').toLowerCase();
            if (res.ok && ctype.includes('application/json')) {
                const raw = await res.text();
                if (!raw.trim().startsWith('<?php') && !raw.trim().startsWith('<')) {
                    const data = JSON.parse(raw);
                    if (data && typeof data === 'object' && ('success' in data || 'lanUrl' in data)) {
                        hasPhpBackend = true;
                        phpOsFamily = data.osFamily || null;
                        lanUrl = data.lanUrl || null;
                        mprisBridge = data.mprisBridge === true;
                        hardwareGain = data.hardwareGain === true;
                    }
                }
            }
        } catch (_) {
            hasPhpBackend = false;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
    if (isDesktopApp && !hasPhpBackend) hasPhpBackend = true;

    const mode = isAndroidNative ? 'android-apk' : (hasPhpBackend ? 'php-desktop' : 'standalone-pwa');
    const resolvedOs = phpOsFamily || osFamily;

    cachedRuntime = {
        mode,
        osFamily: resolvedOs,
        isAndroidNative,
        isIOS: resolvedOs === 'ios',
        isWindows: resolvedOs === 'windows',
        isMacOS: resolvedOs === 'darwin',
        isLinux: resolvedOs === 'linux',
        isStandalonePwa,
        hasPhpBackend,
        lanUrl,
        hasDirectoryPicker: typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function',
        hasOpfs: typeof navigator !== 'undefined' && Boolean(navigator.storage && typeof navigator.storage.getDirectory === 'function'),
        hasIndexedDB: typeof window !== 'undefined' && Boolean(window.indexedDB),
        hasWebAudio: typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext),
        hasAudioWorklet: typeof window !== 'undefined' && Boolean(window.AudioWorkletNode),
        hasMediaSession: typeof navigator !== 'undefined' && 'mediaSession' in navigator,
        hasNotifications: typeof window !== 'undefined' && 'Notification' in window,
        hasMprisBridge: hasPhpBackend && resolvedOs === 'linux' && mprisBridge,
        hasHardwareGain: isAndroidNative || (hasPhpBackend && hardwareGain),
        getSoulseekHost: () => ''
    };

    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.dataset.runtime = cachedRuntime.mode;
        document.documentElement.dataset.os = cachedRuntime.osFamily;
        if (cachedRuntime.isStandalonePwa) {
            document.documentElement.classList.add('is-standalone-pwa');
        }
    }

    return cachedRuntime;
}

export function getRuntime() {
    if (cachedRuntime) return cachedRuntime;
    const osFamily = detectOsFamily();
    const isDesktopApp = typeof window !== 'undefined' && Boolean(window.CachyDesktop?.isDesktop);
    const isAndroidNative = typeof window !== 'undefined'
        && Boolean(window.AndroidBridge && typeof window.AndroidBridge.isAndroid === 'function' && window.AndroidBridge.isAndroid());
    return {
        mode: isAndroidNative ? 'android-apk' : (isDesktopApp ? 'php-desktop' : 'standalone-pwa'),
        osFamily,
        isAndroidNative,
        isIOS: osFamily === 'ios',
        isWindows: osFamily === 'windows',
        isMacOS: osFamily === 'darwin',
        isLinux: osFamily === 'linux',
        isStandalonePwa: false,
        hasPhpBackend: isDesktopApp,
        lanUrl: null,
        hasDirectoryPicker: typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function',
        hasOpfs: typeof navigator !== 'undefined' && Boolean(navigator.storage && typeof navigator.storage.getDirectory === 'function'),
        hasIndexedDB: typeof window !== 'undefined' && Boolean(window.indexedDB),
        hasWebAudio: typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext),
        hasAudioWorklet: typeof window !== 'undefined' && Boolean(window.AudioWorkletNode),
        hasMediaSession: typeof navigator !== 'undefined' && 'mediaSession' in navigator,
        hasNotifications: typeof window !== 'undefined' && 'Notification' in window,
        hasMprisBridge: false,
        hasHardwareGain: isAndroidNative,
        getSoulseekHost: () => ''
    };
}

export function applyRuntimeUiAdaptation(runtime = getRuntime()) {
    if (typeof document === 'undefined') return;

    // Expose system volume only when the runtime reports a supported backend.
    const hwGainRow = document.getElementById('settingsRowHwGain')
        || document.getElementById('settingsHwGainToggleBtn')?.closest('.settingsRowItem, .settingsControlRow, .settingsCard, .settingRow')
        || document.getElementById('settingsHardwareGainCard');
    if (hwGainRow) {
        const showHwGain = Boolean(runtime.hasHardwareGain);
        hwGainRow.style.display = showHwGain ? '' : 'none';
    }

    if(runtime.isAndroidNative){
        for(const id of ['slskSyncCurrentDirBtn','slskModalSyncPlayerDirBtn']){
            const button=document.getElementById(id);if(button){button.textContent='Use app download folder';button.title='Reset download destination to the app-owned folder';}
        }
        const download=document.getElementById('slskModalDownloadDir');if(download){download.placeholder='App-owned Music folder';download.readOnly=true;}
        const share=document.getElementById('slskModalSharedDir');
        const shareSupported=typeof window.AndroidBridge?.openSoulseekSharePicker==='function';
        if(share){share.readOnly=true;share.disabled=!shareSupported;share.placeholder=shareSupported?'Choose an audio folder':'Update Android app for sharing';}
        const sync=document.getElementById('slskModalSyncSharePlayerDirBtn');if(sync){sync.disabled=!shareSupported;sync.textContent='Stop sharing';sync.title='Stop serving shared files';}
        const btn=document.getElementById('slskChangeSharedDirBtn');if(btn)btn.disabled=!shareSupported;
        const text=document.getElementById('slskSharedPathText');if(text)text.textContent=shareSupported?'No shared folder':'Uploads unavailable';
    }
    // 2. Android Device Music button: adapt cleanly on non-Android platforms so there are zero dead buttons
    const folderChoice = document.getElementById('settingsChooseFolderBtn');
    if(folderChoice)folderChoice.hidden=Boolean(runtime.hasPhpBackend);
    const scanDeviceBtn = document.getElementById('settingsScanDeviceMusicBtn');
    if (scanDeviceBtn) {
        if (runtime.isAndroidNative) {
            scanDeviceBtn.style.display = '';
        } else {
            scanDeviceBtn.textContent = runtime.isIOS ? 'IMPORT AUDIO FILES' : 'IMPORT FILES...';
            scanDeviceBtn.title = 'Import audio files directly into offline PWA library';
        }
    }

    // 3. Server path input & Scan action when running purely in standalone PWA / APK without PHP backend
    const folderPathInput = document.getElementById('folderPathInput');
    const scanFolderBtn = document.getElementById('scanFolderBtn');
    const browseFolderBtn = document.getElementById('browseFolderBtn');
    const folderTrayLabel = document.querySelector('.folderTrayLabel');
    const folderTrayHelp = document.querySelector('.folderTrayHelp');

    if (!runtime.hasPhpBackend) {
        if (folderPathInput) {
            folderPathInput.readOnly = true;
            folderPathInput.placeholder = runtime.isIOS
                ? 'Tap Browse / Import to add local audio files'
                : 'Select a music folder or audio files from device';
        }
        if (folderTrayLabel) folderTrayLabel.textContent = 'LOCAL LIBRARY SOURCE';
        if (folderTrayHelp) {
            folderTrayHelp.textContent = runtime.isIOS
                ? 'Choose audio files from Files / iCloud Drive to store offline in CachyMusic'
                : 'Choose a local music folder or audio files to index offline in your browser library';
        }
        if (browseFolderBtn) {
            browseFolderBtn.textContent = runtime.isIOS ? 'IMPORT FILES...' : 'CHOOSE FOLDER...';
        }
        if (scanFolderBtn) {
            scanFolderBtn.querySelector('span').textContent = 'RESCAN';
        }
    }

    // 4. Empty state messaging
    const emptySub = document.getElementById('playerEmptySub');
    const chooseBtn = document.getElementById('playerChooseDirBtn');
    if (chooseBtn) {
        chooseBtn.textContent = runtime.isIOS ? 'Import audio files' : 'Add music folder';
    }
    if (runtime.isIOS) {
        document.getElementById('playerOpenFilesBtn')?.setAttribute('hidden', '');
        if (emptySub) emptySub.textContent = 'Import audio files from your device to start listening.';
    }
}
