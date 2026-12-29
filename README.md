<div align="center">
  <img src="public/icon.png" alt="ClassiTunes Icon" width="128" height="128" />
  <h1>ClassiTunes</h1>
  <p><strong>A nostalgic, high-performance desktop music player, metadata organizer, and hardware device synchronizer</strong></p>
  <p>Engineered with React 19, TypeScript, Vite, Tailwind CSS, and Tauri v2 (Rust).</p>

  <p>
    <a href="#key-features">Features</a> •
    <a href="#audio-cd-playback-ripping--disc-burning">CD Ripping & Burning</a> •
    <a href="#mini-player--native-desktop-integration">Mini Player & OS UI</a> •
    <a href="#hardware-device-synchronization">Device Sync</a> •
    <a href="#supported-audio-formats">Formats</a> •
    <a href="#device--os-compatibility">Compatibility</a> •
    <a href="#installation--running">Installation</a> •
    <a href="#development--building">Building</a> •
    <a href="#technical-architecture">Architecture</a> •
    <a href="#keyboard-shortcuts">Shortcuts</a> •
    <a href="#license">License</a>
  </p>

  <br />
  <img src="assets/screenshot.jpg" alt="ClassiTunes Application Screenshot" width="920" style="border-radius: 8px; box-shadow: 0 4px 24px rgba(0,0,0,0.5);" />
</div>

---

## Overview

**ClassiTunes** brings the golden era of classic desktop jukeboxes into the modern era. Combining the familiar clarity of classic iTunes-inspired navigation with high-performance native desktop engineering, ClassiTunes delivers local library indexing for 10,000+ tracks, a native Rust audio engine, a 10-band graphic equalizer, direct physical metadata tagging, Audio CD playback & ripping, Audio CD & MP3 CD burning, online MusicBrainz & Apple iTunes metadata lookup, smart & M3U playlists, a floating Mini Player, and seamless hardware device synchronization (iPods, MP3 players, and Android DAPs).

Powered by **Tauri v2** (Rust + React 19), ClassiTunes is **local-first** with zero third-party telemetry.

---

## Key Features

### 🎵 High-Fidelity Native Audio Engine
- **Native Rust Audio Pipeline (`Symphonia` + `CPAL`):** Gapless decoding and playback with high-precision seeking, custom volume curves, shuffle, and single/all repeat modes.
- **Automatic Audio Device Switching:** Seamlessly follows OS output device changes (e.g., connecting or disconnecting Bluetooth headphones) without interrupting playback.
- **Audio Normalization & Gain Boost:** Consistent perceived loudness across diverse masters, plus optional configurable dB audio gain boost.
- **Adjustable Crossfading:** Smooth track transitions with configurable 1–12 second crossfade durations.
- **Variable Playback Speed:** Adjust playback speed from `0.50x` to `2.00x` via the Status Bar or Controls menu.
- **10-Band Graphic Equalizer:** 32 Hz to 16 kHz frequency control with pre-amp gain and 17 handcrafted presets (*Acoustic*, *Bass Booster*, *Rock*, *Classical*, *Electronic*, *Jazz*, *Vocal Booster*, and more).
- **Interactive Fullscreen Visualizers:** Real-time FFT spectrum visualizers featuring 5 modes: *Classic Bars*, *Laser Wave*, *Frequency Ring*, *Cosmic Particles*, and *Retro Grid*.
- **Keep Awake During Playback:** Optional sleep prevention while music is actively playing.

### 📁 Library Management, Playlists & Discovery
- **Flexible Browsing Modes:** Switch between **Detailed List View** (customizable, resizable, and reorderable columns via **View → Customize Columns…**, translucent rubber-band selection box, star ratings, play counts, checkboxes) and **Album Grid View** (with optional alphabetical grouping and sort by Album, Artist, Year, or Genre), alongside **Dark**, **Light**, and **System Default** themes and a transparency toggle.
- **Smart Multi-Word & Fuzzy Search:** Scoped to your active view, playlist, or connected device. Supports multi-word partial matching (e.g., `ikaw yeng` matches `Ikaw (2024) - Yeng`), diacritic-insensitive matching (`Celine` matches `Céline`), and apostrophe-agnostic matching (`dont` matches `don't`).
- **Duplicate Finder:** Classic iTunes-style **View → Show Duplicate Items** (`Title + Artist`) and **Show Exact Duplicate Items** (`Title + Artist + Album`) with a one-click banner to return to all items.
- **Smart Playlists & Playlist Folders:** Organize playlists into collapsible nested folders, or build rule-based Smart Playlists matching *All* or *Any* criteria (Artist, Genre, Rating, Year, Play Count, BPM, Format, Media Kind, Last Played, etc.).
- **M3U / M3U8 Import & Export + CSV Export:** Import standard `.m3u` / `.m3u8` playlists with smart normalized track matching against your library, export playlists or entire playlist folders to `.m3u8`, or export any view to `.csv`.
- **Disk Auto-Organizer & Drag-and-Drop:** Drag music files or entire folder trees directly into the window, and optionally auto-organize files into `<Music Directory>/<Artist>/<Album>/<TrackNumber> - <Title>.<ext>`.
- **Large-Library Architecture (10,000+ tracks):** Virtualized list and grouped album grids, pre-indexed in-memory search, 360×360 cached artwork thumbnails scoped by artist + album (preventing cover art bleed across shared album titles like *"Greatest Hits"*), and a crash-safe binary snapshot + append-only journal database.

### 🏷️ Native Metadata & Tag Editor ("Get Info")
- **Single & Batch Tag Editing:** Inspect and edit Title, Artist, Album Artist, Album, Composer, Publisher, Year, Track Number & Total, Disc Number & Total, BPM, Genre, Media Kind, Rating, and Comments.
- **Direct Physical Tag Writing:**
  - **MP3 & ADTS AAC:** ID3v2 tagging with embedded JPEG/PNG album art.
  - **M4A, M4B, MP4:** Native MP4 `ilst` atom tagging via Rust `mp4ameta` (with clean audio-stream handoff so editing the currently playing track avoids audio glitches).
  - **FLAC & OGG:** Native Vorbis comment tagging via `lofty`.
- **Embedded Artwork & Lyrics Inspector:** Extract, replace, paste, preview, or remove embedded cover art, and view/edit embedded lyrics.
- **Online Song Metadata Lookup (`Edit → Get Song Info…`):** Automatically look up missing or messy tags and 600×600 cover art for single or multi-selected/checked songs using **MusicBrainz**, **Apple iTunes**, or **Both** (with partial-match scoring and an optional *"Only fill missing fields"* safeguard), writing tags and embedded artwork directly to disk on Apply.

---

## Audio CD Playback, Ripping & Disc Burning

ClassiTunes includes full cross-platform optical disc support modeled after classic iTunes:

### 💿 Audio CD Playback & Ripping
- **Direct Audio CD Playback:** Play Red Book Audio CDs directly from the **DEVICES** sidebar with full seeking, playback controls, and customizable/resizable CD track columns.
- **MP3 / Audio Data Disc Playback:** Insert data CDs/DVDs containing MP3, M4A, FLAC, WAV, or OGG files to browse and play them read-only with full embedded ID3/MP4/Vorbis tag reading.
- **Multi-Format CD Ripping:** Rip checked tracks (skipping unchecked tracks cleanly with `Skip` status) into your Music folder in **FLAC** (44.1 kHz / 16-bit lossless), **AAC (`.m4a`, 128–256 kbps)**, **MP3 (128–320 kbps)**, **OGG Vorbis (128–320 kbps, with FFmpeg)**, or **WAV (1411 kbps PCM)**.
  - Live per-track ripping progress bar in the top LCD display, silent background Library import as each track completes, optional auto-eject on completion, and a classic completion chime.
- **Get CD Info (MusicBrainz + Apple iTunes + Local Persistence):**
  - Open **Get CD Info** to auto-identify discs via **MusicBrainz** (DiscID + Fuzzy TOC), search **Apple iTunes**, or combine **Both** (automatic MusicBrainz tracklist + Apple iTunes 600×600 cover art & genre enrichment), or edit album/track metadata and paste artwork from your clipboard manually.
  - All fetched or manually entered CD metadata and compressed 600×600 covers persist locally per disc across view switches and app restarts.

### 🔥 Audio CD & MP3 CD Burning
- **Blank Disc Detection & Drag-and-Drop Queue:** Insert a blank CD-R/CD-RW to reveal the optical burner under **DEVICES**, or right-click any playlist/tracks → **Copy to → Burn to CD** (automatically shown when a burner is detected).
- **Two Disc Formats (configured under `Options → Audio CD`):**
  - **Audio CD (Red Book CD-DA):** Decodes any supported format (FLAC, MP3, M4A, ALAC, OGG, WAV, etc.) to 44.1 kHz / 16-bit stereo PCM with configurable write speed, 0s or 2s track gap, and 80-minute capacity meter.
  - **MP3 CD (ISO-9660 / Joliet Data Disc):** Packs hundreds of MP3 tracks onto a single 700 MB disc (transcoding non-MP3 tracks automatically) with a live MB capacity meter.
- **Cross-Platform Native Burn Backends:**
  - **Windows:** Native Win32 COM **IMAPIv2** (`MsftDiscMaster2` / `MsftDiscFormat2TrackAtOnce` / `MsftDiscFormat2Data`).
  - **macOS:** Native `drutil burn -audio` / `drutil burn -iso9660 -joliet`.
  - **Linux:** `wodim` / `cdrecord` + `genisoimage` / `xorriso`.

---

## Mini Player & Native Desktop Integration

- **Classic Floating Mini Player (`Ctrl+Shift+M` / `Cmd+Shift+M`):**
  - Compact `360 × 84` classic iTunes-inspired floating player with a scrolling Artist marquee LCD, playback controls, inline volume slider, and flash-free switching back to the main window.
  - **Always on Top** pin toggle (automatically disabled with an explanatory tooltip on native Linux Wayland sessions where compositor policy restricts window pinning).
  - Independent, multi-monitor-safe window position persistence so neither the Main Window nor Mini Player restores off-screen.
- **Platform-Native Menu Bar:**
  - **Windows:** Classic iTunes 6-style single-plane frameless title & menu bar (`File`, `Edit`, `View`, `Controls`, `Window`, `Help`) with centered title and responsive dropdown menus, plus **Windows Taskbar thumbnail playback controls**.
  - **macOS:** Full native top Finder menu bar integration with native macOS traffic-light window controls.
  - **Linux:** Automatically detects desktop environments with a top Global Menu bar (Zorin, KDE Plasma, MATE, Unity) and exports menus natively; on desktops without a global menu (GNOME, Cinnamon, Xfce, etc.), seamlessly uses the frameless single-plane layout.
- **Built-in Auto-Updater:** Check for and install new GitHub releases directly from **Help → Check for Updates…** or **Options → Updates**.

---

## Hardware Device Synchronization

ClassiTunes includes a dedicated **Device Manager** modeled after classic desktop jukebox synchronizers, complete with a segmented capacity meter (*Audio*, *Other*, *Free*, and *Pending Sync*).

- **Supported Device Types:**
  - **Apple iPods:** Full support for click-wheel and screenless iPods (1G–5.5G Video/Photo, Mini 1G–2G, Nano 1G–4G, Shuffle 1G–2G, Classic 6G/6.5G/7G, and any Rockbox iPod). Writes binary `iTunesDB` (`mhsd` 1/2/3 + individual multi-playlist `mhyp` + `Hash58` signing with automatic `SysInfo` / XML / USB FireWire GUID detection), `iTunesSD`, and streamed RGB565 `ArtworkDB` + `.ithmb` (both 5G `F1024`/`F1031` and Classic 6G/7G Cover Flow `F1061`/`F1055`/`F1060`).
  - **Generic MP3 Players & DAPs:** Sony Walkman, SanDisk Sansa, FiiO, Shanling, Astell&Kern, Cowon, Rockbox, and generic USB mass storage drives.
  - **Android Devices (MTP):** Native Win32 COM (`IFileOperation`) MTP transfers on Windows (with metadata/artwork update detection & `.m3u8` playlists) and GVFS/KIO/jmtpfs mounts on Linux.
  - **Apple iPhone / iPad (via `idevice` App File Sharing):** Pure-Rust `usbmuxd` + `HouseArrest` + `AFC` integration to sync music directly over USB into File-Sharing-enabled iOS music players (**VLC for Mobile**, **foobar2000 mobile**, **Flacbox**, **Evermusic**, **Doppler**, and **Documents by Readdle**).
- **Smart Incremental Differential Sync:**
  - **No Duplicate Songs:** Tracks are matched by path and identity `(artist, title)` to prevent duplicate copies.
  - **Zero-Waste Re-use:** Matching tracks already on the device are skipped with 0 bytes transferred.
  - **In-Place Tag Updates:** Updated ratings, tags, or album artwork are written in-place without re-copying or re-transcoding audio.
  - **Mirror Sync:** Tracks removed from your sync selection are cleanly pruned from the device.
- **On-The-Fly Audio Transcoding:** Automatically transcode lossless FLAC, ALAC, WAV, or high-bitrate files to portable MP3, AAC, or WAV (128–320 kbps), with optional mono downmixing, 44.1 kHz downsampling, and 500×500 artwork scaling.
- **Scoped Device Search:** Search directly inside connected device contents from the **Device Contents** tab.

---

## Supported Audio Formats

| Format | Extensions | Playback | Metadata Tagging | Cover Art Extraction |
| :--- | :--- | :---: | :---: | :---: |
| **MPEG Audio Layer III** | `.mp3` | ✅ | ID3v2.3 / ID3v2.4 | ✅ |
| **Advanced Audio Coding** | `.m4a` (container), `.aac`, `.mp4` | ✅ | MP4 `ilst` / ID3 | ✅ |
| **Free Lossless Audio Codec** | `.flac` | ✅ | Vorbis Comment | ✅ |
| **Waveform Audio** | `.wav` | ✅ | ID3 / RIFF INFO | ✅ |
| **Ogg Vorbis** | `.ogg` | ✅ | Vorbis Comment | ✅ |
| **Apple Lossless** | `.alac`, `.m4a` (container) | ✅ | MP4 `ilst` | ✅ |
| **Audio Interchange Format** | `.aiff`, `.aif` | ✅ | ID3 | ✅ |
| **Windows Media Audio** | `.wma` | ✅ | ASF Tags | ✅ |

---

## Device & OS Compatibility

| Host Operating System | USB Mass Storage (MSC) | Classic iPod `iTunesDB` | Android (MTP) | iPhone / iPad (`idevice` Apps) | Audio CD Rip & Burn | Audio Subsystem |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Windows 10 / 11** | ✅ (`GetLogicalDriveStringsW`, `IOCTL_STORAGE_QUERY`) | ✅ (FAT32 + `Hash58`) | ✅ (Native Win32 COM `IFileOperation`) | ✅ (Requires Apple Devices / iTunes `usbmuxd`) | ✅ (Win32 CDDA + IMAPIv2 + Media Foundation / FFmpeg) | WASAPI / DirectSound |
| **macOS 12+ (Intel & Apple Silicon)** | ✅ (Mounted `/Volumes`) | ✅ (FAT32 & HFS+ + `Hash58`) | ⚠️ (Requires OS MTP mount) | ✅ (Built-in `usbmuxd`) | ✅ (CoreAudio `afconvert` + `drutil`) | CoreAudio |
| **Linux (Ubuntu, Fedora, Arch, Zorin, etc.)** | ✅ (`udisks2`, `/media`, `/run/media`) | ✅ (FAT32 + `Hash58`) | ✅ (GVFS / KIO / `jmtpfs`) | ✅ (`usbmuxd` service) | ✅ (`CDROMREADAUDIO` + `ffmpeg` + `wodim`/`xorriso`) | PipeWire / PulseAudio / ALSA |

> [!NOTE]
> **iPhones & iPads:** Apple locks its built-in Music app (`MediaLibrary.sqlite`) behind the proprietary `AirTrafficControl` (ATC) protocol. ClassiTunes instead uses pure-Rust **`idevice`** (`usbmuxd` + `HouseArrest` + `AFC`) to sync music directly into compatible third-party iOS music apps (**VLC for Mobile**, **foobar2000 mobile**, **Flacbox**, **Evermusic**, **Doppler**, **Documents**). On Windows, Apple's free **Apple Devices** app (Microsoft Store) or iTunes is required for the `usbmuxd` USB driver—ClassiTunes displays a clear warning if it is missing.

> [!NOTE]
> **Linux Wayland & Mini Player:** Under native Wayland sessions, compositors restrict client-initiated window positioning and Always-on-Top pinning. ClassiTunes automatically detects Wayland and disables the Mini Player pin button cleanly; full floating pin behavior is available under X11/XWayland.

---

## Installation & Running

### Windows
1. Download `ClassiTunes_<version>_x64-setup.exe` or `.msi` from [Releases](https://github.com/Z-Software-Labs/ClassiTunes/releases).
2. Run the installer and launch **ClassiTunes**.

> [!NOTE]
> **Windows SmartScreen Notice:** Because ClassiTunes is an open-source project without an enterprise EV certificate, Windows Defender SmartScreen may show an unrecognized app warning. Click **More info** → **Run anyway** to proceed.

### macOS
1. Download `ClassiTunes_<version>_universal.dmg` (or Apple Silicon / Intel build) from [Releases](https://github.com/Z-Software-Labs/ClassiTunes/releases).
2. Open the `.dmg` and drag **ClassiTunes** into `/Applications`.
3. Launch **ClassiTunes** from Spotlight or Launchpad.

> [!NOTE]
> **macOS Gatekeeper First-Time Notice:** If macOS reports that the developer cannot be verified, right-click `ClassiTunes.app` in `/Applications` → **Open** → **Open**, or run:
> ```bash
> xattr -cr /Applications/ClassiTunes.app
> ```

### Linux

#### Debian / Ubuntu (`.deb`)
```bash
sudo dpkg -i ClassiTunes_*_amd64.deb
sudo apt-get install -f
```

#### Fedora / RHEL (`.rpm`)
```bash
sudo dnf install ./ClassiTunes-*.rpm
```

#### AppImage
```bash
chmod +x ClassiTunes-*.AppImage
./ClassiTunes-*.AppImage
```

> [!TIP]
> **Optional Linux GStreamer Plugins:** Native playback uses Rust's `Symphonia` + `CPAL`, while WebKitGTK media fallbacks benefit from GStreamer plugins:
> - **Ubuntu / Debian:** `sudo apt install -y gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav`
> - **Fedora:** `sudo dnf install -y gstreamer1-plugins-good gstreamer1-plugins-bad-free`
> - **Arch Linux:** `sudo pacman -S --needed gst-plugins-good gst-plugins-bad gst-libav`

---

## Development & Building

### Prerequisites
- [Node.js](https://nodejs.org/) (v20 or higher recommended)
- [Rust & Cargo](https://rustup.rs/) (latest stable)
- **Platform Build Tools:**
  - **Windows:** Visual Studio 2022 C++ Build Tools
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`)
  - **Linux (Debian/Ubuntu package names):** `build-essential`, `libwebkit2gtk-4.1-dev`, `libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libasound2-dev`

### 1. Clone & Install
```bash
git clone https://github.com/Z-Software-Labs/ClassiTunes.git
cd ClassiTunes
npm install
```

### 2. Development Commands

| Command | Description |
| :--- | :--- |
| `npm run dev` | Runs the Vite frontend dev server (`http://localhost:3000`) |
| `npm run tauri:dev` | Launches the complete Tauri desktop app with live reload |
| `npm run build` | Compiles the production frontend bundle via Vite |
| `npm run lint` | Runs full TypeScript static type checking (`tsc --noEmit`) |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | Runs the native Rust unit and integration test suite |

### 3. Production Packaging
```bash
# Builds platform installers (NSIS/MSI, DMG, DEB/RPM/AppImage)
npm run tauri:build
```
Compiled installers and release artifacts are generated under `src-tauri/target/release/bundle/`.

---

## Technical Architecture

```
ClassiTunes/
├── src/                          # Frontend Application (React 19 + TypeScript + Vite + Tailwind CSS v4)
│   ├── components/               # UI components (MenuBar, HeaderBar, MiniPlayer, Sidebar, ListView,
│   │                             # AlbumGridView, AudioCdView, BurnCdView, DeviceManagerView, GetInfoModal,
│   │                             # GetSongInfoModal, EqualizerModal, VisualizerModal, OptionsModal,
│   │                             # SmartPlaylistModal, StatusBar)
│   ├── services/                 # Audio engine bridge, mediaStorage, metadataParser, updaterService
│   ├── utils/                    # smartPlaylist, textUtils (diacritic/apostrophe/token search),
│   │                             # m3uExport, csvExport, tauriWindow, platform, artworkGenerator
│   └── types.ts                  # Core TypeScript definitions (Track, Playlist, AppSettings)
└── src-tauri/                    # Native Backend (Rust + Tauri v2)
    ├── src/
    │   ├── lib.rs                # Tauri entry point, native menus, Wayland/Global Menu detection, IPC commands
    │   ├── db.rs                 # Crash-safe binary snapshot (bincode) & append-only mutation journal + thumbnails
    │   ├── audio_engine.rs       # Symphonia + CPAL background decoder thread, 10-band EQ DSP, FFT, crossfade, device auto-switch
    │   ├── mp3_device.rs         # USB mass storage, Windows MTP (Win32 COM IFileOperation), Linux MTP (GVFS/KIO/jmtpfs), diff sync
    │   ├── ios_device.rs         # Pure-Rust `idevice` (usbmuxd + HouseArrest + AFC) iOS music-app File Sharing sync
    │   ├── itunes_db.rs          # Classic iPod iTunesDB (mhsd 1/2/3, multi-playlist, Hash58), iTunesSD & streamed ArtworkDB
    │   ├── cd_ripper.rs          # Cross-platform Audio CD playback/ripping, MusicBrainz + Apple iTunes lookup
    │   ├── cd_burner.rs          # Cross-platform Audio CD (CD-DA) & MP3 CD burning (IMAPIv2, drutil, wodim/xorriso)
    │   ├── transcoder.rs         # Multi-threaded audio transcoding, resampling & mono downmix
    │   └── windows_taskbar.rs    # Windows Taskbar thumbnail media controls
    └── Cargo.toml                # Rust dependencies and release LTO optimizations
```

- **Crash-Resistant Persistence:** Incremental track updates, ratings, and play counts append atomically via `JournalMutation::Upsert` to `library_journal.bin`. Periodic compaction rewrites `library_db.bin` via atomic temporary file swaps, guarding against corruption during power loss.
- **Low-Memory & High-Throughput Engine:** Artwork thumbnails are downscaled to 360×360 JPEGs on disk, Rayon worker pools are capped proportionally to CPU cores, ListView sorting uses a Schwartzian ASCII-fast key pass, and large libraries stay responsive with virtualized scrolling.
- **Safe Device Concurrency:** Device syncs use `SyncActiveGuard` and OS sleep inhibitors (`SetThreadExecutionState` on Windows, `caffeinate`/IOPMAssertion on macOS) to prevent interrupted transfers.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> / <kbd>Cmd</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> | Toggle Floating Mini Player |
| <kbd>Ctrl</kbd> + <kbd>I</kbd> / <kbd>Cmd</kbd> + <kbd>I</kbd> | Open **Get Info** for selected track(s) |
| <kbd>Ctrl</kbd> + <kbd>A</kbd> / <kbd>Cmd</kbd> + <kbd>A</kbd> | Select all tracks in the active view |
| <kbd>Delete</kbd> / <kbd>Backspace</kbd> | Remove / Delete selected track(s) |
| <kbd>Ctrl</kbd> + <kbd>N</kbd> / <kbd>Cmd</kbd> + <kbd>N</kbd> | Create new playlist |
| <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>N</kbd> / <kbd>Cmd</kbd> + <kbd>Shift</kbd> + <kbd>N</kbd> | Create new playlist folder |
| <kbd>←</kbd> / <kbd>→</kbd> (on seek / volume slider) | Seek ±5 seconds / adjust volume ±5% |
| <kbd>Esc</kbd> | Close active modal, dropdown menu, or popover |

---

## Privacy & Security

- **Offline & Local by Default:** Your music library, metadata, play history, ratings, and artwork stay on your local disk. Outbound network requests only happen on explicit user actions: checking GitHub Releases via the built-in updater, or querying **MusicBrainz**, **Cover Art Archive**, and the public **Apple iTunes Search API** when you use **Get CD Info** or **Get Song Info**.
- **Zero Third-Party Telemetry:** No tracking, analytics beacons, or advertising identifiers.
- **Auditable & Open:** Built transparently with open-source dependencies under the MIT License.

---

## License

Distributed under the **MIT License**. See [LICENSE.md](LICENSE.md) for full details.

Copyright © 2026 **Z Software Labs**. All rights reserved.
