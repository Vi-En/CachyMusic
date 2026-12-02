# CachyMusic

Local-first music player for desktop and Android with Web Audio DSP, parametric EQ, local library management, tag and lyrics editing, and built-in Soulseek search and downloads.

## Features

- Local playback with Web Audio DSP, multi-band parametric EQ, subsonic filter, stereo balance, oversampling, and optional continuous PCM/FLAC playback
- Local library indexing, playlists, play queue, listening history, and cover art caching
- Metadata and lyrics editor (FLAC, MP3, WAV, AIFF, Ogg, MP4) with optional MusicBrainz, Cover Art Archive, and LRCLIB lookup
- Built-in Soulseek search and downloads (native TCP client in both desktop and Android builds)
- Native desktop shell (`desktop/`) via Tauri with filesystem access, instant LRU artwork caching, and live USB DAC / 3.5mm audio device detection

## Building from source

Standalone desktop (Linux / Windows, requires Rust toolchain):

```sh
cd desktop && cargo build --release
```

Android APK:

```sh
cd android && gradle assembleRelease
```

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).

## Uninstalling on Linux

```sh
cachymusic uninstall
# or for AppImage / extracted portable folder / source install:
./CachyMusic-*.AppImage uninstall --yes
./uninstall.sh --yes
```
