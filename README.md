# CachyMusic

Local-first Progressive Web App music player with Web Audio DSP, parametric EQ, audio visualizers, customizable themes, and local library management.

## Screenshots

### Desktop Player
![Desktop Player](screenshots/player-desktop.png)

### Parametric Equalizer & DSP
![Parametric Equalizer and DSP](screenshots/eq-desktop.png)

### Themes & Visualizers
![Themes and Visualizers](screenshots/themes-desktop.png)

### Audio Settings
![Audio Settings](screenshots/settings-desktop.png)

### Mobile View
![Mobile View](screenshots/player-mobile.png)

## Features

- **Local playback & library indexing:** Open individual audio files or pick a local music folder directly in the browser with playlist, queue, and listening history management.
- **Web Audio DSP & Parametric EQ:** 11-band equalizer with AutoEq profile import, bass/vocal/treble boosts, headroom limiter, headphone crossfeed, mid/side stereo width, and ultrasonic filtering.
- **Themes & Visualizers:** Multiple built-in themes, a Custom Theme Studio, album artwork view, and canvas-based audio visualizers.
- **Metadata & Lyrics:** Inspect and edit audio tags and lyrics directly in the browser, with optional MusicBrainz, Cover Art Archive, and LRCLIB lookups.
- **Offline-ready PWA:** Installable web app with a tiered Service Worker shell cache.

## Usage

Serve the repository directory over `localhost` or HTTPS using any static web server:

```sh
python3 -m http.server 8080
```

Then open `http://localhost:8080` in a modern browser. You can install it as a standalone app from your browser's install prompt or menu.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
