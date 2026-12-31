import React, { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue, Suspense, lazy } from 'react';
import { flushSync } from 'react-dom';
import { Track, Album, Playlist, ViewMode, AppSettings, ThemePreference, OptionsTab, DEFAULT_APP_SETTINGS, AlbumSortField } from './types';
import { INITIAL_TRACKS, INITIAL_PLAYLISTS } from './data/demoTracks';
import { audioEngine } from './services/audioEngine';
import { parseAudioFile, extractID3TagsFromTrack, getAudioDuration } from './services/metadataParser';
import { HeaderBar, DeviceSyncProgressInfo } from './components/HeaderBar';
import { MiniPlayer } from './components/MiniPlayer';
import { MenuBar } from './components/MenuBar';
import { Sidebar } from './components/Sidebar';
import { ListView, ColumnId, DEFAULT_VISIBLE } from './components/ListView';
import { AlbumGridView, sortAlbumsList } from './components/AlbumGridView';
import { StatusBar } from './components/StatusBar';
import { evaluateSmartPlaylist } from './utils/smartPlaylist';
import { normalizeSearchText } from './utils/textUtils';
import { exportPlaylistToDesktopCsv } from './utils/csvExport';
import { exportPlaylistToM3u, pickAndReadM3uFile, parseM3uEntries, M3uEntry } from './utils/m3uExport';
import { isInternalDragActive, resetDragCursor, CUSTOM_DROP_PLAYLIST_EVENT, CUSTOM_DROP_DEVICE_EVENT, AUTO_EXPAND_FOLDER_EVENT } from './utils/customDrag';
import { ContextMenu, ContextMenuState } from './components/ContextMenu';
import { setupWindowStatePersistence, setPlaybackSleepInhibit, isTauri, processDroppedPaths, organizeTauriMusicFile, relocateTauriMusicFile, deleteTauriFile, deleteTauriFilesBatch, writeTauriMusicMetadata, scanTauriDirectory, readTauriMusicMetadataBatch, batchStatFiles, logToFile, resolveNativeCoverUrl, resolveNativeCoverUrlSync, dbUpdateTrackRating, dbDeleteTracks, dbUpdateTracksDurationBatch, dbCompactJournal, updateTaskbarThumbnailToolbar, Mp3Device, AudioCdDrive, CdBurnerDrive, CdBurnProgressEvent, CdRipProgressEvent, listConnectedDevices, listAudioCds, listCdBurners, cancelCdBurn, cancelCdRip, ejectAudioCd, prepareCdTrackForPlayback, listDeviceContents, ejectDevice, syncTracksToDevice, cancelDeviceSync, convertWmaToM4a, installFfmpeg, SyncProgressEvent, enterMiniPlayerWindow, exitMiniPlayerWindow, setMiniPlayerAlwaysOnTop, pickTauriFiles, pickTauriDirectory, openFileLocation, openLogDirectory, tauriMinimize, tauriMaximize, tauriClose } from './utils/tauriWindow';
import { platformInfo } from './utils/platform';
import { hydrateTrackMedia, saveTracksMetadata, upsertTracksMetadata, getTracksMetadata, deleteMediaFile, clearAllMediaStorage, getCachedArtwork, setCachedArtwork, clearCachedArtwork, getAlbumArtworkCacheKey, dataURLtoBlob, saveMediaFile, savePlaybackMetadata, getAllPlaybackMetadata, deletePlaybackMetadata, trimArtworkBlobs, internTrackStrings, extractPlaybackMetadataFromTracks } from './services/mediaStorage';
import { Upload, Music, Disc, X } from 'lucide-react';

// Lazy-loaded dialogs and views to reduce initial bundle size, memory footprint, and startup latency
const EqualizerModal = lazy(() => import('./components/EqualizerModal').then(m => ({ default: m.EqualizerModal })));
const VisualizerModal = lazy(() => import('./components/VisualizerModal').then(m => ({ default: m.VisualizerModal })));
const GetInfoModal = lazy(() => import('./components/GetInfoModal').then(m => ({ default: m.GetInfoModal })));
const GetSongInfoModal = lazy(() => import('./components/GetSongInfoModal').then(m => ({ default: m.GetSongInfoModal })));
const SmartPlaylistModal = lazy(() => import('./components/SmartPlaylistModal').then(m => ({ default: m.SmartPlaylistModal })));
const AboutModal = lazy(() => import('./components/AboutModal').then(m => ({ default: m.AboutModal })));
const OptionsModal = lazy(() => import('./components/OptionsModal').then(m => ({ default: m.OptionsModal })));
const DeviceManagerView = lazy(() => import('./components/DeviceManagerView').then(m => ({ default: m.DeviceManagerView })));
const AudioCdView = lazy(() => import('./components/AudioCdView').then(m => ({ default: m.AudioCdView })));
const BurnCdView = lazy(() => import('./components/BurnCdView').then(m => ({ default: m.BurnCdView })));

/** Plays a classic iTunes-inspired ascending chime when CD ripping, CD burning, or device syncing completes. */
let lastChimePlayedAt = 0;
let sharedChimeCtx: AudioContext | null = null;

function ensureChimeAudioContext(): AudioContext | null {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedChimeCtx || sharedChimeCtx.state === 'closed') {
      sharedChimeCtx = new AudioCtx();
    }
    if (sharedChimeCtx.state === 'suspended') {
      void sharedChimeCtx.resume().catch(() => {});
    }
    return sharedChimeCtx;
  } catch {
    return null;
  }
}

// Unlock the shared Web AudioContext on the first user gesture so background completion chimes
// (after long CD rips, burns, or device syncs) are never blocked by WebView2/Chromium autoplay policy.
if (typeof window !== 'undefined') {
  const unlockOnce = () => {
    ensureChimeAudioContext();
    window.removeEventListener('pointerdown', unlockOnce, true);
    window.removeEventListener('keydown', unlockOnce, true);
  };
  window.addEventListener('pointerdown', unlockOnce, true);
  window.addEventListener('keydown', unlockOnce, true);
}

function playCompletionChime(): void {
  const nowMs = Date.now();
  if (nowMs - lastChimePlayedAt < 1500) return; // debounce
  lastChimePlayedAt = nowMs;
  void (async () => {
    try {
      const ctx = ensureChimeAudioContext();
      if (!ctx) return;
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime + 0.03;
      const notes = [
        { freq: 523.25, start: 0.0, dur: 0.34, gain: 0.24 },
        { freq: 659.25, start: 0.11, dur: 0.36, gain: 0.24 },
        { freq: 783.99, start: 0.22, dur: 0.40, gain: 0.26 },
        { freq: 1046.5, start: 0.33, dur: 0.70, gain: 0.22 },
      ];
      for (const n of notes) {
        const osc = ctx.createOscillator();
        const overtone = ctx.createOscillator();
        const env = ctx.createGain();
        const overtoneGain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(n.freq, now + n.start);
        overtone.type = 'triangle';
        overtone.frequency.setValueAtTime(n.freq * 2, now + n.start);
        overtoneGain.gain.setValueAtTime(0.20, now + n.start);
        env.gain.setValueAtTime(0.0001, now + n.start);
        env.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.015);
        env.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
        osc.connect(env);
        overtone.connect(overtoneGain);
        overtoneGain.connect(env);
        env.connect(ctx.destination);
        osc.start(now + n.start);
        overtone.start(now + n.start);
        osc.stop(now + n.start + n.dur + 0.02);
        overtone.stop(now + n.start + n.dur + 0.02);
      }
    } catch {}
  })();
}

export default function App() {
  const isMac = platformInfo.isMacOS;
  // State Initialization with LocalStorage Persistence
  const [tracks, setTracks] = useState<Track[]>(() => {
    try {
      const saved = localStorage.getItem('classitunes_tracks') || localStorage.getItem('itunes_tracks');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const userTracks = parsed.filter((t: Track) => 
            !t.id.startsWith('demo_') && 
            !t.id.startsWith('sample_')
          );
          return [...INITIAL_TRACKS, ...userTracks];
        }
      }
    } catch (e) {
      console.warn('LocalStorage tracks restore error', e);
    }
    return INITIAL_TRACKS;
  });

  // Playback-volatile metadata (playCount, lastPlayed, coverUrl, audioUrl).
  // Stored separately so mutations during playback do NOT invalidate filteredTracks / albums.
  const [playbackMeta, setPlaybackMeta] = useState<Map<string, Partial<Track>>>(() => new Map());
  const playbackMetaRef = useRef(playbackMeta);
  playbackMetaRef.current = playbackMeta;
  // Tracks which IDs in playbackMeta actually changed since last flush so playing 1 song
  // only writes 1 row to SQLite instead of re-writing every previously-played track.
  const dirtyPlaybackMetaIdsRef = useRef<Set<string>>(new Set());

  // Stable reference to the full library track list
  const mergedTracks = tracks;

  // Lazy per-Track WeakMap search cache: entries are normalized on-demand only when the user
  // types in Search, avoiding eager startup CPU and heap allocation for large libraries.
  const searchIndexCacheRef = useRef<WeakMap<Track, string>>(new WeakMap());

  const getDisplayTrack = useCallback((track: Track): Track => {
    const meta = playbackMeta.get(track.id);
    return meta ? { ...track, ...meta } : track;
  }, [playbackMeta]);

  const [playlists, setPlaylists] = useState<Playlist[]>(() => {
    try {
      const saved = localStorage.getItem('classitunes_playlists') || localStorage.getItem('itunes_playlists');
      if (saved) {
        let parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Check if the user had the previous pre-made playlist 'Late Night Chill'
          const hasLateNightChill = parsed.some((p: Playlist) => 
            p.name === 'Late Night Chill' || 
            p.id === 'smart_late_night_chill'
          );

          // Remove old pre-made playlists (such as Late Night Chill, old 90s Favorites, sample Top Rated Songs smart playlist)
          parsed = parsed.filter((p: Playlist) => 
            p.name !== 'Late Night Chill' && 
            p.id !== 'smart_late_night_chill' &&
            p.id !== 'smart_top_hits' &&
            p.name !== '⭐ 4+ Star Hits' &&
            p.id !== 'smart_90s_favorites' &&
            p.name !== '90s Favorites' &&
            p.id !== 'smart_top_rated_songs' &&
            (p.name !== 'Top Rated Songs' || !p.isSmart)
          );

          // Ensure standard stock playlists exist
          const hasRecentlyAdded = parsed.some((p: Playlist) => p.name === 'Recently Added' || p.id === 'lib_recently_added');
          if (!hasRecentlyAdded) {
            parsed.push({
              id: 'lib_recently_added',
              name: 'Recently Added',
              systemType: 'recently_added',
              trackIds: [],
              icon: 'Clock',
            });
          }

          const hasTopRated = parsed.some((p: Playlist) => (p.name === 'Top Rated' && p.systemType === 'top_rated') || p.id === 'lib_top_rated');
          if (!hasTopRated) {
            parsed.push({
              id: 'lib_top_rated',
              name: 'Top Rated',
              systemType: 'top_rated',
              trackIds: [],
              icon: 'Star',
            });
          }

          const hasRecentlyPlayed = parsed.some((p: Playlist) => p.name === 'Recently Played' || p.id === 'smart_recently_played');
          if (!hasRecentlyPlayed) {
            parsed.push({
              id: 'smart_recently_played',
              name: 'Recently Played',
              isSmart: true,
              matchType: 'all',
              rules: [
                { id: 'rp_rule_1', field: 'lastPlayed', operator: 'greater_than', value: '14' }
              ],
              sortBy: 'lastPlayed',
              sortOrder: 'desc',
              trackIds: [],
            });
          }

          const hasTop25 = parsed.some((p: Playlist) => p.name === 'Top 25 Most Played' || p.id === 'smart_top_25_most_played');
          if (!hasTop25) {
            parsed.push({
              id: 'smart_top_25_most_played',
              name: 'Top 25 Most Played',
              isSmart: true,
              matchType: 'all',
              rules: [
                { id: 'top25_rule_1', field: 'playCount', operator: 'greater_than', value: '0' }
              ],
              limit: 25,
              sortBy: 'playCount',
              sortOrder: 'desc',
              trackIds: [],
            });
          }

          const has80s = parsed.some((p: Playlist) => p.name === "80's Music" || p.id === 'smart_80s_music');
          if (!has80s) {
            parsed.push({
              id: 'smart_80s_music',
              name: "80's Music",
              isSmart: true,
              matchType: 'all',
              rules: [
                { id: '80s_rule_1', field: 'year', operator: 'greater_than', value: '1979' },
                { id: '80s_rule_2', field: 'year', operator: 'less_than', value: '1990' }
              ],
              trackIds: [],
            });
          }

          const has90s = parsed.some((p: Playlist) => p.name === "90's Music" || p.id === 'smart_90s_music');
          if (!has90s) {
            parsed.push({
              id: 'smart_90s_music',
              name: "90's Music",
              isSmart: true,
              matchType: 'all',
              rules: [
                { id: '90s_rule_1', field: 'year', operator: 'greater_than', value: '1989' },
                { id: '90s_rule_2', field: 'year', operator: 'less_than', value: '2000' }
              ],
              trackIds: [],
            });
          }

          return parsed;
        }
      }
    } catch (e) {
      console.warn('LocalStorage playlists restore error', e);
    }
    return [
      ...INITIAL_PLAYLISTS,
    ];
  });

  // Application Options / Theme State
  const [appSettings, setAppSettings] = useState<AppSettings>(() => {
    try {
      const saved = localStorage.getItem('classitunes_settings');
      if (saved) {
        const savedSettings = JSON.parse(saved);
        if (savedSettings && typeof savedSettings === 'object') {
          delete savedSettings.performanceDiagnostics;
        }
        return { ...DEFAULT_APP_SETTINGS, ...savedSettings };
      }
      const legacyTheme = localStorage.getItem('itunes_theme'); // legacy key, kept for migration
      if (legacyTheme === 'light' || legacyTheme === 'dark') {
        return { ...DEFAULT_APP_SETTINGS, defaultTheme: legacyTheme };
      }
    } catch (e) {
      console.warn('LocalStorage settings restore error', e);
    }
    return DEFAULT_APP_SETTINGS;
  });
  const appSettingsRef = useRef(appSettings);
  appSettingsRef.current = appSettings;


  // Setup Window Bounds Persistence (Tauri / Web)
  useEffect(() => {
    setupWindowStatePersistence();
    try {
      localStorage.removeItem('classitunes_unchecked_tracks');
    } catch (e) {}
  }, []);

  // Shared visible columns state (persisted across restarts and view changes)
  const [visibleColumns, setVisibleColumns] = useState<ColumnId[]>(() => {
    try {
      const saved = localStorage.getItem('classitunes_visible_columns') || localStorage.getItem('itunes_visible_columns');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // One-time upgrade migration: ensure checkbox is enabled and leftmost on initial migration
          const hasV2Migrated = localStorage.getItem('classitunes_v2_col_migrated');
          if (!hasV2Migrated) {
            let cols: ColumnId[] = [...parsed];
            if (!cols.includes('checkbox')) {
              cols = ['checkbox', ...cols];
            } else if (cols[0] !== 'checkbox') {
              cols = ['checkbox', ...cols.filter(id => id !== 'checkbox')];
            }
            try {
              localStorage.setItem('classitunes_visible_columns', JSON.stringify(cols));
              localStorage.setItem('classitunes_v2_col_migrated', 'true');
            } catch (e) {}
            return cols;
          }
          return parsed;
        }
      }
    } catch (e) {}
    try {
      localStorage.setItem('classitunes_v2_col_migrated', 'true');
      localStorage.setItem('classitunes_visible_columns', JSON.stringify(DEFAULT_VISIBLE));
    } catch (e) {}
    return DEFAULT_VISIBLE;
  });

  const handleVisibleColumnsChange = useCallback((cols: ColumnId[]) => {
    setVisibleColumns(cols);
    try {
      localStorage.setItem('classitunes_visible_columns', JSON.stringify(cols));
      window.dispatchEvent(new CustomEvent('classitunes:checked-changed'));
    } catch (e) {}
  }, []);

  // Shared checked track IDs state (Track Checkbox column, classic style)
  const [checkedTrackIds, setCheckedTrackIds] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem('classitunes_checked_tracks');
      if (saved !== null) {
        return new Set(JSON.parse(saved));
      }
    } catch (e) {}
    // If not set yet, initial state is empty Set (0 checked until user checks songs or disables column)
    return new Set<string>();
  });

  const handleToggleCheckTrack = useCallback((trackId: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setCheckedTrackIds(prev => {
      const next = new Set(prev);
      if (next.has(trackId)) {
        next.delete(trackId);
      } else {
        next.add(trackId);
      }
      try {
        localStorage.setItem('classitunes_checked_tracks', JSON.stringify(Array.from(next)));
        window.dispatchEvent(new CustomEvent('classitunes:checked-changed'));
      } catch (err) {}
      return next;
    });
  }, []);

  const handleToggleCheckAll = useCallback(() => {
    const allTrackIds = tracks.map(t => t.id);
    const areAllCurrentlyChecked = allTrackIds.length > 0 && allTrackIds.every(id => checkedTrackIds.has(id));

    setCheckedTrackIds(() => {
      const next = areAllCurrentlyChecked ? new Set<string>() : new Set(allTrackIds);
      try {
        localStorage.setItem('classitunes_checked_tracks', JSON.stringify(Array.from(next)));
        window.dispatchEvent(new CustomEvent('classitunes:checked-changed'));
      } catch (err) {}
      return next;
    });
  }, [tracks, checkedTrackIds]);

  // Connected MP3 / iPod Storage Devices & Audio CDs
  const [connectedDevices, setConnectedDevices] = useState<Mp3Device[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<Mp3Device | null>(null);
  const [selectedDeviceTracks, setSelectedDeviceTracks] = useState<Track[]>([]);
  const [audioCds, setAudioCds] = useState<AudioCdDrive[]>([]);
  const [selectedAudioCd, setSelectedAudioCd] = useState<AudioCdDrive | null>(null);
  const [loadingCdTrackNumber, setLoadingCdTrackNumber] = useState<number | null>(null);
  const [cdLookupTrigger, setCdLookupTrigger] = useState<number>(0);
  const [cdInfoTrigger, setCdInfoTrigger] = useState<number>(0);
  const [cdPlayFirstTrigger, setCdPlayFirstTrigger] = useState<number>(0);
  const cdSelectedTrackNumsRef = useRef<number[]>([]);
  const listSortedTracksRef = useRef<Track[]>([]);
  const handleCdSelectedTracksChange = useCallback((nums: number[]) => {
    cdSelectedTrackNumsRef.current = nums;
  }, []);
  const handleListSortedTracksChange = useCallback((sorted: Track[]) => {
    listSortedTracksRef.current = sorted;
  }, []);
  useEffect(() => {
    cdSelectedTrackNumsRef.current = [];
  }, [selectedAudioCd?.discId]);
  const cdPlayRequestIdRef = useRef<number>(0);
  const cdPlaySessionRef = useRef<{
    drive: AudioCdDrive;
    allTracksMeta: Array<{
      trackNumber: number;
      title: string;
      artist: string;
      album?: string;
      albumArtist?: string;
      genre?: string;
      year?: number;
      coverUrl?: string;
      startSector: number;
      endSector: number;
      durationSecs: number;
      aiffPath?: string | null;
    }>;
  } | null>(null);
  const handlePlayCdTrackRef = useRef<((...args: any[]) => Promise<void>) | null>(null);
  const [customizeColumnsTrigger, setCustomizeColumnsTrigger] = useState<number>(0);
  const [cdRipSession, setCdRipSession] = useState<{
    isRipping: boolean;
    discId: string | null;
    progress: CdRipProgressEvent | null;
    completedTracks: number[];
    rippingTrackNumbers: number[];
  }>({
    isRipping: false,
    discId: null,
    progress: null,
    completedTracks: [],
    rippingTrackNumbers: [],
  });
  const [hasCdBurner, setHasCdBurner] = useState<boolean>(false);
  const [blankBurners, setBlankBurners] = useState<CdBurnerDrive[]>([]);
  // In-memory session burn queue: survives switching views during the same session, resets on app restart
  const [sessionBurnQueue, setSessionBurnQueue] = useState<{
    playlistName: string;
    tracks: Track[];
    burnerId?: string;
    burnedFilePaths: string[];
  }>({ playlistName: 'ClassiTunes CD', tracks: [], burnedFilePaths: [] });
  const [isBurnViewOpen, setIsBurnViewOpen] = useState<boolean>(false);
  const burnModalData = isBurnViewOpen ? sessionBurnQueue : null;
  const [deviceCheckedTrackIds, setDeviceCheckedTrackIds] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem('device_checked_tracks');
      if (saved) return new Set(JSON.parse(saved));
    } catch {}
    return new Set<string>();
  });

  useEffect(() => {
    const handleDeviceCheckedChanged = () => {
      try {
        const saved = localStorage.getItem('device_checked_tracks');
        if (saved) setDeviceCheckedTrackIds(new Set(JSON.parse(saved)));
        else setDeviceCheckedTrackIds(new Set());
      } catch {}
    };
    window.addEventListener('device:checked-changed', handleDeviceCheckedChanged);
    return () => window.removeEventListener('device:checked-changed', handleDeviceCheckedChanged);
  }, []);
  const selectedDeviceRef = useRef<Mp3Device | null>(null);
  selectedDeviceRef.current = selectedDevice;
  const playlistsRef = useRef<Playlist[]>(playlists);
  playlistsRef.current = playlists;
  const selectedPlaylistIdRef = useRef<string>('lib_all');
  const activeSyncDeviceRef = useRef<Mp3Device | null>(null);
  const [deviceSyncProgress, setDeviceSyncProgress] = useState<DeviceSyncProgressInfo | null>(null);
  const importedRippedPathsRef = useRef<Set<string>>(new Set());
  const handleImportFilesRef = useRef<
    (inputFiles: FileList | File[] | string[] | null | undefined, targetPlaylistId?: string, skipDuplicateCheck?: boolean, silent?: boolean) => Promise<void>
  >(async () => {});

  // Sync Progress Event Listener for LCD Main Player Display
  useEffect(() => {
    const handleCustomSync = (e: Event) => {
      const customEvent = e as CustomEvent<DeviceSyncProgressInfo | null>;
      setDeviceSyncProgress(customEvent.detail);
    };
    window.addEventListener('classitunes:device-sync-progress', handleCustomSync);

    let unlisten: (() => void) | null = null;
    let unlistenBurn: (() => void) | null = null;
    let unlistenRip: (() => void) | null = null;
    let rafId: number | null = null;
    let latestEvent: SyncProgressEvent | null = null;

    if (isTauri()) {
      import('@tauri-apps/api/event').then(({ listen }) => {
        listen<SyncProgressEvent>('device-sync-progress', (event) => {
          latestEvent = event.payload;
          const flush = () => {
            rafId = null;
            const p = latestEvent;
            if (!p) return;
            setDeviceSyncProgress({
              active: true,
              current: p.currentIndex,
              total: p.totalTracks,
              title: p.currentTitle,
              deviceName: activeSyncDeviceRef.current?.name || selectedDeviceRef.current?.name || 'Device',
              isComplete: p.isComplete,
            });

            if (p.isComplete) {
              if (p.totalTracks > 0 && p.currentTitle !== 'Sync stopped' && p.currentTitle !== 'Stopping sync...') {
                playCompletionChime();
              }
              setTimeout(() => {
                setDeviceSyncProgress(null);
              }, 2500);
            }
          };

          if (event.payload.isComplete) {
            if (rafId !== null) {
              cancelAnimationFrame(rafId);
              rafId = null;
            }
            flush();
          } else if (rafId === null) {
            rafId = requestAnimationFrame(flush);
          }
        }).then(un => { unlisten = un; });

        // Mirror CD Burning progress into the top LCD bar so users can browse while burning
        listen<CdBurnProgressEvent>('cd-burn-progress', (event) => {
          const p = event.payload;
          setDeviceSyncProgress({
            active: true,
            current: p.currentIndex,
            total: Math.max(1, p.totalTracks),
            title: p.message || p.currentTitle || 'Burning CD…',
            deviceName: 'CD Burner',
            isComplete: p.isComplete,
          });
          if (p.isComplete) {
            if (p.phase !== 'error') {
              playCompletionChime();
            }
            setTimeout(() => {
              setDeviceSyncProgress(null);
            }, 3000);
          }
        }).then(un => { unlistenBurn = un; });

        // Immediately import each finished CD track into the Library as soon as it finishes ripping
        // and keep rip progress alive across view switches + mirrored in the top LCD bar.
        listen<CdRipProgressEvent>('cd-rip-progress', (event) => {
          const p = event.payload;
          setCdRipSession((prev) => {
            const nextCompleted =
              (p.phase === 'complete' || p.isComplete) && p.trackNumber > 0
                ? Array.from(new Set([...prev.completedTracks, p.trackNumber]))
                : prev.completedTracks;
            return {
              ...prev,
              isRipping: !p.isComplete,
              progress: p,
              completedTracks: nextCompleted,
            };
          });

          setDeviceSyncProgress({
            active: true,
            current: p.currentIndex,
            total: Math.max(1, p.totalTracks),
            percent: p.isComplete ? 100 : p.trackPercent,
            title: p.isComplete
              ? `CD rip complete (${p.totalTracks} tracks)`
              : `${p.trackTitle} (${p.phase})`,
            deviceName: 'Audio CD',
            isComplete: p.isComplete,
          });
          if (p.isComplete) {
            if (p.totalTracks > 0 && p.trackTitle !== 'Rip cancelled') {
              playCompletionChime();
            }
            setTimeout(() => {
              setDeviceSyncProgress(null);
            }, 3000);
          }

          if (p.rippedFilePath && p.rippedFilePath.trim().length > 0) {
            const norm = p.rippedFilePath.trim().toLowerCase();
            if (!importedRippedPathsRef.current.has(norm)) {
              importedRippedPathsRef.current.add(norm);
              void handleImportFilesRef.current([p.rippedFilePath], undefined, true, true);
            }
          }
        }).then(un => { unlistenRip = un; });
      }).catch(() => {});
    }

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('classitunes:device-sync-progress', handleCustomSync);
      if (unlisten) unlisten();
      if (unlistenBurn) unlistenBurn();
      if (unlistenRip) unlistenRip();
    };
  }, [selectedDevice?.name]);

  const isRefreshingDevicesRef = useRef(false);

  const refreshDevices = useCallback(async () => {
    if (!isTauri() || isRefreshingDevicesRef.current) return;
    isRefreshingDevicesRef.current = true;
    try {
      // Probe sequentially so optical drives are never slammed by 3 concurrent Win32/CDFS/IMAPI2 calls
      // when a scratched or spinning-up CD is inserted (prevents drive lockups and WebView2 stalls).
      const cds = await listAudioCds();
      const rawDevs = await listConnectedDevices();
      const burners = await listCdBurners();
      setHasCdBurner(burners.length > 0);
      // Exclude any optical drive already represented as an Audio CD (e.g. macOS /Volumes/Audio CD or USB CD-ROMs)
      const normPath = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
      const cdPathSet = new Set(cds.map(c => normPath(c.drivePath)));
      const devs = rawDevs.filter(d => !cdPathSet.has(normPath(d.mountPoint)));
      // Option B: only show optical burners in DEVICES when a blank/writable disc is physically inserted
      const blanks = burners.filter(
        b => b.mediaPresent && b.mediaWritable && !cdPathSet.has(normPath(b.devicePath))
      );
      setBlankBurners(prev => {
        if (prev.length > 0 && blanks.length === 0) {
          // Physical blank disc was ejected — clear session burned status
          setSessionBurnQueue(q => (q.burnedFilePaths.length > 0 ? { ...q, burnedFilePaths: [] } : q));
        }
        if (
          prev.length === blanks.length &&
          prev.every((b, i) => b.id === blanks[i].id && b.mediaType === blanks[i].mediaType && b.freeMb === blanks[i].freeMb)
        ) {
          return prev;
        }
        return blanks;
      });
      setConnectedDevices(prev => {
        if (
          prev.length === devs.length &&
          prev.every((d, i) =>
            d.id === devs[i].id &&
            d.availableBytes === devs[i].availableBytes &&
            d.totalBytes === devs[i].totalBytes &&
            d.name === devs[i].name
          )
        ) {
          return prev;
        }
        return devs;
      });
      setSelectedDevice(prev => {
        if (!prev) return null;
        const matching = devs.find(d => d.id === prev.id);
        if (!matching) return null;
        if (
          matching.id === prev.id &&
          matching.availableBytes === prev.availableBytes &&
          matching.totalBytes === prev.totalBytes &&
          matching.name === prev.name
        ) {
          return prev;
        }
        return matching;
      });
      setAudioCds(prev => {
        if (
          prev.length === cds.length &&
          prev.every((c, i) =>
            c.id === cds[i].id &&
            c.discId === cds[i].discId &&
            c.tracks.length === cds[i].tracks.length
          )
        ) {
          return prev;
        }
        return cds;
      });
      setSelectedAudioCd(prev => {
        if (!prev) return null;
        const matching = cds.find(c => c.id === prev.id);
        if (!matching) return null;
        if (matching.discId === prev.discId && matching.tracks.length === prev.tracks.length) {
          return prev;
        }
        return matching;
      });
    } catch (err) {
      console.warn('Failed to refresh connected devices:', err);
    } finally {
      isRefreshingDevicesRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    refreshDevices();

    // Check on window focus so plugging in a device and switching back to ClassiTunes immediately detects it
    const handleFocus = () => {
      void refreshDevices();
    };
    window.addEventListener('focus', handleFocus);

    // Background device polling every 12 seconds when visible (window focus still refreshes immediately).
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshDevices();
    }, 12000);
    return () => {
      window.removeEventListener('focus', handleFocus);
      clearInterval(interval);
    };
  }, [refreshDevices]);

  const handleEjectDevice = async (mountPoint: string) => {
    setSelectedDevice(prev => (prev && prev.mountPoint === mountPoint ? null : prev));
    setConnectedDevices(prev => prev.filter(d => d.mountPoint !== mountPoint));
    await ejectDevice(mountPoint);
    setTimeout(() => {
      void refreshDevices();
    }, 1200);
  };

  const handleEjectAudioCd = async (drivePath: string) => {
    const ejectedCd = audioCds.find(c => c.drivePath === drivePath) || (selectedAudioCd?.drivePath === drivePath ? selectedAudioCd : null);
    setSelectedAudioCd(prev => (prev && prev.drivePath === drivePath ? null : prev));
    setAudioCds(prev => prev.filter(c => c.drivePath !== drivePath));
    if (ejectedCd) {
      if (currentTrack?.id.startsWith(`cd-${ejectedCd.discId}-`)) {
        setCurrentTrack(null);
        setIsPlaying(false);
        audioEngine.stop();
        if (isTauri()) {
          try {
            const { invoke } = await import('@tauri-apps/api/core');
            await invoke('native_audio_stop');
          } catch {}
        }
      }
      setCdRipSession(prev =>
        prev.discId === ejectedCd.discId
          ? { isRipping: false, discId: null, progress: null, completedTracks: [], rippingTrackNumbers: [] }
          : prev
      );
    }
    try {
      await ejectAudioCd(drivePath);
    } catch (e) {
      console.warn('Eject Audio CD warning:', e);
    }
    setTimeout(() => {
      void refreshDevices();
    }, 1500);
  };

  const handleOpenBurnPlaylist = useCallback((pl: Playlist) => {
    let plTracks: Track[];
    if (pl.isSmart) {
      plTracks = evaluateSmartPlaylist(pl, tracks);
    } else if (pl.isFolder) {
      const collectIds = (folderId: string): string[] => {
        const children = playlists.filter(p => p.parentId === folderId);
        const ids: string[] = [];
        for (const child of children) {
          if (child.isFolder) ids.push(...collectIds(child.id));
          else if (child.isSmart) ids.push(...evaluateSmartPlaylist(child, tracks).map(t => t.id));
          else ids.push(...child.trackIds);
        }
        return ids;
      };
      const idSet = new Set(collectIds(pl.id));
      plTracks = tracks.filter(t => idSet.has(t.id));
    } else {
      const trackMap = new Map(tracks.map(t => [t.id, t]));
      plTracks = pl.trackIds.map(id => trackMap.get(id)).filter((t): t is Track => Boolean(t));
    }
    setSessionBurnQueue(prev => ({
      playlistName: pl.name,
      tracks: plTracks,
      burnerId: prev.burnerId,
      burnedFilePaths: prev.burnedFilePaths,
    }));
    setIsBurnViewOpen(true);
  }, [playlists, tracks]);

  const handlePlayCdTrack = async (
    drive: AudioCdDrive,
    trackNumber: number,
    meta: {
      title: string;
      artist: string;
      album: string;
      genre: string;
      year?: number;
      coverUrl?: string;
    },
    allTracksMeta: Array<{
      trackNumber: number;
      title: string;
      artist: string;
      album?: string;
      albumArtist?: string;
      genre?: string;
      year?: number;
      coverUrl?: string;
      startSector: number;
      endSector: number;
      durationSecs: number;
      aiffPath?: string | null;
    }>
  ) => {
    const target = allTracksMeta.find(t => t.trackNumber === trackNumber);
    if (!target) return;
    const reqId = ++cdPlayRequestIdRef.current;
    cdPlaySessionRef.current = { drive, allTracksMeta };
    setLoadingCdTrackNumber(trackNumber);
    // Show LCD buffering indicator when no rip/sync is currently occupying the LCD
    let setLcdBuffering = false;
    setDeviceSyncProgress((prev) => {
      if (prev && prev.active && !prev.isComplete && !prev.title.startsWith('Reading CD Track')) return prev;
      setLcdBuffering = true;
      return {
        active: true,
        deviceName: 'Audio CD',
        current: 0,
        total: 1,
        title: `Reading CD Track ${target.trackNumber}: ${meta.title}`,
        isComplete: false,
      };
    });
    try {
      const resolvedCdCover = meta.coverUrl
        ? (resolveNativeCoverUrlSync(meta.coverUrl) || meta.coverUrl)
        : undefined;
      const cdTrackId = `cd-${drive.discId}-${target.trackNumber}`;
      if (resolvedCdCover) {
        setCachedArtwork(cdTrackId, resolvedCdCover);
      }
      const nowIso = new Date().toISOString();
      const cdQueue: Track[] = allTracksMeta.map((t) => {
        const isTarget = t.trackNumber === target.trackNumber;
        const tId = `cd-${drive.discId}-${t.trackNumber}`;
        const rawCover = isTarget ? meta.coverUrl : (t.coverUrl ?? meta.coverUrl);
        const tCover = rawCover ? (resolveNativeCoverUrlSync(rawCover) || rawCover) : undefined;
        if (tCover) setCachedArtwork(tId, tCover);
        return {
          id: tId,
          title: isTarget ? meta.title : t.title,
          artist: isTarget ? meta.artist : t.artist,
          album: isTarget ? meta.album : (t.album || meta.album),
          albumArtist: t.albumArtist,
          genre: isTarget ? (meta.genre || 'Audio CD') : (t.genre || meta.genre || 'Audio CD'),
          duration: t.durationSecs,
          year: isTarget ? meta.year : (t.year ?? meta.year),
          trackNumber: t.trackNumber,
          trackTotal: allTracksMeta.length,
          rating: 0,
          playCount: 0,
          coverUrl: tCover,
          audioUrl: '',
          format: 'CD-DA',
          sampleRate: 44100,
          bitrate: 1411,
          dateAdded: nowIso,
          filePath: undefined,
        };
      });
      const cdTrack = cdQueue.find((t) => t.id === cdTrackId) || cdQueue[0];

      // Stream CDDA sectors directly in real time (< 0.5s startup, no temp WAV rip)
      await audioEngine.playCdTrack(
        drive.drivePath,
        target.startSector,
        target.endSector,
        target.aiffPath ?? null
      );
      if (cdPlayRequestIdRef.current !== reqId) return;

      if (setLcdBuffering) {
        setDeviceSyncProgress((prev) =>
          prev && prev.title.startsWith('Reading CD Track') ? null : prev
        );
      }
      setActiveQueue(cdQueue);
      setAlbumPlayQueue(cdQueue);
      setCurrentTrack(cdTrack);
      setIsPlaying(true);
    } catch (err) {
      const msg = String(err);
      // Ignore expected cancellation when the user quickly switches to another track
      if (msg.includes('superseded')) return;
      console.error('Failed to play Audio CD track:', err);
      if (cdPlayRequestIdRef.current === reqId) {
        setDeviceSyncProgress({
          active: true,
          deviceName: 'Audio CD',
          current: 0,
          total: 1,
          title: `CD Read Error: ${msg}`,
          isComplete: true,
        });
        window.setTimeout(() => {
          setDeviceSyncProgress((prev) =>
            prev && prev.title.startsWith('CD Read Error') ? null : prev
          );
        }, 5000);
      }
    } finally {
      if (cdPlayRequestIdRef.current === reqId) {
        setLoadingCdTrackNumber(null);
      }
    }
  };
  handlePlayCdTrackRef.current = handlePlayCdTrack;

  const handleStopDeviceSync = async () => {
    if (deviceSyncProgress?.deviceName === 'Audio CD') {
      setDeviceSyncProgress(prev => prev ? { ...prev, isComplete: false, title: 'Stopping CD rip...' } : null);
      await cancelCdRip();
      setDeviceSyncProgress(prev => prev ? { ...prev, isComplete: true, title: 'CD rip stopped' } : null);
      return;
    }
    if (deviceSyncProgress?.deviceName === 'CD Burner') {
      setDeviceSyncProgress(prev => prev ? { ...prev, isComplete: false, title: 'Stopping burn...' } : null);
      await cancelCdBurn();
      setDeviceSyncProgress(prev => prev ? { ...prev, isComplete: true, title: 'Burn stopped' } : null);
      return;
    }
    setDeviceSyncProgress(prev => prev ? { ...prev, isComplete: false, title: 'Stopping sync...' } : null);
    await cancelDeviceSync();
    setDeviceSyncProgress(prev => prev ? { ...prev, isComplete: true, title: 'Sync stopped' } : null);
  };

  const cancelImportRef = useRef(false);
  const handleCancelImport = () => {
    cancelImportRef.current = true;
    setImportProgress(prev => prev ? { ...prev, statusText: 'Cancelling...' } : null);
  };

  // Helper to enrich newly added or relocated tracks with real ID3/MP4 tags & album cover from disk,
  // optionally organizing newly imported files into defaultMusicPath, and persisting to LibraryDb.
  const enrichTracksFromDisk = useCallback(async (
    targetTracks: Track[],
    options?: { organizeNewFiles?: boolean }
  ) => {
    if (!isTauri() || targetTracks.length === 0) return;
    const withPaths = targetTracks.filter(t => Boolean(t.filePath));
    if (withPaths.length === 0) return;

    try {
      const { convertFileSrc } = await import('@tauri-apps/api/core');
      const updates = new Map<string, Partial<Track>>();
      const shouldOrganize = Boolean(
        options?.organizeNewFiles &&
        appSettingsRef.current.organizeMusicFolders &&
        appSettingsRef.current.defaultMusicPath
      );
      const CHUNK = 40;
      for (let i = 0; i < withPaths.length; i += CHUNK) {
        const slice = withPaths.slice(i, i + CHUNK);
        const batchMeta = await readTauriMusicMetadataBatch(slice.map(t => t.filePath!));
        for (const t of slice) {
          const origPath = t.filePath!;
          const meta = batchMeta[origPath];
          if (!meta) continue;
          const resolvedCover = meta.coverUrl
            ? (resolveNativeCoverUrlSync(meta.coverUrl) || meta.coverUrl)
            : t.coverUrl;
          if (resolvedCover) {
            setCachedArtwork(t.id, resolvedCover);
            const albumKey = getAlbumArtworkCacheKey(meta.album || t.album, meta.albumArtist || t.albumArtist, meta.artist || t.artist);
            if (albumKey) {
              setCachedArtwork(albumKey, resolvedCover);
            }
          }

          let finalPath = origPath;
          if (shouldOrganize) {
            try {
              const filename = origPath.split(/[/\\]/).pop() || 'Track.mp3';
              finalPath = await organizeTauriMusicFile(
                origPath,
                appSettingsRef.current.defaultMusicPath,
                meta.artist?.trim() || t.artist || 'Unknown Artist',
                meta.album?.trim() || t.album || 'Unknown Album',
                meta.title?.trim() || t.title || filename.replace(/\.[^.]+$/, ''),
                filename
              );
            } catch (orgErr) {
              console.warn('Failed to organize M3U imported track:', origPath, orgErr);
            }
          }

          updates.set(t.id, {
            title: meta.title?.trim() || t.title,
            artist: meta.artist?.trim() || t.artist,
            albumArtist: meta.albumArtist?.trim() || t.albumArtist,
            album: meta.album?.trim() || t.album,
            genre: meta.genre?.trim() || t.genre,
            year: meta.year ?? t.year,
            trackNumber: meta.trackNumber ?? t.trackNumber,
            trackTotal: meta.trackTotal ?? t.trackTotal,
            discNumber: meta.discNumber ?? t.discNumber,
            discTotal: meta.discTotal ?? t.discTotal,
            duration: meta.duration ? Math.round(meta.duration * 100) / 100 : t.duration,
            bitrate: meta.bitrate ?? t.bitrate,
            sampleRate: meta.sampleRate ?? t.sampleRate,
            format: meta.format || t.format,
            sizeBytes: meta.sizeBytes ?? t.sizeBytes,
            replayGainDb: meta.replayGainDb ?? t.replayGainDb,
            coverUrl: resolvedCover,
            filePath: finalPath,
            audioUrl: convertFileSrc(finalPath),
          });
        }
      }

      if (updates.size > 0) {
        const persistedBatch: Track[] = [];
        setTracks(prev => prev.map(t => {
          const patch = updates.get(t.id);
          if (!patch) return t;
          const merged = { ...t, ...patch };
          persistedBatch.push(merged);
          return merged;
        }));
        // Persist enriched metadata & paths to Rust LibraryDb (journal upsert for small batches)
        if (persistedBatch.length > 0) {
          void upsertTracksMetadata(persistedBatch);
        }
      }
    } catch (err) {
      console.warn('Failed to enrich tracks from disk:', err);
    }
  }, []);

  // Unified iTunes-style + Smart Fallback M3U/M3U8 playlist importer
  const importM3uPlaylists = useCallback(async (
    sources: Array<{ name: string; entries: M3uEntry[] }>
  ) => {
    if (sources.length === 0) return;

    const AUDIO_EXT_RE = /\.(mp3|m4a|m4b|m4p|m4r|mp4|aac|alac|flac|wav|ogg|aif|aiff|opus|webm|mkv|wma)$/i;
    const normFs = (p: string) => p.replace(/\\/g, '/').toLowerCase();
    const fileNameOf = (p: string) => (p.split(/[/\\]/).pop() || '').toLowerCase();
    const artistTitleKey = (artist?: string, title?: string) => {
      const a = (artist || '').trim().toLowerCase();
      const t = (title || '').trim().toLowerCase();
      return a && t ? `${a}|#|${t}` : '';
    };

    // 1. Build O(1) lookup indices across existing library tracks once
    const byPath = new Map<string, Track>();
    const byFileName = new Map<string, Track[]>();
    const byArtistTitle = new Map<string, Track[]>();
    for (const t of mergedTracksRef.current) {
      if (t.filePath) {
        byPath.set(normFs(t.filePath), t);
        const fn = fileNameOf(t.filePath);
        if (fn) {
          const list = byFileName.get(fn);
          if (list) list.push(t);
          else byFileName.set(fn, [t]);
        }
      }
      const atKey = artistTitleKey(t.artist, t.title);
      if (atKey) {
        const list = byArtistTitle.get(atKey);
        if (list) list.push(t);
        else byArtistTitle.set(atKey, [t]);
      }
    }

    // Smart fallback matcher for tracks already in library at a different path/drive
    const findLibraryFallbackMatch = (entry: M3uEntry): Track | undefined => {
      // (a) Match by #EXTINF Artist + Title (disambiguate by duration if multiple)
      const atKey = artistTitleKey(entry.artist, entry.title);
      if (atKey) {
        const candidates = byArtistTitle.get(atKey);
        if (candidates && candidates.length > 0) {
          if (candidates.length === 1 || !entry.duration) return candidates[0];
          const durMatch = candidates.find(c => c.duration > 0 && Math.abs(c.duration - entry.duration!) <= 3);
          return durMatch || candidates[0];
        }
      }

      // (b) Match by filename (unambiguous single match, or disambiguated by #EXTINF metadata)
      const fn = fileNameOf(entry.path);
      if (fn) {
        const candidates = byFileName.get(fn);
        if (candidates && candidates.length === 1) {
          return candidates[0];
        }
        if (candidates && candidates.length > 1) {
          if (entry.title) {
            const normTitle = entry.title.trim().toLowerCase();
            const titleMatch = candidates.find(c => (c.title || '').trim().toLowerCase() === normTitle);
            if (titleMatch) return titleMatch;
          }
          if (entry.duration) {
            const durMatch = candidates.find(c => c.duration > 0 && Math.abs(c.duration - entry.duration!) <= 3);
            if (durMatch) return durMatch;
          }
        }
      }
      return undefined;
    };

    // 2. Batch-stat unmatched local audio paths on Tauri (iTunes skips non-existent files)
    const existingDiskPaths = new Set<string>();
    if (isTauri()) {
      const candidatePaths: string[] = [];
      const seenCandidate = new Set<string>();
      for (const src of sources) {
        for (const entry of src.entries) {
          if (!entry.path || /^https?:\/\//i.test(entry.path)) continue;
          if (!AUDIO_EXT_RE.test(entry.path)) continue;
          const norm = normFs(entry.path);
          if (byPath.has(norm) || seenCandidate.has(norm)) continue;
          if (findLibraryFallbackMatch(entry)) continue;
          seenCandidate.add(norm);
          candidatePaths.push(entry.path);
        }
      }
      if (candidatePaths.length > 0) {
        try {
          const stats = await batchStatFiles(candidatePaths);
          for (const st of stats) {
            if (st.exists) {
              existingDiskPaths.add(normFs(st.path));
            }
          }
        } catch (err) {
          console.warn('Failed to stat M3U candidate paths:', err);
        }
      }
    }

    // 3. Resolve entries into playlists & newly imported library tracks
    const createdPlaylists: Playlist[] = [];
    const newlyAddedTracks: Track[] = [];
    const usedNames = new Set(playlistsRef.current.map(p => p.name.toLowerCase()));
    let skippedCount = 0;

    for (const src of sources) {
      let name = src.name || 'Imported Playlist';
      let suffix = 2;
      while (usedNames.has(name.toLowerCase())) {
        name = `${src.name || 'Imported Playlist'} (${suffix++})`;
      }
      usedNames.add(name.toLowerCase());

      const matchedIds: string[] = [];
      const seen = new Set<string>();

      for (let idx = 0; idx < src.entries.length; idx++) {
        const entry = src.entries[idx];
        if (!entry.path || /^https?:\/\//i.test(entry.path)) {
          skippedCount++;
          continue;
        }
        const norm = normFs(entry.path);

        // Case 2: Exact path already in library
        let track = byPath.get(norm);

        // Case 3: Smart fallback match against existing library (moved folder/drive)
        if (!track) {
          track = findLibraryFallbackMatch(entry);
        }

        // Case 1: Not in library — import into Library only if it exists on disk & is audio
        if (!track) {
          const isAudio = AUDIO_EXT_RE.test(entry.path);
          const existsOnDisk = !isTauri() || existingDiskPaths.has(norm);
          if (!isAudio || !existsOnDisk) {
            skippedCount++;
            continue;
          }
          const fallbackTitle = (entry.path.split(/[/\\]/).pop() || 'Unknown Title').replace(/\.[^.]+$/, '');
          track = {
            id: `m3u_${Date.now()}_${createdPlaylists.length}_${idx}`,
            title: entry.title || fallbackTitle,
            artist: entry.artist || 'Unknown Artist',
            album: 'Unknown Album',
            genre: 'Unknown',
            duration: entry.duration || 0,
            audioUrl: '',
            filePath: entry.path,
            rating: 0,
            playCount: 0,
            dateAdded: new Date().toISOString(),
          };
          byPath.set(norm, track);
          const fn = fileNameOf(entry.path);
          if (fn) {
            const list = byFileName.get(fn);
            if (list) list.push(track);
            else byFileName.set(fn, [track]);
          }
          const atKey = artistTitleKey(track.artist, track.title);
          if (atKey) {
            const list = byArtistTitle.get(atKey);
            if (list) list.push(track);
            else byArtistTitle.set(atKey, [track]);
          }
          newlyAddedTracks.push(track);
        }

        if (!seen.has(track.id)) {
          seen.add(track.id);
          matchedIds.push(track.id);
        }
      }

      createdPlaylists.push({
        id: `pl_${Date.now()}_${createdPlaylists.length}`,
        name,
        systemType: 'user',
        trackIds: matchedIds,
      });
    }

    if (newlyAddedTracks.length > 0) {
      setTracks(prev => [...prev, ...newlyAddedTracks]);
      if (isTauri()) {
        // Persist immediately so newly imported tracks survive restarts, then enrich tags/artwork
        void upsertTracksMetadata(newlyAddedTracks);
      }
      void enrichTracksFromDisk(newlyAddedTracks, { organizeNewFiles: true });
    }

    if (createdPlaylists.length > 0) {
      setPlaylists(prev => [...prev, ...createdPlaylists]);
      setSelectedPlaylistId(createdPlaylists[createdPlaylists.length - 1].id);
      setSelectedDevice(null);
    }

    if (skippedCount > 0) {
      window.alert(
        `${skippedCount} ${skippedCount === 1 ? 'song' : 'songs'} in the playlist could not be imported because the ${skippedCount === 1 ? 'file was' : 'files were'} not found on disk.`
      );
    }
  }, [enrichTracksFromDisk]);

  const handleDropTracksToDevice = async (trackIds: string[], dev: Mp3Device, skipDuplicateCheck = false) => {
    // Keep user on the library view without switching the main view to the device
    activeSyncDeviceRef.current = dev;
    const droppedTracks = tracks.filter(t => trackIds.includes(t.id) && (Boolean(t.filePath) || Boolean(audioEngine.extractFsPathFromUrl(t.audioUrl))));
    if (droppedTracks.length === 0) return;

    if (!skipDuplicateCheck && isTauri()) {
      try {
        const existingItems = await listDeviceContents(dev.mountPoint);
        if (existingItems.length > 0) {
          const existingIdentities = new Set<string>();
          const existingFileNames = new Set<string>();
          for (const item of existingItems) {
            const artist = (item.artist || '').trim().toLowerCase();
            const title = (item.title || '').trim().toLowerCase();
            if (artist || title) existingIdentities.add(`${artist}|${title}`);
            const fname = (item.relativePath || item.fullPath || '').split(/[/\\]/).pop()?.toLowerCase();
            if (fname) existingFileNames.add(fname);
          }

          const duplicates = droppedTracks.filter(t => {
            const artist = (t.artist || '').trim().toLowerCase();
            const title = (t.title || '').trim().toLowerCase();
            const idKey = `${artist}|${title}`;
            const fname = (t.filePath || '').split(/[/\\]/).pop()?.toLowerCase();
            return ((artist || title) && existingIdentities.has(idKey)) || (Boolean(fname) && existingFileNames.has(fname!));
          });

          if (duplicates.length > 0) {
            activeSyncDeviceRef.current = null;
            setDuplicateAddRequest({
              targetName: dev.name,
              duplicateCount: duplicates.length,
              duplicateTitle: duplicates[0]?.title,
              onConfirm: () => {
                void handleDropTracksToDevice(trackIds, dev, true);
              },
            });
            return;
          }
        }
      } catch (e) {
        console.warn('Could not pre-check device contents for duplicates:', e);
      }
    }

    setDeviceSyncProgress({
      active: true,
      current: 0,
      total: droppedTracks.length,
      title: droppedTracks[0]?.title || 'Starting transfer...',
      deviceName: dev.name,
      isComplete: false,
    });

    // Load device's configured naming template from localStorage
    const savedTemplate = localStorage.getItem(`classitunes_device_template_${dev.mountPoint}`) || '{Title} - {Artist}';

    // Read transcoding preferences from active settings
    let transcodeEnabled = Boolean(appSettings.transcodeOnSync);
    let transcodeFormat = appSettings.transcodeFormat || 'MP3';
    let transcodeBitrate = parseInt(String(appSettings.transcodeBitrate), 10) || 256;
    let transcodeDownmixMono = Boolean(appSettings.transcodeDownmixMono);
    let transcodeDownsample44k = appSettings.transcodeDownsample44k !== undefined ? Boolean(appSettings.transcodeDownsample44k) : true;
    try {
      const stored = localStorage.getItem('classitunes_settings');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed.transcodeOnSync !== undefined) transcodeEnabled = Boolean(parsed.transcodeOnSync);
        if (parsed.transcodeFormat) transcodeFormat = parsed.transcodeFormat;
        if (parsed.transcodeBitrate) transcodeBitrate = parseInt(parsed.transcodeBitrate, 10) || 256;
        if (parsed.transcodeDownmixMono !== undefined) transcodeDownmixMono = Boolean(parsed.transcodeDownmixMono);
        if (parsed.transcodeDownsample44k !== undefined) transcodeDownsample44k = Boolean(parsed.transcodeDownsample44k);
      }
    } catch (e) {}

    try {
      await syncTracksToDevice({
        mountPoint: dev.mountPoint,
        tracks: droppedTracks.map(t => ({
          id: t.id,
          filePath: t.filePath || audioEngine.extractFsPathFromUrl(t.audioUrl) || '',
          title: t.title,
          artist: t.artist,
          albumArtist: t.albumArtist,
          album: t.album,
          genre: t.genre,
          trackNumber: t.trackNumber,
          year: t.year,
          coverUrl: t.coverUrl || getCachedArtwork(t.id) || (() => {
            const k = getAlbumArtworkCacheKey(t.album, t.albumArtist, t.artist);
            return k ? getCachedArtwork(k) : undefined;
          })(),
          lyrics: t.lyrics,
          comments: t.comments,
          duration: t.duration,
          bitrate: t.bitrate,
        })),
        namingTemplate: savedTemplate,
        syncPlaylists: false,
        transcodeEnabled,
        transcodeFormat,
        transcodeBitrate,
        transcodeDownmixMono,
        transcodeDownsample44k,
        mirrorSync: false,
      });
      setDeviceSyncProgress({
        active: true,
        current: droppedTracks.length,
        total: droppedTracks.length,
        title: 'Transfer complete',
        deviceName: dev.name,
        isComplete: true,
      });
      if (droppedTracks.length > 0) {
        playCompletionChime();
      }
      setTimeout(() => {
        setDeviceSyncProgress(null);
        activeSyncDeviceRef.current = null;
      }, 2500);
      refreshDevices();
    } catch (err) {
      console.error('Failed to sync dropped tracks to device:', err);
      setDeviceSyncProgress(null);
      activeSyncDeviceRef.current = null;
    }
  };

  // Tauri Native Drag-and-Drop listener
  // Globally disable HTML5/browser drag initiation (images, rows, text) and always reset cursor on blur
  useEffect(() => {
    const preventNativeDragStart = (e: DragEvent) => {
      e.preventDefault();
    };
    const handleWindowBlur = () => {
      resetDragCursor();
    };
    const handleAutoExpandFolder = (e: Event) => {
      const folderId = (e as CustomEvent<{ folderId?: string }>).detail?.folderId;
      if (!folderId) return;
      setPlaylists(prev =>
        prev.map(p => (p.id === folderId && p.isFolder && p.collapsed ? { ...p, collapsed: false } : p))
      );
    };
    window.addEventListener('dragstart', preventNativeDragStart, true);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener(AUTO_EXPAND_FOLDER_EVENT, handleAutoExpandFolder);
    return () => {
      window.removeEventListener('dragstart', preventNativeDragStart, true);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener(AUTO_EXPAND_FOLDER_EVENT, handleAutoExpandFolder);
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;

    let unlisten: (() => void) | null = null;
    let isMounted = true;
    let folderExpandTimer: number | null = null;
    let hoveredCollapsedFolderId: string | null = null;

    const clearFolderTimer = () => {
      if (folderExpandTimer !== null) {
        window.clearTimeout(folderExpandTimer);
        folderExpandTimer = null;
      }
      hoveredCollapsedFolderId = null;
    };

    const hitTestSidebarTarget = (pos?: { x: number; y: number }) => {
      if (!pos || typeof document === 'undefined') return null;
      const dpr = window.devicePixelRatio || 1;
      const findClosestAt = (x: number, y: number, selector: string) => {
        const el = document.elementFromPoint(x, y);
        return el?.closest(selector) as HTMLElement | null;
      };
      const devEl =
        findClosestAt(pos.x / dpr, pos.y / dpr, '[id^="sidebar-dev-"]') ||
        (dpr !== 1 ? findClosestAt(pos.x, pos.y, '[id^="sidebar-dev-"]') : null);
      if (devEl) {
        const devId = devEl.id.slice('sidebar-dev-'.length);
        const dev = connectedDevicesRef.current.find(d => d.id === devId);
        if (dev) return { kind: 'device' as const, id: dev.id, name: dev.name };
      }
      const plEl =
        findClosestAt(pos.x / dpr, pos.y / dpr, '[id^="sidebar-playlist-"]') ||
        (dpr !== 1 ? findClosestAt(pos.x, pos.y, '[id^="sidebar-playlist-"]') : null);
      if (plEl) {
        const plId = plEl.id.slice('sidebar-playlist-'.length);
        const targetPl = playlistsRef.current.find(p => p.id === plId);
        if (targetPl) {
          if (targetPl.isSmart) {
            return { kind: 'smart-blocked' as const, id: targetPl.id, name: targetPl.name };
          }
          return { kind: 'playlist' as const, id: targetPl.id, name: targetPl.name, isCollapsedFolder: Boolean(targetPl.isFolder && targetPl.collapsed) };
        }
      }
      const libEl =
        findClosestAt(pos.x / dpr, pos.y / dpr, '[id^="sidebar-lib-"]') ||
        (dpr !== 1 ? findClosestAt(pos.x, pos.y, '[id^="sidebar-lib-"]') : null);
      if (libEl) {
        const libId = libEl.id.slice('sidebar-lib-'.length);
        const libPl = playlistsRef.current.find(p => p.id === libId);
        return { kind: 'library' as const, id: libId, name: libPl?.name || 'Library' };
      }
      return null;
    };

    const updateHoverTarget = (pos?: { x: number; y: number }) => {
      const hit = hitTestSidebarTarget(pos);
      const nextTarget = hit ? { kind: hit.kind, id: hit.id, name: hit.name } : null;
      const cur = externalDragTargetRef.current;
      if (cur?.kind !== nextTarget?.kind || cur?.id !== nextTarget?.id) {
        setExternalDragTarget(nextTarget);
      }
      const collapsedId = hit && hit.kind === 'playlist' && hit.isCollapsedFolder ? hit.id : null;
      if (collapsedId !== hoveredCollapsedFolderId) {
        clearFolderTimer();
        if (collapsedId) {
          hoveredCollapsedFolderId = collapsedId;
          folderExpandTimer = window.setTimeout(() => {
            setPlaylists(prev =>
              prev.map(p => (p.id === collapsedId && p.isFolder && p.collapsed ? { ...p, collapsed: false } : p))
            );
            folderExpandTimer = null;
            hoveredCollapsedFolderId = null;
          }, 550);
        }
      }
    };

    async function setupTauriDragDrop() {
      try {
        const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
        const webview = getCurrentWebviewWindow();
        const unlistener = await webview.onDragDropEvent(async (event) => {
          if (!isMounted) return;
          // Never trigger Tauri external file drop UI during internal pointer drags
          if (isInternalDragActive()) {
            return;
          }
          if (event.payload.type === 'enter') {
            if (event.payload.paths && event.payload.paths.length > 0) {
              setIsDraggingOverApp(true);
              updateHoverTarget((event.payload as any).position);
            }
          } else if (event.payload.type === 'over') {
            // Update hovered sidebar playlist/device in real time while dragging OS files
            updateHoverTarget((event.payload as any).position);
          } else if (event.payload.type === 'leave') {
            clearFolderTimer();
            setIsDraggingOverApp(false);
            setExternalDragTarget(null);
          } else if (event.payload.type === 'drop') {
            clearFolderTimer();
            setIsDraggingOverApp(false);
            setExternalDragTarget(null);
            const paths = event.payload.paths;
            if (paths && paths.length > 0) {
              const m3uPaths = paths.filter(p => /\.(m3u8|m3u)$/i.test(p));
              const otherPaths = paths.filter(p => !/\.(m3u8|m3u)$/i.test(p));

              if (m3uPaths.length > 0) {
                try {
                  const { readTextFile } = await import('@tauri-apps/plugin-fs');
                  const sources: Array<{ name: string; entries: M3uEntry[] }> = [];
                  for (const m3uPath of m3uPaths) {
                    const content = await readTextFile(m3uPath);
                    const lastSep = Math.max(m3uPath.lastIndexOf('/'), m3uPath.lastIndexOf('\\'));
                    const baseDir = lastSep > 0 ? m3uPath.slice(0, lastSep) : undefined;
                    const rawName = m3uPath.split(/[/\\]/).pop() || 'Imported Playlist';
                    const name = rawName.replace(/\.(m3u8|m3u)$/i, '').trim() || 'Imported Playlist';
                    sources.push({ name, entries: parseM3uEntries(content, baseDir) });
                  }
                  await importM3uPlaylists(sources);
                } catch (err) {
                  console.error('Failed to import dropped M3U playlist:', err);
                }
              }

              if (otherPaths.length === 0) return;

              // Determine if the drop targeted a specific sidebar device, sidebar playlist, or the currently open view
              let dropTargetPlaylistId: string | undefined = undefined;
              let dropTargetDevice: Mp3Device | null = null;
              const dropPos = (event.payload as any).position as { x: number; y: number } | undefined;
              if (dropPos && typeof document !== 'undefined') {
                const dpr = window.devicePixelRatio || 1;
                const findClosestAt = (x: number, y: number, selector: string) => {
                  const el = document.elementFromPoint(x, y);
                  return el?.closest(selector) as HTMLElement | null;
                };
                const devEl =
                  findClosestAt(dropPos.x / dpr, dropPos.y / dpr, '[id^="sidebar-dev-"]') ||
                  (dpr !== 1 ? findClosestAt(dropPos.x, dropPos.y, '[id^="sidebar-dev-"]') : null);
                const plEl =
                  findClosestAt(dropPos.x / dpr, dropPos.y / dpr, '[id^="sidebar-playlist-"]') ||
                  (dpr !== 1 ? findClosestAt(dropPos.x, dropPos.y, '[id^="sidebar-playlist-"]') : null);
                const libEl =
                  findClosestAt(dropPos.x / dpr, dropPos.y / dpr, '[id^="sidebar-lib-"]') ||
                  (dpr !== 1 ? findClosestAt(dropPos.x, dropPos.y, '[id^="sidebar-lib-"]') : null);

                if (devEl) {
                  const devId = devEl.id.slice('sidebar-dev-'.length);
                  dropTargetDevice = connectedDevicesRef.current.find(d => d.id === devId) || null;
                } else if (plEl) {
                  const plId = plEl.id.slice('sidebar-playlist-'.length);
                  const targetPl = playlistsRef.current.find(p => p.id === plId);
                  if (targetPl?.isSmart) {
                    // Smart playlists are rule-driven; ignore direct drops onto them
                    return;
                  }
                  if (targetPl) {
                    dropTargetPlaylistId = targetPl.id;
                  }
                } else if (!libEl) {
                  if (selectedDeviceRef.current) {
                    dropTargetDevice = selectedDeviceRef.current;
                  } else {
                    const activePl = playlistsRef.current.find(p => p.id === selectedPlaylistIdRef.current);
                    if (activePl && (!activePl.systemType || activePl.systemType === 'user') && !activePl.isSmart && !activePl.isFolder) {
                      dropTargetPlaylistId = activePl.id;
                    }
                  }
                }
              } else if (selectedDeviceRef.current) {
                dropTargetDevice = selectedDeviceRef.current;
              } else {
                const activePl = playlistsRef.current.find(p => p.id === selectedPlaylistIdRef.current);
                if (activePl && (!activePl.systemType || activePl.systemType === 'user') && !activePl.isSmart && !activePl.isFolder) {
                  dropTargetPlaylistId = activePl.id;
                }
              }

              flushSync(() => {
                setIsImportingFiles(true);
                setImportProgress({
                  current: 0,
                  total: 0,
                  statusText: 'Preparing to scan dropped folder...',
                  phase: 'scanning'
                });
              });
              await new Promise(r => setTimeout(r, 20));

              const files = await processDroppedPaths(otherPaths, (count, folder) => {
                setImportProgress({
                  current: count,
                  total: 0,
                  statusText: folder 
                    ? `Scanning: ${folder} (found ${count} audio file${count !== 1 ? 's' : ''})`
                    : `Scanning folder... found ${count} audio file${count !== 1 ? 's' : ''}`,
                  phase: 'scanning'
                });
              });

              if (files.length > 0) {
                if (dropTargetDevice) {
                  await handleImportFiles(files);
                  const dev = dropTargetDevice;
                  activeSyncDeviceRef.current = dev;
                  setDeviceSyncProgress({
                    active: true,
                    current: 0,
                    total: files.length,
                    title: files[0].split(/[/\\]/).pop() || 'Starting transfer...',
                    deviceName: dev.name,
                    isComplete: false,
                  });
                  const savedTemplate = localStorage.getItem(`classitunes_device_template_${dev.mountPoint}`) || '{Title} - {Artist}';
                  let transcodeEnabled = false;
                  let transcodeFormat = 'MP3';
                  let transcodeBitrate = 256;
                  let transcodeDownmixMono = false;
                  let transcodeDownsample44k = true;
                  try {
                    const stored = localStorage.getItem('classitunes_settings');
                    if (stored) {
                      const parsed = JSON.parse(stored);
                      if (parsed.transcodeOnSync !== undefined) transcodeEnabled = Boolean(parsed.transcodeOnSync);
                      if (parsed.transcodeFormat) transcodeFormat = parsed.transcodeFormat;
                      if (parsed.transcodeBitrate) transcodeBitrate = parseInt(parsed.transcodeBitrate, 10) || 256;
                      if (parsed.transcodeDownmixMono !== undefined) transcodeDownmixMono = Boolean(parsed.transcodeDownmixMono);
                      if (parsed.transcodeDownsample44k !== undefined) transcodeDownsample44k = Boolean(parsed.transcodeDownsample44k);
                    }
                  } catch {}
                  try {
                    await syncTracksToDevice({
                      mountPoint: dev.mountPoint,
                      tracks: files.map((fp, idx) => ({
                        id: `drop_${Date.now()}_${idx}`,
                        filePath: fp,
                        title: (fp.split(/[/\\]/).pop() || 'Track').replace(/\.[^.]+$/, ''),
                      })),
                      namingTemplate: savedTemplate,
                      syncPlaylists: false,
                      transcodeEnabled,
                      transcodeFormat,
                      transcodeBitrate,
                      transcodeDownmixMono,
                      transcodeDownsample44k,
                      mirrorSync: false,
                    });
                    setDeviceSyncProgress({
                      active: true,
                      current: files.length,
                      total: files.length,
                      title: 'Transfer complete',
                      deviceName: dev.name,
                      isComplete: true,
                    });
                    if (files.length > 0) {
                      playCompletionChime();
                    }
                    setTimeout(() => {
                      setDeviceSyncProgress(null);
                      activeSyncDeviceRef.current = null;
                    }, 2500);
                    refreshDevices();
                  } catch (err) {
                    console.error('Failed to transfer dropped files to device:', err);
                    setDeviceSyncProgress(null);
                    activeSyncDeviceRef.current = null;
                  }
                } else {
                  await handleImportFiles(files, dropTargetPlaylistId);
                }
              } else {
                setIsImportingFiles(false);
                setImportProgress(null);
              }
            }
          }
        });
        unlisten = unlistener;
      } catch (err) {
        console.error('Failed to set up Tauri native drag and drop:', err);
      }
    }

    setupTauriDragDrop();

    return () => {
      isMounted = false;
      clearFolderTimer();
      if (unlisten) {
        unlisten();
      }
    };
  }, [appSettings.organizeMusicFolders, appSettings.defaultMusicPath]);

  const hasRestoredTracksRef = useRef(false);

  // Restore tracks from IndexedDB & LocalStorage
  // Artwork is loaded strictly on-demand when a song is played or selected
  useEffect(() => {
    async function restoreTracks() {
      try {
        const dbTracks = await getTracksMetadata();
        let restoredTracks: Track[] = Array.isArray(dbTracks) ? dbTracks : [];

        // If native db was wiped or empty, attempt recovery from localStorage or legacy keys
        if (restoredTracks.length === 0) {
          try {
            const saved = localStorage.getItem('classitunes_tracks') || localStorage.getItem('itunes_tracks');
            if (saved) {
              const parsed = JSON.parse(saved);
              if (Array.isArray(parsed) && parsed.length > 0) {
                const recovered = parsed.filter((t: Track) => !t.id.startsWith('demo_') && !t.id.startsWith('sample_'));
                if (recovered.length > 0) {
                  restoredTracks = recovered;
                  // Restore into native db so future launches are instant
                  saveTracksMetadata(recovered);
                }
              }
            }
          } catch (e) {}
        }

        // 1. Immediately display authoritative restored tracks on screen
        if (restoredTracks.length > 0) {
          // Derive playback metadata directly from restored tracks to avoid duplicate DB fetch
          const initialPlaybackMeta = extractPlaybackMetadataFromTracks(restoredTracks);
          if (initialPlaybackMeta.size > 0) {
            setPlaybackMeta(initialPlaybackMeta);
          }

          setTracks(prev => {
            const map = new Map<string, Track>();

            restoredTracks.forEach((t: Track) => {
              const interned = internTrackStrings(t);
              const resolvedCover = interned.coverUrl ? (resolveNativeCoverUrlSync(interned.coverUrl) || interned.coverUrl) : interned.coverUrl;
              const hydratedTrack = resolvedCover && resolvedCover !== interned.coverUrl ? { ...interned, coverUrl: resolvedCover } : interned;
              if (resolvedCover) {
                setCachedArtwork(t.id, resolvedCover);
                const albumKey = getAlbumArtworkCacheKey(t.album, t.albumArtist, t.artist);
                if (albumKey && !getCachedArtwork(albumKey)) {
                  setCachedArtwork(albumKey, resolvedCover);
                }
              }
              map.set(t.id, hydratedTrack);
            });

            // Keep demo tracks or any tracks in prev that were not in restoredTracks
            prev.forEach(t => {
              if (!map.has(t.id)) {
                map.set(t.id, t);
              }
            });
            return Array.from(map.values());
          });
        }

      // 2. Asynchronously in the background at low priority, check if any albums need artwork backfilling
      if (isTauri() && restoredTracks.length > 0) {
        // Read persisted backfill attempt markers from localStorage so files/albums proven to lack artwork aren't reparsed every launch
        let attemptedBackfills = new Set<string>();
        try {
          const raw = localStorage.getItem('classitunes_attempted_artwork_backfills');
          if (raw) {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) attemptedBackfills = new Set(arr);
          }
        } catch {}

        const albumsWithCover = new Set<string>();
        for (const t of restoredTracks) {
          if (t.coverUrl) {
            const k = getAlbumArtworkCacheKey(t.album, t.albumArtist, t.artist);
            if (k) albumsWithCover.add(k);
          }
        }
        const repTracksByAlbum = new Map<string, Track>();
        for (const t of restoredTracks) {
          if (!t.coverUrl && t.filePath && !t.id.startsWith('demo_') && !t.id.startsWith('sample_')) {
            const key = getAlbumArtworkCacheKey(t.album, t.albumArtist, t.artist) || t.id;
            if (!albumsWithCover.has(key) && !repTracksByAlbum.has(key) && !attemptedBackfills.has(key)) {
              repTracksByAlbum.set(key, t);
            }
          }
        }
        if (repTracksByAlbum.size > 0) {
          void (async () => {
            // Yield to browser rendering before running backfill
            await new Promise(r => setTimeout(r, 1200));

            // Direct path-to-album lookup for O(1) matching instead of scanning all representative albums
            const pathToAlbumKey = new Map<string, string>();
            const repPaths: string[] = [];
            for (const [albumKey, repTrack] of repTracksByAlbum.entries()) {
              if (repTrack.filePath) {
                pathToAlbumKey.set(repTrack.filePath, albumKey);
                repPaths.push(repTrack.filePath);
              }
            }

            const BATCH = 32;
            const albumCoverMap = new Map<string, string>();
            for (let i = 0; i < repPaths.length; i += BATCH) {
              const slice = repPaths.slice(i, i + BATCH);
              const metaMap = await readTauriMusicMetadataBatch(slice);
              for (const p of slice) {
                const albumKey = pathToAlbumKey.get(p);
                if (!albumKey) continue;
                attemptedBackfills.add(albumKey);
                const meta = metaMap[p];
                if (meta?.coverUrl) {
                  const resolved = resolveNativeCoverUrlSync(meta.coverUrl) || (await resolveNativeCoverUrl(meta.coverUrl)) || meta.coverUrl;
                  if (resolved) {
                    albumCoverMap.set(albumKey, resolved);
                    setCachedArtwork(albumKey, resolved);
                  }
                }
              }
            }

            // Persist attempted backfills so subsequent launches don't re-read files without artwork
            try {
              localStorage.setItem('classitunes_attempted_artwork_backfills', JSON.stringify(Array.from(attemptedBackfills).slice(-5000)));
            } catch {}

            if (albumCoverMap.size > 0) {
              setTracks(prev => {
                let changed = false;
                const next = prev.map(t => {
                  if (t.coverUrl) return t;
                  const key = getAlbumArtworkCacheKey(t.album, t.albumArtist, t.artist) || t.id;
                  const backfilled = albumCoverMap.get(key);
                  if (backfilled) {
                    changed = true;
                    setCachedArtwork(t.id, backfilled);
                    return { ...t, coverUrl: backfilled };
                  }
                  return t;
                });
                return changed ? next : prev;
              });
            }
          })();
        }

        // Background backfill for missing or default bitrate / sampleRate / duration
        const tracksNeedingMetadata = restoredTracks.filter(
          t => t.filePath && (!t.bitrate || !t.sampleRate || !t.duration || t.duration <= 0) && !t.id.startsWith('demo_') && !t.id.startsWith('sample_')
        );
        if (tracksNeedingMetadata.length > 0 && isTauri()) {
          void (async () => {
            // Yield to browser rendering before running metadata backfill
            await new Promise(r => setTimeout(r, 1600));

            const BATCH = 64;
            const metaUpdateMap = new Map<string, { bitrate?: number; sampleRate?: number; duration?: number; format?: string }>();
            for (let i = 0; i < tracksNeedingMetadata.length; i += BATCH) {
              const slice = tracksNeedingMetadata.slice(i, i + BATCH);
              const paths = slice.map(t => t.filePath!);
              const metaMap = await readTauriMusicMetadataBatch(paths);
              for (const tr of slice) {
                if (tr.filePath && metaMap[tr.filePath]) {
                  const m = metaMap[tr.filePath];
                  if (m.bitrate || m.sampleRate || m.duration) {
                    metaUpdateMap.set(tr.id, {
                      bitrate: m.bitrate,
                      sampleRate: m.sampleRate,
                      duration: m.duration && m.duration > 0 ? Math.round(m.duration * 100) / 100 : undefined,
                      format: m.format,
                    });
                  }
                }
              }
            }
            if (metaUpdateMap.size > 0) {
              setTracks(prev => {
                let changed = false;
                const next = prev.map(t => {
                  const update = metaUpdateMap.get(t.id);
                  if (update) {
                    changed = true;
                    return {
                      ...t,
                      bitrate: update.bitrate ?? t.bitrate,
                      sampleRate: update.sampleRate ?? t.sampleRate,
                      duration: (t.duration && t.duration > 0) ? t.duration : (update.duration ?? t.duration),
                      format: update.format ?? t.format,
                    };
                  }
                  return t;
                });
                return changed ? next : prev;
              });
            }
          })();
        }
      }
      } catch (err) {
        console.error('Failed to restore tracks:', err);
      }
    }

    restoreTracks().finally(() => {
      hasRestoredTracksRef.current = true;
    });
  }, []);

  const [systemTheme, setSystemTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window !== 'undefined' && window.matchMedia) {
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
      if (window.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
    }
    return 'dark';
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let isCancelled = false;

    // Helper to update state if not unmounted
    const applySystemTheme = (newTheme: 'dark' | 'light') => {
      if (!isCancelled && (newTheme === 'dark' || newTheme === 'light')) {
        setSystemTheme(newTheme);
      }
    };

    // 1. Standard and legacy media query listeners (works across modern Chromium, WebKitGTK, Safari)
    let removeMediaListener: (() => void) | null = null;
    if (window.matchMedia) {
      const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');
      const lightMedia = window.matchMedia('(prefers-color-scheme: light)');

      const evaluateMedia = () => {
        if (darkMedia.matches) {
          applySystemTheme('dark');
        } else if (lightMedia.matches) {
          applySystemTheme('light');
        }
      };

      evaluateMedia();

      const onMediaChange = () => evaluateMedia();

      if (typeof darkMedia.addEventListener === 'function') {
        darkMedia.addEventListener('change', onMediaChange);
        if (typeof lightMedia.addEventListener === 'function') {
          lightMedia.addEventListener('change', onMediaChange);
        }
        removeMediaListener = () => {
          darkMedia.removeEventListener('change', onMediaChange);
          if (typeof lightMedia.removeEventListener === 'function') {
            lightMedia.removeEventListener('change', onMediaChange);
          }
        };
      } else if (typeof (darkMedia as any).addListener === 'function') {
        // Fallback for older WebKitGTK / Safari engines
        (darkMedia as any).addListener(onMediaChange);
        removeMediaListener = () => {
          (darkMedia as any).removeListener(onMediaChange);
        };
      }
    }

    // 3. Tauri window theme listener (for environments where window theme is reported by OS)
    let tauriUnlisten: (() => void) | null = null;
    if ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__) {
      import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
        try {
          const win = getCurrentWindow();
          const winTheme = await win.theme();
          if (winTheme === 'dark' || winTheme === 'light') {
            applySystemTheme(winTheme);
          }
          if (typeof win.onThemeChanged === 'function') {
            const unlisten = await win.onThemeChanged(({ payload }: { payload: 'dark' | 'light' }) => {
              applySystemTheme(payload);
            });
            if (isCancelled) {
              unlisten();
            } else {
              tauriUnlisten = unlisten;
            }
          }
        } catch {}
      }).catch(() => {});
    }

    const handleBeforeUnload = () => {
      if (isTauri()) {
        void dbCompactJournal();
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      isCancelled = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      if (tauriUnlisten) {
        tauriUnlisten();
      }
      if (removeMediaListener) {
        removeMediaListener();
      }
    };
  }, []);

  const theme: 'dark' | 'light' = appSettings.defaultTheme === 'system'
    ? systemTheme
    : appSettings.defaultTheme;

  // Sync document root classes, styling and meta theme-color with active theme
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const isLight = theme === 'light';
    if (isLight) {
      root.classList.add('light');
      root.classList.remove('dark');
      root.style.backgroundColor = '#f8fafc';
      root.style.colorScheme = 'light';
    } else {
      root.classList.add('dark');
      root.classList.remove('light');
      root.style.backgroundColor = '#121212';
      root.style.colorScheme = 'dark';
    }

    if (appSettings.disableTransparency) {
      root.classList.add('no-transparency');
    } else {
      root.classList.remove('no-transparency');
    }
  }, [theme, appSettings.disableTransparency]);

  const handleSaveSettings = useCallback((nextSettings: AppSettings) => {
    setAppSettings(nextSettings);
    try {
      localStorage.setItem('classitunes_settings', JSON.stringify(nextSettings));
    } catch (e) {
      console.warn('LocalStorage settings write error', e);
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const nextTheme: ThemePreference = theme === 'dark' ? 'light' : 'dark';
    handleSaveSettings({ ...appSettings, defaultTheme: nextTheme });
  }, [theme, appSettings, handleSaveSettings]);

  // Active View, Selection & Playback State
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem('classitunes_selected_playlist_id');
      if (saved) return saved;
    } catch (e) {
      console.warn('LocalStorage selectedPlaylistId error', e);
    }
    return 'lib_music';
  });
  selectedPlaylistIdRef.current = selectedPlaylistId;
  const [partyShuffleSeed, setPartyShuffleSeed] = useState<number>(() => Date.now());
  const [searchQuery, setSearchQuery] = useState<string>('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [duplicateViewMode, setDuplicateViewMode] = useState<'off' | 'duplicates' | 'exact'>('off');
  const handleClearSearch = useCallback(() => {
    setSearchQuery('');
  }, []);
  const [selectedTrackIds, setSelectedTrackIds] = useState<string[]>([]);
  const [songInfoLookupTracks, setSongInfoLookupTracks] = useState<Track[] | null>(null);
  const [missingTrackIdsByView, setMissingTrackIdsByView] = useState<Record<string, Set<string>>>({});
  const missingTrackIdsByViewRef = useRef<Record<string, Set<string>>>(missingTrackIdsByView);
  missingTrackIdsByViewRef.current = missingTrackIdsByView;
  const activeMissingTrackIds = useMemo(
    () => missingTrackIdsByView[selectedPlaylistId] || new Set<string>(),
    [missingTrackIdsByView, selectedPlaylistId]
  );
  const [albumPlayQueue, setAlbumPlayQueue] = useState<Track[] | null>(null);
  const [activeQueue, setActiveQueue] = useState<Track[] | null>(null);

  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isShuffle, setIsShuffle] = useState<boolean>(false);
  const [repeatMode, setRepeatMode] = useState<'off' | 'all' | 'one'>('off');

  // Context Menu State
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const [albumSortField, setAlbumSortField] = useState<AlbumSortField>(() => {
    try {
      const saved = localStorage.getItem('classitunes_album_sort');
      if (saved === 'artist' || saved === 'genre' || saved === 'year' || saved === 'album') {
        return saved;
      }
    } catch {}
    return 'album';
  });

  const [isAlbumGrouped, setIsAlbumGrouped] = useState<boolean>(() => {
    try {
      return localStorage.getItem('classitunes_album_grouped') === 'true';
    } catch {}
    return false;
  });

  const handleAlbumSortChange = useCallback((field: AlbumSortField) => {
    setAlbumSortField(field);
    try {
      localStorage.setItem('classitunes_album_sort', field);
    } catch {}
  }, []);

  const handleToggleAlbumGrouped = useCallback((grouped: boolean) => {
    setIsAlbumGrouped(grouped);
    try {
      localStorage.setItem('classitunes_album_grouped', String(grouped));
    } catch {}
  }, []);

  const handleTrackContextMenu = useCallback((track: Track, e: React.MouseEvent, navigationTracks?: Track[]) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      track,
      navigationTracks,
    });
  }, []);

  const handleAlbumBackgroundContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      track: null,
      isBackground: true,
    });
  }, []);

  const handleCreatePlaylistWithTracks = useCallback((tracksOrTrack: Track | Track[]) => {
    const list = Array.isArray(tracksOrTrack) ? tracksOrTrack : [tracksOrTrack];
    if (list.length === 0) return;
    const first = list[0];
    const name = list.length === 1 ? `${first.title} Playlist` : `${first.artist || 'Selected'} Selection`;
    const newPl: Playlist = {
      id: `pl_${Date.now()}`,
      name,
      systemType: 'user',
      trackIds: list.map(t => t.id),
    };
    setPlaylists(prev => [...prev, newPl]);
    setSelectedPlaylistId(newPl.id);
  }, []);

  const handleCreatePlaylistWithTrack = useCallback((track: Track) => {
    handleCreatePlaylistWithTracks([track]);
  }, [handleCreatePlaylistWithTracks]);

  // Modals State
  const [isEQOpen, setIsEQOpen] = useState<boolean>(false);
  const [isVisualizerOpen, setIsVisualizerOpen] = useState<boolean>(false);
  const [isAboutOpen, setIsAboutOpen] = useState<boolean>(false);
  const [isOptionsOpen, setIsOptionsOpen] = useState<boolean>(false);
  const [optionsInitialTab, setOptionsInitialTab] = useState<OptionsTab>('general');
  const [editingTracks, setEditingTracks] = useState<Track[] | null>(null);
  const [getInfoNavTracks, setGetInfoNavTracks] = useState<Track[] | undefined>(undefined);
  const handleOpenGetInfo = useCallback((trackOrTracks: Track | Track[], navigationContextTracks?: Track[]) => {
    const rawList = Array.isArray(trackOrTracks) ? trackOrTracks : [trackOrTracks];
    if (rawList.length > 0) {
      const metaMap = playbackMetaRef.current;
      const mergedList = metaMap.size > 0
        ? rawList.map(t => {
            const m = metaMap.get(t.id);
            return m ? { ...t, ...m } : t;
          })
        : rawList;
      setEditingTracks(mergedList);
      setGetInfoNavTracks(navigationContextTracks);
    }
  }, []);
  // Playlist inline renaming state (shared with Sidebar for newly created playlists/folders)
  const [editingPlaylistId, setEditingPlaylistId] = useState<string | null>(null);
  const [isSmartPlaylistOpen, setIsSmartPlaylistOpen] = useState<boolean>(false);
  const [smartPlaylistParentId, setSmartPlaylistParentId] = useState<string | undefined>(undefined);
  const [editingSmartPlaylist, setEditingSmartPlaylist] = useState<Playlist | null>(null);

  // Sidebar Resizing State
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('classitunes_sidebar_width');
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed)) return Math.max(160, Math.min(450, parsed));
      }
    } catch (e) {
      console.warn('LocalStorage sidebarWidth error', e);
    }
    return 220;
  });
  const [isResizingSidebar, setIsResizingSidebar] = useState<boolean>(false);

  useEffect(() => {
    try {
      localStorage.setItem('classitunes_sidebar_width', String(sidebarWidth));
    } catch (e) {
      console.warn('LocalStorage sidebarWidth write error', e);
    }
  }, [sidebarWidth]);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizingSidebar) return;
      const newWidth = Math.max(160, Math.min(450, e.clientX));
      setSidebarWidth(newWidth);
    };

    const handleMouseUp = () => {
      setIsResizingSidebar(false);
    };

    if (isResizingSidebar) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isResizingSidebar]);

  // Global Drag & Drop state
  const [isDraggingOverApp, setIsDraggingOverApp] = useState<boolean>(false);
  const [externalDragTarget, setExternalDragTarget] = useState<{
    kind: 'playlist' | 'device' | 'library' | 'smart-blocked';
    id: string;
    name: string;
  } | null>(null);
  const externalDragTargetRef = useRef(externalDragTarget);
  externalDragTargetRef.current = externalDragTarget;
  const [isImportingFiles, setIsImportingFiles] = useState<boolean>(false);
  const [importProgress, setImportProgress] = useState<{ current: number; total: number; statusText?: string; phase?: 'scanning' | 'importing' } | null>(null);

  const handleStartImporting = useCallback((statusText?: string) => {
    
    flushSync(() => {
      setIsImportingFiles(true);
      setImportProgress({ current: 0, total: 0, statusText: statusText || 'Scanning folder & audio files...', phase: 'scanning' });
    });
  }, []);

  useEffect(() => {
    // For non-Tauri browser environments, fall back to loading from IndexedDB
    if (!isTauri()) {
      let disposed = false;
      void getAllPlaybackMetadata().then((stored) => {
        if (!disposed && stored && stored.size > 0) {
          setPlaybackMeta(stored);
        }
      }).catch(() => {});
      return () => {
        disposed = true;
      };
    }
  }, []);

  useEffect(() => {
    // CRITICAL: NEVER overwrite database before restoreTracks has finished!
    if (!hasRestoredTracksRef.current) return;
    // On Tauri desktop, SQLite is the authoritative database and is updated incrementally
    // via dbSaveTracksBatch / dbDeleteTracks / dbUpdateTrackRating. Avoid synchronous
    // JSON.stringify + localStorage.setItem of the entire library on every track mutation.
    if (isTauri()) return;

    const userTracksOnly = tracks.filter(t =>
      !t.id.startsWith('demo_') && 
      !t.id.startsWith('sample_') &&
      !(t.audioUrl && t.audioUrl.startsWith('synth:'))
    );

    // If tracks is empty, allow saving empty user library if we have already completed startup restore
    if (userTracksOnly.length === 0 && !hasRestoredTracksRef.current) return;

    const timer = setTimeout(() => {
      try {
        const lightweightTracks = userTracksOnly.map(t => {
          const { file, ...rest } = t;
          let coverUrl = rest.coverUrl;
          if (coverUrl && (coverUrl.startsWith('data:') || coverUrl.startsWith('blob:'))) {
            coverUrl = undefined;
          }
          let audioUrl = rest.audioUrl;
          if (audioUrl && audioUrl.startsWith('blob:')) {
            audioUrl = '';
          }
          return { ...rest, coverUrl, audioUrl };
        });

        try {
          localStorage.setItem('classitunes_tracks', JSON.stringify(lightweightTracks));
        } catch (e) {
          console.warn('LocalStorage snapshot write skipped', e);
        }
        // In browser mode without Tauri, IndexedDB holds the authoritative full library snapshot
        saveTracksMetadata(userTracksOnly);
      } catch (e) {
        console.warn('Failed to save tracks to localStorage/IndexedDB', e);
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [tracks]);

  useEffect(() => {
    if (playbackMeta.size === 0 || dirtyPlaybackMetaIdsRef.current.size === 0) return;
    const timer = setTimeout(() => {
      const dirtyIds = Array.from(dirtyPlaybackMetaIdsRef.current);
      dirtyPlaybackMetaIdsRef.current.clear();
      dirtyIds.forEach((trackId) => {
        const meta = playbackMeta.get(trackId);
        if (meta && (meta.playCount !== undefined || meta.lastPlayed !== undefined)) {
          const playCount = typeof meta.playCount === 'number' ? meta.playCount : 0;
          const lastPlayed = meta.lastPlayed instanceof Date
            ? meta.lastPlayed.toISOString()
            : (meta.lastPlayed && typeof meta.lastPlayed === 'string' ? new Date(meta.lastPlayed).toISOString() : null);
          void savePlaybackMetadata(trackId, { playCount, lastPlayed });
        }
      });
    }, 120);
    return () => clearTimeout(timer);
  }, [playbackMeta]);

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        localStorage.setItem('classitunes_playlists', JSON.stringify(playlists));
      } catch (e) {
        console.warn('Failed to save playlists to localStorage', e);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [playlists]);

  useEffect(() => {
    try {
      localStorage.setItem('classitunes_selected_playlist_id', selectedPlaylistId);
    } catch (e) {
      console.warn('LocalStorage selectedPlaylistId write error', e);
    }
  }, [selectedPlaylistId]);

  // Apply playback processing settings to the audio engine immediately.
  useEffect(() => {
    audioEngine.setNormalizationEnabled(appSettings.audioNormalization);
  }, [appSettings.audioNormalization]);

  // Restore persisted 10-band Equalizer state on startup
  useEffect(() => {
    try {
      const raw = localStorage.getItem('classitunes_eq_state');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.isEnabled && parsed.bands) {
          audioEngine.setEQPreset(parsed.bands);
        }
      }
    } catch {}
  }, []);

  useEffect(() => {
    audioEngine.setAudioGain(Boolean(appSettings.audioGainEnabled), appSettings.audioGainDb ?? 3);
  }, [appSettings.audioGainEnabled, appSettings.audioGainDb]);

  // Keep the computer awake only while music is actively playing (and the option is enabled).
  useEffect(() => {
    void setPlaybackSleepInhibit(Boolean(appSettings.keepAwakeDuringPlayback && isPlaying));
  }, [appSettings.keepAwakeDuringPlayback, isPlaying]);

  useEffect(() => {
    return () => { void setPlaybackSleepInhibit(false); };
  }, []);

  const handleSelectionChange = useCallback((ids: string[]) => {
    setSelectedTrackIds(ids);
  }, []);

  // Audio Playback Handlers
  const mergedTracksRef = useRef(mergedTracks);
  useEffect(() => {
    mergedTracksRef.current = mergedTracks;
  }, [mergedTracks]);

  const playTrack = useCallback((track: Track, queue?: Track[]) => {
    // Delegate unprepared Audio CD tracks (e.g., Next/Prev/auto-advance) to on-demand CD extraction
    if (track.id.startsWith('cd-') && !track.filePath && cdPlaySessionRef.current && handlePlayCdTrackRef.current) {
      const session = cdPlaySessionRef.current;
      const cdTarget = session.allTracksMeta.find(
        (t) => `cd-${session.drive.discId}-${t.trackNumber}` === track.id
      );
      if (cdTarget) {
        void handlePlayCdTrackRef.current(
          session.drive,
          cdTarget.trackNumber,
          {
            title: cdTarget.title,
            artist: cdTarget.artist,
            album: cdTarget.album || track.album || 'Audio CD',
            genre: cdTarget.genre || track.genre || 'Audio CD',
            year: cdTarget.year ?? track.year,
            coverUrl: cdTarget.coverUrl ?? track.coverUrl,
          },
          session.allTracksMeta
        );
        return;
      }
    }

    const viewKey = selectedPlaylistIdRef.current;
    const currentViewMissing = missingTrackIdsByViewRef.current[viewKey];
    if (currentViewMissing?.has(track.id)) {
      const pool = (queue && queue.length > 0) ? queue : activePlaybackPoolRef.current;
      const startIdx = pool.findIndex(t => t.id === track.id);
      let nextPlayable: Track | undefined;
      if (startIdx !== -1) {
        for (let offset = 1; offset < pool.length; offset++) {
          const candidate = pool[(startIdx + offset) % pool.length];
          if (!currentViewMissing.has(candidate.id)) {
            nextPlayable = candidate;
            break;
          }
        }
      } else {
        nextPlayable = pool.find(t => !currentViewMissing.has(t.id));
      }
      if (!nextPlayable) return;
      track = nextPlayable;
    }

    if (queue && queue.length > 0) {
      setActiveQueue(queue);
      setAlbumPlayQueue(queue);
    }
    // 0. Instantly resolve cover artwork from memory cache or sibling tracks from same album
    const albumKey = getAlbumArtworkCacheKey(track.album, track.albumArtist, track.artist);
    let cachedArt = track.coverUrl || getCachedArtwork(track.id) || (albumKey ? getCachedArtwork(albumKey) : undefined);
    
    // Check if another loaded track from the same artist + album has a valid coverUrl
    if (!cachedArt && albumKey) {
      // Search current mergedTracks (base + playbackMeta) for sibling artwork without invalidating playTrack identity
      const sibling = mergedTracksRef.current.find(
        t => getAlbumArtworkCacheKey(t.album, t.albumArtist, t.artist) === albumKey && t.coverUrl
      );
      if (sibling?.coverUrl) {
        cachedArt = sibling.coverUrl;
        setCachedArtwork(albumKey, cachedArt);
      }
    }

    const immediateTrack = cachedArt && !track.coverUrl ? { ...track, coverUrl: cachedArt } : track;

    // 1. Immediately set active playing track and initiate audio
    setCurrentTrack(immediateTrack);
    setIsPlaying(true);
    if (track.audioUrl || track.filePath) {
      if (isTauri() && track.filePath) {
        batchStatFiles([track.filePath]).then((stats) => {
          if (stats.length > 0 && !stats[0].exists) {
            const activeViewKey = selectedPlaylistIdRef.current;
            setMissingTrackIdsByView(prev => {
              const existing = prev[activeViewKey];
              if (existing?.has(track.id)) return prev;
              const nextSet = new Set(existing || []);
              nextSet.add(track.id);
              return { ...prev, [activeViewKey]: nextSet };
            });
            // Skip to the next playable track in the pool
            const pool = (queue && queue.length > 0) ? queue : activePlaybackPoolRef.current;
            const startIdx = pool.findIndex(t => t.id === track.id);
            const viewMissing = missingTrackIdsByViewRef.current[activeViewKey];
            if (startIdx !== -1) {
              for (let offset = 1; offset < pool.length; offset++) {
                const candidate = pool[(startIdx + offset) % pool.length];
                if (candidate.id !== track.id && !viewMissing?.has(candidate.id)) {
                  playTrackRef.current(candidate, queue);
                  return;
                }
              }
            }
            setIsPlaying(false);
            return;
          }
          void audioEngine.playTrack(track.audioUrl || '', track.replayGainDb, track.filePath, { sizeBytes: track.sizeBytes });
        }).catch(() => {
          void audioEngine.playTrack(track.audioUrl || '', track.replayGainDb, track.filePath, { sizeBytes: track.sizeBytes });
        });
      } else {
        void audioEngine.playTrack(track.audioUrl || '', track.replayGainDb, track.filePath, { sizeBytes: track.sizeBytes });
      }
    }

    // 2. Hydrate artwork & audio URL on-demand immediately (critical for 1st song on launch)
    if (!track.id.startsWith('demo_') && !track.id.startsWith('sample_')) {
      hydrateTrackMedia(immediateTrack).then((hydrated) => {
        if (hydrated) {
          // Guarantee currentTrack gets artwork even if it just started
          setCurrentTrack(prev => {
            if (!prev || prev.id === track.id) {
              return {
                ...track,
                ...prev,
                coverUrl: hydrated.coverUrl || prev?.coverUrl || immediateTrack.coverUrl,
                audioUrl: hydrated.audioUrl || prev?.audioUrl || track.audioUrl,
              };
            }
            return prev;
          });

          // If audio URL and filePath were both missing initially and resolved via hydration, start playback now
          if (hydrated.audioUrl && !track.audioUrl && !track.filePath) {
            void audioEngine.playTrack(hydrated.audioUrl, track.replayGainDb, track.filePath, { sizeBytes: track.sizeBytes });
          }

          // Cache resolved artwork globally and write into playbackMeta (not base tracks)
          if (hydrated.coverUrl) {
            setCachedArtwork(track.id, hydrated.coverUrl);
            if (albumKey) setCachedArtwork(albumKey, hydrated.coverUrl);
            setPlaybackMeta(prev => {
              const next = new Map(prev);
              const existing: Partial<Track> = next.get(track.id) || {};
              next.set(track.id, {
                ...existing,
                coverUrl: hydrated.coverUrl || existing.coverUrl,
                audioUrl: hydrated.audioUrl || existing.audioUrl || track.audioUrl,
              });
              return next;
            });
          } else if (hydrated.audioUrl && hydrated.audioUrl !== track.audioUrl) {
            setPlaybackMeta(prev => {
              const next = new Map(prev);
              const existing: Partial<Track> = next.get(track.id) || {};
              next.set(track.id, { ...existing, audioUrl: hydrated.audioUrl });
              return next;
            });
          }
        }
      }).catch((err) => {
        console.warn('Failed to hydrate track media on play:', err);
      });
    }

    // 3. Update Play Count — write to playbackMeta only (does not invalidate filteredTracks/albums)
    dirtyPlaybackMetaIdsRef.current.add(track.id);
    setPlaybackMeta(prev => {
      const next = new Map(prev);
      const existing: Partial<Track> = next.get(track.id) || {};
      next.set(track.id, {
        ...existing,
        playCount: (existing.playCount ?? track.playCount ?? 0) + 1,
        lastPlayed: new Date(),
      });
      return next;
    });
  }, []);

  const togglePlay = () => {
    // Strict iTunes behavior:
    // 1. If playing -> pause.
    if (isPlaying && currentTrack) {
      audioEngine.pause();
      setIsPlaying(false);
      return;
    }

    // 2. If paused -> if a *different* track is explicitly highlighted in the active view, play it;
    //    otherwise resume the paused track.
    if (currentTrack && !isPlaying) {
      if (selectedAudioCd && selectedAudioCd.tracks.length > 0) {
        if (cdSelectedTrackNumsRef.current.length > 0) {
          const selSet = new Set(cdSelectedTrackNumsRef.current);
          const highlightedCd = selectedAudioCd.tracks.find((t) => selSet.has(t.trackNumber));
          const highlightedId = highlightedCd ? `cd-${selectedAudioCd.discId}-${highlightedCd.trackNumber}` : null;
          if (highlightedId && highlightedId !== currentTrack.id) {
            setCdPlayFirstTrigger(n => n + 1);
            return;
          }
        }
      } else if (!selectedDevice && !isBurnViewOpen && selectedTrackIds.length > 0) {
        const activeList =
          viewMode === 'list' && listSortedTracksRef.current.length > 0
            ? listSortedTracksRef.current
            : filteredTracks;
        const selSet = new Set(selectedTrackIds);
        const highlighted = activeList.find((t) => selSet.has(t.id));
        if (highlighted && highlighted.id !== currentTrack.id) {
          playTrack(highlighted, activeList);
          return;
        }
      }

      audioEngine.resume();
      setIsPlaying(true);
      return;
    }

    // 3. Stopped (!currentTrack) -> start from highlighted track if one is selected,
    //    otherwise start from the very first track at the top of the current view sequentially down.
    if (selectedAudioCd && selectedAudioCd.tracks.length > 0) {
      setCdPlayFirstTrigger(n => n + 1);
      return;
    }
    if (selectedDevice) {
      if (selectedDeviceTracks.length > 0) {
        playTrack(selectedDeviceTracks[0], selectedDeviceTracks);
      }
      return;
    }
    const activeList =
      viewMode === 'list' && listSortedTracksRef.current.length > 0
        ? listSortedTracksRef.current
        : filteredTracks;
    if (activeList.length > 0) {
      if (selectedTrackIds.length > 0) {
        const selSet = new Set(selectedTrackIds);
        const highlighted = activeList.find((t) => selSet.has(t.id));
        if (highlighted) {
          playTrack(highlighted, activeList);
          return;
        }
      }
      playTrack(activeList[0], activeList);
      return;
    }
    if (tracks.length > 0) {
      playTrack(tracks[0], tracks);
    }
  };

  // Filtered Tracks based on Sidebar Selection and Search.
  // Depends on the BASE `tracks` array (not mergedTracks) so playback mutations (playCount,
  // coverUrl via playbackMeta) do NOT cause a recompute. The display layer merges playbackMeta.
  const filteredTracks = useMemo(() => {
    let list = [...tracks];

    // Filter by Playlist / System Library
    const activePlaylist = playlists.find(p => p.id === selectedPlaylistId);
    if (activePlaylist) {
      if (activePlaylist.isFolder) {
        // Collect all track IDs in this folder and any nested subfolders
        const trackIdSet = new Set<string>();
        const collectFolderTrackIds = (fId: string) => {
          const children = playlists.filter(p => p.parentId === fId);
          for (const ch of children) {
            if (ch.isFolder) {
              collectFolderTrackIds(ch.id);
            } else if (ch.isSmart) {
              evaluateSmartPlaylist(ch, tracks).forEach(t => trackIdSet.add(t.id));
            } else {
              ch.trackIds.forEach(id => trackIdSet.add(id));
            }
          }
        };
        collectFolderTrackIds(activePlaylist.id);
        list = list.filter(t => trackIdSet.has(t.id));
      } else if (activePlaylist.isSmart) {
        // If playbackMeta exists, evaluate smart playlist against display tracks to reflect live lastPlayed/playCount/rating
        const displayList = playbackMeta.size > 0 ? list.map(t => getDisplayTrack(t)) : list;
        list = evaluateSmartPlaylist(activePlaylist, displayList);
      } else if (activePlaylist.systemType === 'all') {
        // All music
      } else if (activePlaylist.systemType === 'recently_added') {
        list = [...list].sort((a, b) => {
          const tA = typeof a.dateAdded === 'number' ? a.dateAdded : Date.parse(a.dateAdded || '');
          const tB = typeof b.dateAdded === 'number' ? b.dateAdded : Date.parse(b.dateAdded || '');
          return tB - tA;
        });
      } else if (activePlaylist.systemType === 'top_rated') {
        // Use mergedTracks so rating updates are reflected without base track mutation
        const mergedMap: Map<string, Track> | null = playbackMeta.size > 0 ? new Map<string, Track>(list.map(t => [t.id, getDisplayTrack(t)])) : null;
        list = list.filter(t => (mergedMap ? (mergedMap.get(t.id)?.rating ?? t.rating) : t.rating) >= 4);
      } else if (activePlaylist.systemType === 'party_shuffle') {
        // Shuffled party mix
        const shuffled = [...list];
        let seed = partyShuffleSeed;
        for (let i = shuffled.length - 1; i > 0; i--) {
          seed = (seed * 9301 + 49297) % 233280;
          const j = Math.floor((seed / 233280) * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        list = shuffled;
      } else {
        // Custom Playlist (O(1) Set lookup)
        const idSet = new Set(activePlaylist.trackIds);
        list = list.filter(t => idSet.has(t.id));
      }
    }

    // Search Query (lazily cached in WeakMap per Track + deferred input)
    // Uses multi-word token matching while preserving normalizeSearchText (accents/tildes/diacritics).
    if (deferredSearchQuery.trim()) {
      const q = normalizeSearchText(deferredSearchQuery);
      const terms = q.split(/\s+/).filter(Boolean);
      if (terms.length > 0) {
        const cache = searchIndexCacheRef.current;
        list = list.filter(t => {
          let key = cache.get(t);
          if (key === undefined) {
            key = normalizeSearchText([
              t.title, t.artist, t.album, t.genre, t.composer, t.albumArtist, t.publisher, t.comments,
              t.year, t.trackNumber, t.discNumber, t.format, t.bpm, t.mediaKind, t.bitrate, t.sampleRate
            ].filter(Boolean).join(' '));
            cache.set(t, key);
          }
          for (let i = 0; i < terms.length; i++) {
            if (!key.includes(terms[i])) return false;
          }
          return true;
        });
      }
    }

    // iTunes-style Duplicate / Exact Duplicate filter (O(N) count pass, zero cost when off)
    if (duplicateViewMode !== 'off') {
      const dupKeyOf = (t: Track): string => {
        const title = (t.title || '').trim().toLowerCase();
        if (!title) return '';
        const artist = (t.artist || '').trim().toLowerCase();
        if (duplicateViewMode === 'exact') {
          const album = (t.album || '').trim().toLowerCase();
          return `${title}|#|${artist}|#|${album}`;
        }
        return `${title}|#|${artist}`;
      };

      const counts = new Map<string, number>();
      for (let i = 0; i < list.length; i++) {
        const k = dupKeyOf(list[i]);
        if (k) counts.set(k, (counts.get(k) || 0) + 1);
      }
      list = list.filter(t => {
        const k = dupKeyOf(t);
        return Boolean(k && (counts.get(k) || 0) >= 2);
      });
    }

    return list;
  }, [tracks, playlists, selectedPlaylistId, deferredSearchQuery, partyShuffleSeed, duplicateViewMode]);

// Fast 64-bit deterministic string hash used for unique, collision-resistant album keys
function hashString(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c64e6d;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

  // When leaving Album Grid View, proactively trim off-screen artwork blobs to free GPU/heap memory
  useEffect(() => {
    if (viewMode === 'list') {
      trimArtworkBlobs(0);
    }
  }, [viewMode]);

  // Derived Albums for Album Grid View
  // Consolidation rule: tracks consolidate into the same album ONLY if all four attributes match:
  // (1) Album Artist, (2) Album Name, (3) Year, (4) Album Cover.
  // If any of these differ, they are treated as distinct albums.
  // NOTE: defined here (before refs) so albumsRef can reference it without use-before-declaration
  const albums = useMemo(() => {
    if (viewMode !== 'grid') {
      return [];
    }
    const albumMap = new Map<string, Album>();

    filteredTracks.forEach(t => {
      const albumArtist = (t.albumArtist || t.artist || 'Unknown Artist').trim();
      const albumName = (t.album || 'Unknown Album').trim();
      const year = t.year != null && !isNaN(t.year) && t.year > 0 ? String(t.year).trim() : '';
      const rawCover = t.coverUrl ? (resolveNativeCoverUrlSync(t.coverUrl) || t.coverUrl) : (getCachedArtwork(t.id) || '');
      const trimmedCover = rawCover.trim();
      const coverKey = trimmedCover.length > 256 ? `${trimmedCover.slice(0, 128)}_${trimmedCover.length}_${hashString(trimmedCover)}` : trimmedCover;
      const key = `${albumArtist.toLowerCase()}|#|${albumName.toLowerCase()}|#|${year}|#|${coverKey}`;

      if (!albumMap.has(key)) {
        albumMap.set(key, {
          id: `album_${hashString(key)}`,
          name: albumName,
          artist: albumArtist,
          year: t.year && t.year > 0 ? t.year : undefined,
          coverUrl: trimmedCover || undefined,
          tracks: [t],
        });
      } else {
        const existing = albumMap.get(key)!;
        existing.tracks.push(t);
        if (!existing.coverUrl && trimmedCover) {
          existing.coverUrl = trimmedCover;
        }
        if (!existing.year && t.year && t.year > 0) {
          existing.year = t.year;
        }
      }
    });

    // Resolve final album artist & sort tracks properly by disc/track number
    albumMap.forEach((album) => {
      const trackArtists = new Set(album.tracks.map(t => (t.artist || '').trim()).filter(Boolean));
      const albumArtists = new Set(album.tracks.map(t => (t.albumArtist || '').trim()).filter(Boolean));

      if (albumArtists.size === 1 && albumArtists.values().next().value) {
        album.artist = albumArtists.values().next().value!;
      } else if (trackArtists.size > 1 && albumArtists.size === 0) {
        album.artist = 'Various Artists';
      } else if (trackArtists.size === 1) {
        album.artist = trackArtists.values().next().value!;
      }

      // Sort tracks within the album by Disc Number then Track Number
      album.tracks.sort((a, b) => {
        const discA = a.discNumber || 1;
        const discB = b.discNumber || 1;
        if (discA !== discB) return discA - discB;

        const trackA = a.trackNumber ?? 9999;
        const trackB = b.trackNumber ?? 9999;
        if (trackA !== trackB) return trackA - trackB;

        return (a.title || '').localeCompare(b.title || '', undefined, { numeric: true, sensitivity: 'base' });
      });
    });

    return sortAlbumsList(Array.from(albumMap.values()), albumSortField);
  }, [filteredTracks, albumSortField, viewMode]);

  // Determine active playback pool based on view mode and active queue.
  // Uses filteredTracks directly so playbackMeta updates on play/rate never rebuild the pool array.
  const activePlaybackPool = useMemo(() => {
    if (viewMode === 'grid' && albumPlayQueue && albumPlayQueue.length > 0) {
      return albumPlayQueue;
    }
    if (activeQueue && activeQueue.length > 0 && currentTrack && activeQueue.some(t => t.id === currentTrack.id)) {
      return activeQueue;
    }
    return filteredTracks.length > 0 ? filteredTracks : mergedTracks;
  }, [viewMode, albumPlayQueue, activeQueue, currentTrack, filteredTracks, mergedTracks]);

  // Next/Prev logic
  const handleNextTrack = useCallback(() => {
    const activePool = activePlaybackPool;
    if (activePool.length === 0) return;
    
    if (!currentTrack) {
      playTrack(activePool[0]);
      return;
    }

    if (isShuffle) {
      const randomIndex = Math.floor(Math.random() * activePool.length);
      playTrack(activePool[randomIndex]);
      return;
    }

    const currentIndex = activePool.findIndex(t => t.id === currentTrack.id);
    if (currentIndex === -1) {
      playTrack(activePool[0]);
      return;
    }

    if (currentIndex < activePool.length - 1) {
      playTrack(activePool[currentIndex + 1]);
      return;
    }

    // At last track of current pool — in Albums view advance to the next album
    if (viewMode === 'grid' && albumPlayQueue) {
      const albumName = (currentTrack.album || '').trim().toLowerCase();
      const albumIdx = albums.findIndex(a => a.tracks.some(t => t.id === currentTrack.id) || (albumName && a.name.trim().toLowerCase() === albumName));
      if (albumIdx !== -1) {
        const nextIdx = albumIdx < albums.length - 1 ? albumIdx + 1 : 0;
        const nextAlbum = albums[nextIdx];
        if (nextAlbum.tracks.length > 0) {
          playTrack(nextAlbum.tracks[0], nextAlbum.tracks);
          return;
        }
      }
    }
    // Default: wrap to beginning of current pool
    playTrack(activePool[0]);
  }, [activePlaybackPool, currentTrack, isShuffle, playTrack, viewMode, albumPlayQueue, albums]);

  const getCrossfadeTarget = useCallback((): Track | null => {
    const activePool = activePlaybackPool;
    if (!currentTrack || activePool.length < 2) return null;
    if (repeatMode === 'one') return null;

    if (isShuffle) {
      const candidates = activePool.filter(t => t.id !== currentTrack.id);
      return candidates.length ? candidates[Math.floor(Math.random() * candidates.length)] : null;
    }

    const currentIndex = activePool.findIndex(t => t.id === currentTrack.id);
    if (currentIndex >= 0 && currentIndex < activePool.length - 1) return activePool[currentIndex + 1];
    if (repeatMode === 'all') return activePool[0];
    return null;
  }, [activePlaybackPool, currentTrack, isShuffle, repeatMode]);

  const startCrossfade = useCallback(async (target: Track) => {
    const existingMeta = playbackMetaRef.current.get(target.id);
    const nextPlayCount = ((existingMeta?.playCount ?? target.playCount) || 0) + 1;
    const nextLastPlayed = new Date();
    setCurrentTrack({ ...target, ...existingMeta, playCount: nextPlayCount, lastPlayed: nextLastPlayed });
    dirtyPlaybackMetaIdsRef.current.add(target.id);
    setPlaybackMeta(prev => {
      const next = new Map(prev);
      const existing = next.get(target.id) || {};
      next.set(target.id, { ...existing, playCount: nextPlayCount, lastPlayed: nextLastPlayed });
      return next;
    });
    await audioEngine.crossfadeTo(target.audioUrl, appSettings.crossfadeSeconds, target.replayGainDb, target.filePath);
    window.setTimeout(() => { crossfadeTriggeredRef.current = false; }, Math.max(500, appSettings.crossfadeSeconds * 1000 + 250));
  }, [appSettings.crossfadeSeconds]);

  const handlePrevTrack = useCallback(() => {
    const activePool = activePlaybackPool;
    if (activePool.length === 0) return;
    if (!currentTrack) {
      playTrack(activePool[0]);
      return;
    }

    const currentIndex = activePool.findIndex(t => t.id === currentTrack.id);
    if (currentIndex <= 0) {
      playTrack(activePool[activePool.length - 1]);
    } else {
      playTrack(activePool[currentIndex - 1]);
    }
  }, [activePlaybackPool, currentTrack, playTrack]);

  // Stable references to prevent constant tear-down/re-binding of audio event listeners
  const repeatModeRef = useRef(repeatMode);
  const currentTrackRef = useRef(currentTrack);
  const isShuffleRef = useRef(isShuffle);
  const activePlaybackPoolRef = useRef(activePlaybackPool);
  const playTrackRef = useRef(playTrack);
  const handleNextTrackRef = useRef(handleNextTrack);
  const handlePrevTrackRef = useRef(handlePrevTrack);
  const togglePlayRef = useRef(togglePlay);
  const crossfadeTriggeredRef = useRef(false);
  // Albums-view next-album progression refs
  const albumsRef = useRef<Album[]>(albums);
  const albumPlayQueueRef = useRef<Track[] | null>(albumPlayQueue);
  const viewModeRef = useRef<ViewMode>(viewMode);

  useEffect(() => {
    repeatModeRef.current = repeatMode;
    currentTrackRef.current = currentTrack;
    isShuffleRef.current = isShuffle;
    activePlaybackPoolRef.current = activePlaybackPool;
    playTrackRef.current = playTrack;
    handleNextTrackRef.current = handleNextTrack;
    handlePrevTrackRef.current = handlePrevTrack;
    togglePlayRef.current = togglePlay;
    albumsRef.current = albums;
    albumPlayQueueRef.current = albumPlayQueue;
    viewModeRef.current = viewMode;
    if (!currentTrack) crossfadeTriggeredRef.current = false;
  });

  // System Media Controls (MediaSession API) Sync
  useEffect(() => {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      if (currentTrack) {
        const cover = currentTrack.coverUrl;
        navigator.mediaSession.metadata = new MediaMetadata({
          title: currentTrack.title || 'Now Playing',
          artist: currentTrack.artist || 'ClassiPlayer',
          album: currentTrack.album || 'Library',
          artwork: cover && !cover.startsWith('data:image/svg')
            ? [{ src: cover, sizes: '512x512', type: 'image/png' }]
            : [{ src: '/icon.svg', sizes: '512x512', type: 'image/svg+xml' }],
        });
      }
    }
    // Synchronize Windows Taskbar Thumbnail Toolbar
    updateTaskbarThumbnailToolbar(isPlaying);
  }, [isPlaying, currentTrack]);

  // Windows Taskbar Thumbnail Toolbar Action Listeners (VLC style)
  useEffect(() => {
    if (!isTauri()) return;
    let unlistenPlayPause: (() => void) | null = null;
    let unlistenPrev: (() => void) | null = null;
    let unlistenNext: (() => void) | null = null;

    import('@tauri-apps/api/event').then(({ listen }) => {
      listen('taskbar-play-pause', () => {
        togglePlayRef.current();
      }).then(un => { unlistenPlayPause = un; });

      listen('taskbar-prev', () => {
        handlePrevTrackRef.current();
      }).then(un => { unlistenPrev = un; });

      listen('taskbar-next', () => {
        handleNextTrackRef.current();
      }).then(un => { unlistenNext = un; });
    }).catch(err => {
      console.warn('Failed to bind taskbar thumbnail listeners:', err);
    });

    return () => {
      if (unlistenPlayPause) unlistenPlayPause();
      if (unlistenPrev) unlistenPrev();
      if (unlistenNext) unlistenNext();
    };
  }, []);

  // Synchronize actual audio duration whenever loaded in AudioEngine
  useEffect(() => {
    const unsub = audioEngine.onLoadedMetadata(() => {
      const liveDuration = audioEngine.getDuration();
      if (liveDuration && isFinite(liveDuration) && liveDuration > 0 && currentTrack) {
        const roundedDur = Math.round(liveDuration * 100) / 100;
        if (!currentTrack.duration || Math.abs(currentTrack.duration - roundedDur) > 0.5) {
          setCurrentTrack(prev => (prev && prev.id === currentTrack.id ? { ...prev, duration: roundedDur } : prev));
          setTracks(prev => prev.map(t => (t.id === currentTrack.id ? { ...t, duration: roundedDur } : t)));
        }
      }
    });
    return unsub;
  }, [currentTrack]);

  // Background resolver for tracks that have 0:00 duration before playback
  const isResolvingDurationsRef = useRef<boolean>(false);
  useEffect(() => {
    if (isResolvingDurationsRef.current) return;
    // Consider any track with duration <= 1.0 as unmeasured/corrupted (no real song is <= 1 second)
    const unmeasured = tracks.filter(t => (!t.duration || t.duration <= 1.0) && (t.audioUrl || (t as any).filePath));
    if (unmeasured.length === 0) return;

    isResolvingDurationsRef.current = true;
    let cancelled = false;

    const resolveAll = async () => {
      // First pass: instantly resolve any tracks that have sizeBytes and bitrate
      const quickResolutions = new Map<string, number>();
      for (const t of unmeasured) {
        if (t.sizeBytes && t.bitrate) {
          const est = (t.sizeBytes * 8) / (t.bitrate * 1000);
          if (est > 0 && isFinite(est)) {
            quickResolutions.set(t.id, Math.round(est * 100) / 100);
          }
        }
      }

      if (quickResolutions.size > 0 && !cancelled) {
        setTracks(prev => prev.map(t => {
          const d = quickResolutions.get(t.id);
          return d ? { ...t, duration: d } : t;
        }));
        if (isTauri()) {
          const batchArray = Array.from(quickResolutions.entries()) as Array<[string, number]>;
          void dbUpdateTracksDurationBatch(batchArray);
        }
      }

      // Second pass: for any remaining without duration, probe via getAudioDuration in batches of 20
      const remaining = unmeasured.filter(t => !quickResolutions.has(t.id));
      const pendingBatch = new Map<string, number>();

      const commitBatch = () => {
        if (pendingBatch.size === 0) return;
        const updates = new Map(pendingBatch);
        pendingBatch.clear();
        setTracks(prev => prev.map(t => {
          const d = updates.get(t.id);
          return d ? { ...t, duration: d } : t;
        }));
        if (isTauri()) {
          const batchArray = Array.from(updates.entries()) as Array<[string, number]>;
          void dbUpdateTracksDurationBatch(batchArray);
        }
      };

      for (let i = 0; i < remaining.length; i++) {
        if (cancelled) break;
        const track = remaining[i];
        let resolved = 0;
        if (track.audioUrl) {
          resolved = await getAudioDuration(track.audioUrl);
        }
        if (resolved > 0 && !cancelled) {
          pendingBatch.set(track.id, Math.round(resolved * 100) / 100);
          if (pendingBatch.size >= 20 || i === remaining.length - 1) {
            commitBatch();
          }
        }
        await new Promise(r => setTimeout(r, 40));
      }
      commitBatch();
      isResolvingDurationsRef.current = false;
    };

    const timer = setTimeout(resolveAll, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      isResolvingDurationsRef.current = false;
    };
  }, [tracks.length]);

  // MediaSession Position State & Action Handlers
  useEffect(() => {
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', () => {
          audioEngine.resume();
          setIsPlaying(true);
        });
        navigator.mediaSession.setActionHandler('pause', () => {
          audioEngine.pause();
          setIsPlaying(false);
        });
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          handlePrevTrackRef.current();
        });
        navigator.mediaSession.setActionHandler('nexttrack', () => {
          handleNextTrackRef.current();
        });
        navigator.mediaSession.setActionHandler('stop', () => {
          audioEngine.pause();
          setIsPlaying(false);
        });
        navigator.mediaSession.setActionHandler('seekto', (details) => {
          if (details.seekTime !== undefined && details.seekTime !== null) {
            audioEngine.seek(details.seekTime);
          }
        });
      } catch (e) {}
    }

    const unsubTime = audioEngine.onTimeUpdate(() => {
      const duration = audioEngine.getDuration();
      const position = audioEngine.getCurrentTime();

      // Crossfade must be triggered BEFORE the native `ended` event.
      if (appSettings.crossfadeEnabled && duration > 0 && currentTrackRef.current && !crossfadeTriggeredRef.current) {
        const fadeWindow = Math.max(0.25, Math.min(appSettings.crossfadeSeconds, duration * 0.5));
        if (duration - position <= fadeWindow) {
          const activePool = activePlaybackPoolRef.current;
          const track = currentTrackRef.current;
          let target: Track | null = null;
          if (repeatModeRef.current !== 'one' && activePool.length > 1) {
            if (isShuffleRef.current) {
              const candidates = activePool.filter(t => t.id !== track.id);
              target = candidates.length ? candidates[Math.floor(Math.random() * candidates.length)] : null;
            } else {
              const index = activePool.findIndex(t => t.id === track.id);
              if (index >= 0 && index < activePool.length - 1) {
                target = activePool[index + 1];
              } else {
                // At last track — in Albums view advance to next album for crossfade
                if (viewModeRef.current === 'grid' && albumPlayQueueRef.current) {
                  const albumName = (track.album || '').trim().toLowerCase();
                  const allAlbums = albumsRef.current;
                  const albumIdx = allAlbums.findIndex(a => a.tracks.some(t => t.id === track.id) || (albumName && a.name.trim().toLowerCase() === albumName));
                  if (albumIdx !== -1 && albumIdx < allAlbums.length - 1) {
                    const nextAlbum = allAlbums[albumIdx + 1];
                    setAlbumPlayQueue(nextAlbum.tracks);
                    target = nextAlbum.tracks[0];
                  } else if (repeatModeRef.current === 'all' && allAlbums.length > 0) {
                    const firstAlbum = allAlbums[0];
                    setAlbumPlayQueue(firstAlbum.tracks);
                    target = firstAlbum.tracks[0];
                  }
                } else if (repeatModeRef.current === 'all') {
                  target = activePool[0];
                }
              }
            }
          }
          if (target) {
            crossfadeTriggeredRef.current = true;
            startCrossfade(target).catch(err => {
              console.warn('Crossfade failed; falling back to normal track advance:', err);
              crossfadeTriggeredRef.current = false;
              handleNextTrackRef.current();
            });
          }
        }
      }

      if ('mediaSession' in navigator && currentTrackRef.current) {
        try {
          if (duration && !isNaN(duration) && duration > 0) {
            navigator.mediaSession.setPositionState({ duration, playbackRate: 1.0, position: Math.min(position, duration) });
          }
        } catch (e) {}
      }
    });

    return () => {
      unsubTime();
    };
  }, [appSettings.crossfadeEnabled, appSettings.crossfadeSeconds, startCrossfade]);

  // Handle Track Ended Event
  useEffect(() => {
    const unsub = audioEngine.onEnded(() => {
      const currentTrack = currentTrackRef.current;
      const repeatMode = repeatModeRef.current;
      const isShuffle = isShuffleRef.current;
      const activePool = activePlaybackPoolRef.current;
      const playTrack = playTrackRef.current;

      if (repeatMode === 'one' && currentTrack) {
        audioEngine.seek(0);
        audioEngine.resume();
      } else {
        if (activePool.length === 0) return;
        if (!currentTrack) {
          playTrack(activePool[0]);
          return;
        }

        if (isShuffle) {
          const randomIndex = Math.floor(Math.random() * activePool.length);
          playTrack(activePool[randomIndex]);
          return;
        }

        const currentIndex = activePool.findIndex(t => t.id === currentTrack.id);
        if (currentIndex === activePool.length - 1) {
          // Reached the end of the last song in the current pool
          if (viewModeRef.current === 'grid' && albumPlayQueueRef.current) {
            // Albums view: advance to the first track of the next album
            const albumName = (currentTrack.album || '').trim().toLowerCase();
            const allAlbums = albumsRef.current;
            const albumIdx = allAlbums.findIndex(a => a.tracks.some(t => t.id === currentTrack.id) || (albumName && a.name.trim().toLowerCase() === albumName));
            if (albumIdx !== -1) {
              if (albumIdx < allAlbums.length - 1) {
                const nextAlbum = allAlbums[albumIdx + 1];
                playTrack(nextAlbum.tracks[0], nextAlbum.tracks);
                return;
              } else if (repeatMode === 'all' && allAlbums.length > 0) {
                const firstAlbum = allAlbums[0];
                playTrack(firstAlbum.tracks[0], firstAlbum.tracks);
                return;
              } else {
                // Last album, repeat off — stop
                setCurrentTrack(null);
                setIsPlaying(false);
                audioEngine.pause();
                return;
              }
            }
          }
          // Non-albums-view default
          if (repeatMode === 'all') {
            playTrack(activePool[0]);
          } else {
            // Repeat mode is off: stop playing and do not repeat the playlist/library
            setCurrentTrack(null);
            setIsPlaying(false);
            audioEngine.pause();
          }
        } else if (currentIndex === -1) {
          playTrack(activePool[0]);
        } else {
          playTrack(activePool[currentIndex + 1]);
        }
      }
    });

    return () => unsub();
  }, []);

  const handleStopPlayback = useCallback(() => {
    setCurrentTrack(null);
    setIsPlaying(false);
    audioEngine.stop();
  }, []);

  useEffect(() => {
    const handleStopEvent = () => {
      handleStopPlayback();
    };
    window.addEventListener('classitunes:stop-playback', handleStopEvent);
    return () => window.removeEventListener('classitunes:stop-playback', handleStopEvent);
  }, [handleStopPlayback]);

  // Track Counts for Sidebar (memoizes smart-playlist evaluations once per pass so folders never re-evaluate them)
  const trackCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    const existingTrackIds = new Set<string>();
    for (let i = 0; i < tracks.length; i++) {
      existingTrackIds.add(tracks[i].id);
    }
    const smartCache = new Map<string, Track[]>();
    const childrenByParent = new Map<string, Playlist[]>();
    for (const pl of playlists) {
      if (pl.parentId) {
        const arr = childrenByParent.get(pl.parentId);
        if (arr) arr.push(pl);
        else childrenByParent.set(pl.parentId, [pl]);
      }
    }
    const getSmartMatches = (pl: Playlist): Track[] => {
      let cached = smartCache.get(pl.id);
      if (!cached) {
        cached = evaluateSmartPlaylist(pl, tracks);
        smartCache.set(pl.id, cached);
      }
      return cached;
    };
    let topRatedCount: number | null = null;

    playlists.forEach(p => {
      if (p.isFolder) {
        const trackIdSet = new Set<string>();
        const collectFolderTrackIds = (fId: string) => {
          const children = childrenByParent.get(fId);
          if (!children) return;
          for (const ch of children) {
            if (ch.isFolder) {
              collectFolderTrackIds(ch.id);
            } else if (ch.isSmart) {
              getSmartMatches(ch).forEach(t => trackIdSet.add(t.id));
            } else {
              for (const id of ch.trackIds) {
                if (existingTrackIds.has(id)) trackIdSet.add(id);
              }
            }
          }
        };
        collectFolderTrackIds(p.id);
        counts[p.id] = trackIdSet.size;
      } else if (p.isSmart) {
        counts[p.id] = getSmartMatches(p).length;
      } else if (p.systemType === 'all' || p.systemType === 'recently_added' || p.systemType === 'party_shuffle') {
        counts[p.id] = tracks.length;
      } else if (p.systemType === 'top_rated') {
        if (topRatedCount === null) {
          topRatedCount = 0;
          for (let i = 0; i < tracks.length; i++) {
            if (tracks[i].rating >= 4) topRatedCount++;
          }
        }
        counts[p.id] = topRatedCount;
      } else {
        const seen = new Set<string>();
        for (const id of p.trackIds) {
          if (existingTrackIds.has(id)) seen.add(id);
        }
        counts[p.id] = seen.size;
      }
    });
    return counts;
  }, [tracks, playlists]);

  const statusBarTracks = useMemo<Track[]>(() => {
    if (burnModalData) return burnModalData.tracks;
    if (selectedAudioCd) {
      return selectedAudioCd.tracks.map((t) => ({
        id: `cd-${selectedAudioCd.discId}-${t.trackNumber}`,
        title: t.title,
        artist: t.artist,
        album: selectedAudioCd.label,
        genre: 'Audio CD',
        duration: t.durationSecs || 0,
        rating: 0,
        playCount: 0,
        audioUrl: '',
        sizeBytes: Math.round((t.durationSecs || 0) * 176400),
        dateAdded: '',
      }));
    }
    if (selectedDevice) return selectedDeviceTracks;
    return filteredTracks;
  }, [burnModalData, selectedAudioCd, selectedDevice, selectedDeviceTracks, filteredTracks]);

  // Track Rating Update — route through playbackMeta for O(1) instant UI update without re-indexing tracks
  const handleUpdateRating = useCallback((trackId: string, rating: number) => {
    setPlaybackMeta(prev => {
      const next = new Map(prev);
      const existing = next.get(trackId) || {};
      next.set(trackId, { ...existing, rating });
      return next;
    });
    setCurrentTrack(prev => (prev && prev.id === trackId ? { ...prev, rating } : prev));
    void dbUpdateTrackRating(trackId, rating);
  }, []);

  // Track Metadata Edit (Single or Batch Multi-Track / Album)
  const handleSaveTracks = async (updatedTracks: Array<Track & { artworkDataUrl?: string; artworkRemoved?: boolean }>) => {
    if (updatedTracks.length === 0) return;

    const savedIds = new Set(updatedTracks.map(t => t.id));
    // Detect if a single track's filePath was relocated via Browse...
    const relocatedTrack = updatedTracks.length === 1 ? updatedTracks[0] : null;
    const prevRelocatedTrack = relocatedTrack
      ? mergedTracksRef.current.find(t => t.id === relocatedTrack.id)
      : null;
    const newlyLocatedPath =
      relocatedTrack?.filePath && relocatedTrack.filePath !== prevRelocatedTrack?.filePath
        ? relocatedTrack.filePath
        : null;

    const activeViewKey = selectedPlaylistIdRef.current;
    const activePlForRelocate = playlistsRef.current.find(p => p.id === activeViewKey);
    const isViewingPlaylist = Boolean(
      activePlForRelocate && (!activePlForRelocate.systemType || activePlForRelocate.systemType === 'user')
    );

    setMissingTrackIdsByView(prev => {
      const existing = prev[activeViewKey];
      if (!existing) return prev;
      let changed = false;
      const nextSet = new Set(existing);
      for (const id of savedIds) {
        if (nextSet.delete(id)) changed = true;
      }
      return changed ? { ...prev, [activeViewKey]: nextSet } : prev;
    });

    // Classic iTunes auto-relocation: scoped to the active playlist when viewing a playlist,
    // or the entire library when viewing the Library
    const viewMissingSet = missingTrackIdsByViewRef.current[activeViewKey];
    if (isTauri() && newlyLocatedPath && viewMissingSet && viewMissingSet.size > 0) {
      const playlistScopeIds = isViewingPlaylist && activePlForRelocate
        ? new Set(
            activePlForRelocate.isSmart
              ? evaluateSmartPlaylist(activePlForRelocate, mergedTracksRef.current).map(t => t.id)
              : activePlForRelocate.trackIds
          )
        : null;
      const otherMissingIds = Array.from(viewMissingSet).filter(
        id => !savedIds.has(id) && (!playlistScopeIds || playlistScopeIds.has(id))
      );
      if (otherMissingIds.length > 0) {
        void (async () => {
          try {
            const sep = newlyLocatedPath.includes('\\') ? '\\' : '/';
            const parts = newlyLocatedPath.split(/[/\\]/).filter(Boolean);
            // Strip filename + up to 2 parent folders, but never ascend to a bare drive/filesystem root (e.g. C:\ or /)
            const isWinDrive = parts.length > 0 && /^[A-Za-z]:$/.test(parts[0]);
            const minRootSegments = isWinDrive ? 2 : 1;
            const folderParts = parts.slice(0, Math.max(0, parts.length - 1));
            const targetLen = Math.max(minRootSegments, folderParts.length - 2);
            const rootParts = folderParts.slice(0, Math.min(folderParts.length, targetLen));
            let searchRoot = newlyLocatedPath.startsWith('/')
              ? '/' + rootParts.join('/')
              : rootParts.join(sep);
            if (!searchRoot || searchRoot === '/' || /^[A-Za-z]:[\\/]?$/.test(searchRoot)) return;

            const scannedPaths = await scanTauriDirectory(searchRoot);
            if (!scannedPaths || scannedPaths.length === 0) return;

            const byFileName = new Map<string, string[]>();
            for (const p of scannedPaths) {
              const base = p.split(/[/\\]/).pop()?.toLowerCase();
              if (!base) continue;
              const arr = byFileName.get(base);
              if (arr) arr.push(p);
              else byFileName.set(base, [p]);
            }

            const { convertFileSrc } = await import('@tauri-apps/api/core');
            const missingSet = new Set(otherMissingIds);
            const relocatedMap = new Map<string, { filePath: string; audioUrl: string }>();

            for (const t of mergedTracksRef.current) {
              if (!missingSet.has(t.id) || !t.filePath) continue;
              const oldParts = t.filePath.split(/[/\\]/).filter(Boolean);
              const base = oldParts[oldParts.length - 1]?.toLowerCase();
              if (!base) continue;
              const candidates = byFileName.get(base);
              if (!candidates || candidates.length === 0) continue;

              let bestMatch = candidates[0];
              if (candidates.length > 1 && oldParts.length >= 2) {
                const oldParent = oldParts[oldParts.length - 2].toLowerCase();
                const parentMatch = candidates.find(c => {
                  const cp = c.split(/[/\\]/).filter(Boolean);
                  return cp.length >= 2 && cp[cp.length - 2].toLowerCase() === oldParent;
                });
                if (parentMatch) bestMatch = parentMatch;
              }
              relocatedMap.set(t.id, {
                filePath: bestMatch,
                audioUrl: convertFileSrc(bestMatch),
              });
            }

            if (relocatedMap.size > 0) {
              const relocatedTracksToEnrich: Track[] = [];
              setTracks(prev =>
                prev.map(t => {
                  const found = relocatedMap.get(t.id);
                  if (!found) return t;
                  const updated = { ...t, filePath: found.filePath, audioUrl: found.audioUrl };
                  relocatedTracksToEnrich.push(updated);
                  return updated;
                })
              );
              setMissingTrackIdsByView(prev => {
                const existing = prev[activeViewKey];
                if (!existing) return prev;
                const nextSet = new Set(existing);
                for (const id of relocatedMap.keys()) nextSet.delete(id);
                return { ...prev, [activeViewKey]: nextSet };
              });
              if (relocatedTracksToEnrich.length > 0) {
                void enrichTracksFromDisk(relocatedTracksToEnrich);
              }
            }
          } catch (err) {
            console.warn('Auto-relocate missing tracks failed:', err);
          }
        })();
      }
    }

    const persistedTracks: Track[] = [];

    for (const updatedTrack of updatedTracks) {
      const { artworkDataUrl, artworkRemoved, ...cleanTrack } = updatedTrack;

      if (isTauri() && cleanTrack.filePath && /\.(mp3|aac|m4a|m4b|m4p|m4r|mp4)$/i.test(cleanTrack.filePath)) {
        const isCurrentlyLoadedTrack = Boolean(
          currentTrack && (
            currentTrack.id === cleanTrack.id ||
            (currentTrack.filePath && currentTrack.filePath.toLowerCase() === cleanTrack.filePath.toLowerCase())
          )
        );
        const resumeTime = isCurrentlyLoadedTrack ? audioEngine.getCurrentTime() : 0;
        const wasPlaying = isCurrentlyLoadedTrack ? !audioEngine.isPaused() : false;
        let persistedFilePath = cleanTrack.filePath;
        let persistedAudioUrl = cleanTrack.audioUrl;

        try {
          // Release any open Rust/HTML5 file handle on this track before rewriting
          // ID3/MP4 tags (which can shift MP4 `moov`/`mdat` offsets or relocate the file).
          if (isCurrentlyLoadedTrack) {
            await audioEngine.stopAndWait();
          }

          await writeTauriMusicMetadata(cleanTrack.filePath, {
            title: updatedTrack.title ?? '',
            artist: updatedTrack.artist ?? '',
            albumArtist: updatedTrack.albumArtist ?? '',
            album: updatedTrack.album ?? '',
            composer: updatedTrack.composer ?? '',
            publisher: updatedTrack.publisher ?? '',
            lyrics: updatedTrack.lyrics ?? '',
            genre: updatedTrack.genre ?? '',
            year: updatedTrack.year,
            trackNumber: updatedTrack.trackNumber,
            trackTotal: updatedTrack.trackTotal,
            discNumber: updatedTrack.discNumber,
            discTotal: updatedTrack.discTotal,
            bpm: updatedTrack.bpm,
            comments: updatedTrack.comments ?? '',
            mediaKind: updatedTrack.mediaKind ?? 'Music',
            ...(artworkDataUrl !== undefined || artworkRemoved
              ? { artworkDataUrl: artworkRemoved ? '' : (artworkDataUrl || '') }
              : {}),
          });

          let freshCoverUrl: string | undefined = cleanTrack.coverUrl;
          if (artworkRemoved) {
            freshCoverUrl = undefined;
          } else if (artworkDataUrl) {
            freshCoverUrl = artworkDataUrl;
          }

          // The native audio file is the source of truth for embedded artwork.
          // Remove the old IndexedDB artwork/cache entry so a stale cover cannot
          // override the newly embedded image after a restart or re-hydration.
          if (artworkDataUrl !== undefined || artworkRemoved) {
            await deleteMediaFile(`cover_${cleanTrack.id}`);
            clearCachedArtwork();
            if (freshCoverUrl) {
              setCachedArtwork(cleanTrack.id, freshCoverUrl);
              const albumKey = getAlbumArtworkCacheKey(updatedTrack.album, updatedTrack.albumArtist, updatedTrack.artist);
              if (albumKey) setCachedArtwork(albumKey, freshCoverUrl);
            }
          }

          // When the library organizer is enabled, metadata changes can change
          // the Artist/Album/Title used by the on-disk organization. Relocate
          // the already-managed file after the metadata write succeeds, then
          // keep the React track path in sync with the physical file.
          if (
            appSettings.organizeMusicFolders &&
            appSettings.defaultMusicPath &&
            cleanTrack.filePath
          ) {
            try {
              const relocatedPath = await relocateTauriMusicFile(
                cleanTrack.filePath,
                appSettings.defaultMusicPath,
                updatedTrack.artist ?? '',
                updatedTrack.album ?? '',
                updatedTrack.title ?? '',
              );
              persistedFilePath = relocatedPath;
              if (isTauri()) {
                try {
                  const { convertFileSrc } = await import('@tauri-apps/api/core');
                  persistedAudioUrl = convertFileSrc(relocatedPath);
                } catch {}
              }
            } catch (relocationError) {
              // Metadata was already saved successfully. Keep the edited track
              // usable at its existing path and report the relocation failure.
              console.error('Failed to reorganize edited music file:', relocationError);
            }
          }

          persistedTracks.push({
            ...cleanTrack,
            filePath: persistedFilePath,
            audioUrl: persistedAudioUrl,
            coverUrl: freshCoverUrl,
          });
        } catch (error) {
          console.error('Failed to write edited music metadata for track:', cleanTrack.filePath, error);
          persistedTracks.push(cleanTrack);
        } finally {
          if (isCurrentlyLoadedTrack) {
            try {
              await audioEngine.playTrack(
                persistedAudioUrl || '',
                cleanTrack.replayGainDb,
                persistedFilePath,
                { sizeBytes: cleanTrack.sizeBytes },
              );
              if (resumeTime > 0.1) {
                audioEngine.seek(resumeTime);
              }
              if (!wasPlaying) {
                audioEngine.pause();
              }
            } catch (reloadErr) {
              console.warn('Failed to reload active track after metadata save:', reloadErr);
            }
          }
        }
      } else {
        // Browser mode
        persistedTracks.push({
          ...cleanTrack,
          coverUrl: artworkRemoved ? undefined : (artworkDataUrl || cleanTrack.coverUrl),
        });
      }
    }

    // Persist all updated tracks into library state & native DB/IndexedDB
    setTracks(prev => {
      const map = new Map(persistedTracks.map(t => [t.id, t]));
      const next = prev.map(t => map.has(t.id) ? { ...t, ...map.get(t.id)! } : t);
      // On Tauri desktop, upsert only the edited tracks via journal instead of rewriting the whole library
      if (isTauri()) {
        upsertTracksMetadata(persistedTracks).catch(() => {});
      } else {
        saveTracksMetadata(next).catch(() => {});
      }
      return next;
    });

    if (currentTrack) {
      const match = persistedTracks.find(t => t.id === currentTrack.id);
      if (match) {
        setCurrentTrack(prev => prev ? { ...prev, ...match } : prev);
      }
    }
  };

  const handleSaveTrack = async (updatedTrack: Track & { artworkDataUrl?: string; artworkRemoved?: boolean }) => {
    await handleSaveTracks([updatedTrack]);
  };


  const [deleteRequest, setDeleteRequest] = useState<{ ids: string[]; tracks: Track[] } | null>(null);

  const removeTracksFromLibrary = useCallback((trackIds: string[]) => {
    const idSet = new Set(trackIds);
    void dbDeleteTracks(trackIds);

    // Clean up caches and blob media in chunks so the main thread never hitches
    const CHUNK_SIZE = 50;
    const processMediaCleanup = (index: number) => {
      if (index >= trackIds.length) return;
      const slice = trackIds.slice(index, index + CHUNK_SIZE);
      slice.forEach(id => {
        deleteMediaFile(`audio_${id}`);
        deleteMediaFile(`cover_${id}`);
        deletePlaybackMetadata(id).catch(() => {});
        clearCachedArtwork(id);
      });
      if (index + CHUNK_SIZE < trackIds.length) {
        setTimeout(() => processMediaCleanup(index + CHUNK_SIZE), 0);
      }
    };
    processMediaCleanup(0);

    setTracks(prev => {
      const nextTracks = prev.filter(t => !idSet.has(t.id));
      // Asynchronously prune deleted tracks from localStorage to prevent UI stutter on large deletions
      setTimeout(() => {
        try {
          const lightweight = nextTracks
            .filter(t => !t.id.startsWith('demo_') && !t.id.startsWith('sample_'))
            .map(t => {
              const { file, coverUrl, audioUrl, ...rest } = t;
              return {
                ...rest,
                coverUrl: (coverUrl && (coverUrl.startsWith('data:') || coverUrl.startsWith('blob:'))) ? undefined : coverUrl,
                audioUrl: (audioUrl && audioUrl.startsWith('blob:')) ? '' : audioUrl
              };
            });
          localStorage.setItem('classitunes_tracks', JSON.stringify(lightweight));
        } catch (e) {}
      }, 0);
      return nextTracks;
    });

    setSelectedTrackIds(prev => prev.filter(id => !idSet.has(id)));
    setCheckedTrackIds(prev => {
      const next = new Set(prev);
      trackIds.forEach(id => next.delete(id));
      try {
        localStorage.setItem('classitunes_checked_tracks', JSON.stringify(Array.from(next)));
      } catch (e) {}
      return next;
    });
    setPlaylists(prev => prev.map(p => ({ ...p, trackIds: p.trackIds.filter(id => !idSet.has(id)) })));
    if (currentTrack && idSet.has(currentTrack.id)) {
      setCurrentTrack(null);
      setIsPlaying(false);
      audioEngine.pause();
    }
  }, [currentTrack]);

  const handleDeleteTrack = useCallback((trackId: string) => {
    const activePl = playlists.find(p => p.id === selectedPlaylistId);
    if (activePl?.isSmart) return;
    const isRegularPlaylist = Boolean(
      activePl && (!activePl.systemType || activePl.systemType === 'user') && !activePl.isFolder
    );
    if (isRegularPlaylist && activePl) {
      setPlaylists(prev =>
        prev.map(p => (p.id === activePl.id ? { ...p, trackIds: p.trackIds.filter(id => id !== trackId) } : p))
      );
      setSelectedTrackIds(prev => prev.filter(id => id !== trackId));
      return;
    }

    const target = tracks.find(t => t.id === trackId);
    if (target) {
      setDeleteRequest({ ids: [trackId], tracks: [target] });
    } else {
      // If track is already gone from tracks state, ensure any pending delete modal is closed
      setDeleteRequest(null);
    }
  }, [tracks, playlists, selectedPlaylistId]);

  const handleDeleteTracks = useCallback((trackIds: string[]) => {
    const idSet = new Set(trackIds);
    const activePl = playlists.find(p => p.id === selectedPlaylistId);
    if (activePl?.isSmart) return;
    const isRegularPlaylist = Boolean(
      activePl && (!activePl.systemType || activePl.systemType === 'user') && !activePl.isFolder
    );
    if (isRegularPlaylist && activePl) {
      setPlaylists(prev =>
        prev.map(p => (p.id === activePl.id ? { ...p, trackIds: p.trackIds.filter(id => !idSet.has(id)) } : p))
      );
      setSelectedTrackIds(prev => prev.filter(id => !idSet.has(id)));
      return;
    }

    const targets = tracks.filter(t => idSet.has(t.id));
    if (targets.length) {
      setDeleteRequest({ ids: trackIds, tracks: targets });
    } else {
      // If tracks are already gone from tracks state, ensure any pending delete modal is closed
      setDeleteRequest(null);
    }
  }, [tracks, playlists, selectedPlaylistId]);

  const finishDeleteRequest = useCallback(async (mode: 'library' | 'file' | 'cancel') => {
    if (!deleteRequest) return;
    const req = deleteRequest;
    // Always dismiss the confirmation dialog immediately so the UI responds instantly
    setDeleteRequest(null);

    if (mode === 'cancel') {
      return;
    }

    const { ids, tracks: targets } = req;

    try {
      if (mode === 'file') {
        const filePathsToDelete = targets
          .map(t => t.filePath)
          .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0);

        if (filePathsToDelete.length > 0) {
          if (filePathsToDelete.length > 20) {
            flushSync(() => {
              setIsImportingFiles(true);
              setImportProgress({
                current: 0,
                total: filePathsToDelete.length,
                statusText: `Deleting ${filePathsToDelete.length} files from disk...`,
                phase: 'importing'
              });
            });
            await new Promise(r => setTimeout(r, 10));
          }

          if (isTauri()) {
            try {
              await deleteTauriFilesBatch(filePathsToDelete);
            } catch (e) {
              console.error('Batch file deletion failed, trying individual removal:', e);
              for (let i = 0; i < filePathsToDelete.length; i += 25) {
                const slice = filePathsToDelete.slice(i, i + 25);
                await Promise.all(slice.map(fp => deleteTauriFile(fp).catch(() => false)));
                await new Promise(r => setTimeout(r, 0));
              }
            }
          }

          if (filePathsToDelete.length > 20) {
            setIsImportingFiles(false);
            setImportProgress(null);
          }
        }
      }
    } catch (err) {
      console.warn('Error during disk file deletion:', err);
    } finally {
      // Always remove from library even if physical file was missing, already deleted, or disk deletion errored
      removeTracksFromLibrary(ids);
    }
  }, [deleteRequest, removeTracksFromLibrary]);

  // Create Playlist & Folder Handlers (Inline creation with immediate inline rename highlight)
  const handleCreatePlaylist = useCallback((parentId?: string) => {
    let baseName = 'untitled playlist';
    let name = baseName;
    let counter = 2;
    const existingNames = new Set(playlists.map(p => p.name.toLowerCase()));
    while (existingNames.has(name.toLowerCase())) {
      name = `${baseName} ${counter++}`;
    }

    const newPl: Playlist = {
      id: `pl_${Date.now()}`,
      name,
      parentId,
      systemType: 'user',
      trackIds: [],
    };

    setPlaylists(prev => {
      let updated = [...prev, newPl];
      if (parentId) {
        updated = updated.map(p => p.id === parentId ? { ...p, collapsed: false } : p);
      }
      return updated;
    });
    setSelectedDevice(null);
    setSelectedPlaylistId(newPl.id);
    setEditingPlaylistId(newPl.id);
    return newPl.id;
  }, [playlists]);

  const handleCreatePlaylistFolder = useCallback((parentId?: string) => {
    let baseName = 'untitled folder';
    let name = baseName;
    let counter = 2;
    const existingNames = new Set(playlists.map(p => p.name.toLowerCase()));
    while (existingNames.has(name.toLowerCase())) {
      name = `${baseName} ${counter++}`;
    }

    const newFolder: Playlist = {
      id: `folder_${Date.now()}`,
      name,
      isFolder: true,
      parentId,
      collapsed: false,
      systemType: 'user',
      trackIds: [],
    };

    setPlaylists(prev => {
      let updated = [...prev, newFolder];
      if (parentId) {
        updated = updated.map(p => p.id === parentId ? { ...p, collapsed: false } : p);
      }
      return updated;
    });
    setSelectedDevice(null);
    setSelectedPlaylistId(newFolder.id);
    setEditingPlaylistId(newFolder.id);
    return newFolder.id;
  }, [playlists]);

  // Global Keyboard Shortcuts for Playlist/Folder creation (Cmd+N / Ctrl+N)
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        const activePl = playlists.find(p => p.id === selectedPlaylistId);
        const parentId = activePl?.isFolder ? activePl.id : activePl?.parentId;
        if (e.shiftKey) {
          handleCreatePlaylistFolder(parentId);
        } else {
          handleCreatePlaylist(parentId);
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [playlists, selectedPlaylistId, handleCreatePlaylist, handleCreatePlaylistFolder]);

  const handleToggleFolderCollapse = useCallback((folderId: string) => {
    setPlaylists(prev => prev.map(p => p.id === folderId ? { ...p, collapsed: !p.collapsed } : p));
  }, []);

  const handleMovePlaylistToFolder = useCallback((playlistId: string, parentId?: string) => {
    setPlaylists(prev => {
      let updated = prev.map(p => p.id === playlistId ? { ...p, parentId } : p);
      if (parentId) {
        updated = updated.map(p => p.id === parentId ? { ...p, collapsed: false } : p);
      }
      return updated;
    });
  }, []);

  // Smart Playlist Handlers
  const handleCreateSmartPlaylist = (parentId?: string) => {
    setEditingSmartPlaylist(null);
    setSmartPlaylistParentId(parentId);
    setIsSmartPlaylistOpen(true);
  };

  const handleEditSmartPlaylist = (playlist: Playlist) => {
    setEditingSmartPlaylist(playlist);
    setSmartPlaylistParentId(playlist.parentId);
    setIsSmartPlaylistOpen(true);
  };

  const handleSaveSmartPlaylist = (smartData: Partial<Playlist>) => {
    if (smartData.id && playlists.some(p => p.id === smartData.id)) {
      setPlaylists(prev => prev.map(p => p.id === smartData.id ? { ...p, ...smartData } as Playlist : p));
      setSelectedPlaylistId(smartData.id);
    } else {
      const newPl: Playlist = {
        id: smartData.id || `smart_pl_${Date.now()}`,
        name: smartData.name || 'Smart Playlist',
        parentId: smartPlaylistParentId,
        isSmart: true,
        matchType: smartData.matchType || 'all',
        rules: smartData.rules || [],
        limit: smartData.limit,
        systemType: 'user',
        trackIds: [],
      };
      setPlaylists(prev => {
        let updated = [...prev, newPl];
        if (smartPlaylistParentId) {
          updated = updated.map(p => p.id === smartPlaylistParentId ? { ...p, collapsed: false } : p);
        }
        return updated;
      });
      setSelectedPlaylistId(newPl.id);
    }
  };

  // Delete Playlist / Folder
  const handleDeletePlaylist = (playlistId: string) => {
    setPlaylists(prev => {
      // If deleting a folder, un-nest its children back to root level so playlists are preserved
      return prev
        .map(p => p.parentId === playlistId ? { ...p, parentId: undefined } : p)
        .filter(p => p.id !== playlistId);
    });
    if (selectedPlaylistId === playlistId) {
      setSelectedPlaylistId('lib_music');
    }
  };

  const [duplicateAddRequest, setDuplicateAddRequest] = useState<{
    targetName: string;
    duplicateCount: number;
    duplicateTitle?: string;
    onConfirm: () => void;
  } | null>(null);

  const [ffmpegInstallPrompt, setFfmpegInstallPrompt] = useState<{
    failedWmaPaths: string[];
    targetPlaylistId?: string;
    installing: boolean;
    error?: string;
  } | null>(null);

  const confirmDuplicateAdd = (confirm: boolean) => {
    if (!duplicateAddRequest) return;
    const req = duplicateAddRequest;
    setDuplicateAddRequest(null);
    if (confirm) {
      req.onConfirm();
    }
  };

  // Add Tracks to Playlist
  const handleAddTrackToPlaylist = (trackId: string, playlistId: string) => {
    setPlaylists(prev => prev.map(p => {
      if (p.id === playlistId && !p.trackIds.includes(trackId)) {
        return { ...p, trackIds: [...p.trackIds, trackId] };
      }
      return p;
    }));
  };

  const handleDropTracksToPlaylist = (trackIds: string[], playlistId: string) => {
    setPlaylists(prev => {
      const target = prev.find(p => p.id === playlistId);
      if (!target) return prev;

      if (target.isFolder) {
        // If the folder contains an existing standard playlist, add to the first one
        const childPl = prev.find(p => p.parentId === target.id && !p.isFolder && !p.isSmart);
        if (childPl) {
          return prev.map(p => {
            if (p.id === childPl.id) {
              const unique = Array.from(new Set([...p.trackIds, ...trackIds]));
              return { ...p, trackIds: unique };
            }
            if (p.id === target.id) {
              return { ...p, collapsed: false };
            }
            return p;
          });
        } else {
          // If the folder has no standard playlist, create a new playlist inside this folder
          const newChild: Playlist = {
            id: `pl_${Date.now()}`,
            name: 'New Playlist',
            parentId: target.id,
            systemType: 'user',
            trackIds: trackIds,
          };
          return [...prev.map(p => p.id === target.id ? { ...p, collapsed: false } : p), newChild];
        }
      }

      return prev.map(p => {
        if (p.id === playlistId) {
          const unique = Array.from(new Set([...p.trackIds, ...trackIds]));
          return { ...p, trackIds: unique };
        }
        return p;
      });
    });
  };

  const handleExportPlaylistM3u = useCallback(async (pl: Playlist) => {
    const viewMissing = missingTrackIdsByViewRef.current[pl.id];
    const allTracks = mergedTracksRef.current;
    const byId = new Map<string, Track>();
    for (let i = 0; i < allTracks.length; i++) {
      byId.set(allTracks[i].id, allTracks[i]);
    }

    let plTracks: Track[];
    if (pl.isFolder) {
      const seenIds = new Set<string>();
      const collected: Track[] = [];
      const collectFolder = (folderId: string) => {
        const children = playlistsRef.current.filter(p => p.parentId === folderId);
        for (const ch of children) {
          if (ch.isFolder) {
            collectFolder(ch.id);
          } else if (ch.isSmart) {
            for (const t of evaluateSmartPlaylist(ch, allTracks)) {
              if (!seenIds.has(t.id)) {
                seenIds.add(t.id);
                collected.push(t);
              }
            }
          } else {
            for (const id of ch.trackIds) {
              if (!seenIds.has(id)) {
                const t = byId.get(id);
                if (t) {
                  seenIds.add(id);
                  collected.push(t);
                }
              }
            }
          }
        }
      };
      collectFolder(pl.id);
      plTracks = collected;
    } else if (pl.isSmart) {
      plTracks = evaluateSmartPlaylist(pl, allTracks);
    } else {
      plTracks = [];
      for (const id of pl.trackIds) {
        const t = byId.get(id);
        if (t) plTracks.push(t);
      }
    }

    if (viewMissing && viewMissing.size > 0) {
      plTracks = plTracks.filter(t => !viewMissing.has(t.id));
    }
    if (isTauri() && plTracks.length > 0) {
      const paths = plTracks.map(t => t.filePath).filter((p): p is string => Boolean(p));
      if (paths.length > 0) {
        try {
          const stats = await batchStatFiles(paths);
          const existingPaths = new Set(
            stats.filter(s => s.exists).map(s => s.path.replace(/\\/g, '/').toLowerCase())
          );
          plTracks = plTracks.filter(
            t => t.filePath && existingPaths.has(t.filePath.replace(/\\/g, '/').toLowerCase())
          );
        } catch {}
      }
    }
    const res = await exportPlaylistToM3u(pl.name, plTracks);
    if (!res.success && !res.cancelled && res.error) {
      window.alert(`Could not export playlist "${pl.name}": ${res.error}`);
    }
  }, []);

  const handleImportPlaylistM3u = useCallback(async () => {
    try {
      const result = await pickAndReadM3uFile();
      if (!result) return;
      await importM3uPlaylists([result]);
    } catch (e) {
      console.error('Failed to import M3U playlist:', e);
      window.alert('Failed to import playlist file.');
    }
  }, [importM3uPlaylists]);

  const handleReorderPlaylists = useCallback((reordered: Playlist[]) => {
    setPlaylists(reordered);
  }, []);

  const handleDropTracksToPlaylistRef = useRef(handleDropTracksToPlaylist);
  handleDropTracksToPlaylistRef.current = handleDropTracksToPlaylist;
  const handleDropTracksToDeviceRef = useRef(handleDropTracksToDevice);
  handleDropTracksToDeviceRef.current = handleDropTracksToDevice;
  const connectedDevicesRef = useRef(connectedDevices);
  connectedDevicesRef.current = connectedDevices;
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;

  useEffect(() => {
    const handleCustomDropPlaylist = (e: Event) => {
      const customEvent = e as CustomEvent<{ trackIds: string[]; playlistId: string }>;
      if (customEvent.detail) {
        handleDropTracksToPlaylistRef.current(customEvent.detail.trackIds, customEvent.detail.playlistId);
      }
    };

    const handleCustomDropDevice = (e: Event) => {
      const customEvent = e as CustomEvent<{ trackIds: string[]; deviceId: string }>;
      if (!customEvent.detail) return;
      if (customEvent.detail.deviceId.startsWith('blankcd:')) {
        const burnerId = customEvent.detail.deviceId.slice('blankcd:'.length);
        const trackMap = new Map(tracksRef.current.map(t => [t.id, t]));
        const dropped = customEvent.detail.trackIds
          .map(id => trackMap.get(id))
          .filter((t): t is Track => Boolean(t));
        if (dropped.length > 0) {
          setSelectedDevice(null);
          setSelectedAudioCd(null);
          setSessionBurnQueue(prev => ({
            playlistName: prev.playlistName || 'ClassiTunes CD',
            tracks: [...prev.tracks, ...dropped],
            burnerId,
            burnedFilePaths: prev.burnedFilePaths,
          }));
          setIsBurnViewOpen(true);
        }
        return;
      }
      const devicesList = connectedDevicesRef.current;
      if (devicesList) {
        const dev = devicesList.find(d => d.id === customEvent.detail.deviceId);
        if (dev && dev.modelDescription !== 'MP3 / Audio Data Disc') {
          handleDropTracksToDeviceRef.current(customEvent.detail.trackIds, dev);
        }
      }
    };

    window.addEventListener(CUSTOM_DROP_PLAYLIST_EVENT, handleCustomDropPlaylist as EventListener);
    window.addEventListener(CUSTOM_DROP_DEVICE_EVENT, handleCustomDropDevice as EventListener);
    return () => {
      window.removeEventListener(CUSTOM_DROP_PLAYLIST_EVENT, handleCustomDropPlaylist as EventListener);
      window.removeEventListener(CUSTOM_DROP_DEVICE_EVENT, handleCustomDropDevice as EventListener);
    };
  }, []);



  // Helper to extract files from dropped items (handles directories recursively)
  const extractFilesFromDataTransfer = async (dataTransfer: DataTransfer): Promise<File[]> => {
    const fileList: File[] = [];

    if (dataTransfer.items && dataTransfer.items.length > 0) {
      const entries: any[] = [];
      for (let i = 0; i < dataTransfer.items.length; i++) {
        const item = dataTransfer.items[i];
        if (item.kind === 'file') {
          const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
          if (entry) {
            entries.push(entry);
          } else {
            const f = item.getAsFile();
            if (f) fileList.push(f);
          }
        }
      }

      if (entries.length > 0) {
        let filesFound = 0;
        const readEntry = async (entry: any): Promise<File[]> => {
          if (entry.isFile) {
            return new Promise((resolve) => {
              entry.file((file: File) => {
                filesFound++;
                if (filesFound % 15 === 0) {
                  setImportProgress({
                    current: 0,
                    total: 0,
                    statusText: `Scanning folder... found ${filesFound} audio files`
                  });
                }
                resolve([file]);
              }, () => resolve([]));
            });
          } else if (entry.isDirectory) {
            const dirReader = entry.createReader();
            const readBatch = (): Promise<any[]> => new Promise(resolve => {
              dirReader.readEntries((res: any[]) => resolve(res), () => resolve([]));
            });
            let allChildren: any[] = [];
            let batch = await readBatch();
            while (batch.length > 0) {
              allChildren = allChildren.concat(batch);
              batch = await readBatch();
            }
            // On macOS / browser, avoid unlimited fan-out: chunk child traversal with concurrency limit
            const results: File[][] = [];
            const CHUNK_SIZE = 4;
            for (let i = 0; i < allChildren.length; i += CHUNK_SIZE) {
              const slice = allChildren.slice(i, i + CHUNK_SIZE);
              const batchFiles = await Promise.all(slice.map(c => readEntry(c)));
              results.push(...batchFiles);
            }
            return results.flat();
          }
          return [];
        };

        const results: File[][] = [];
        const CHUNK_SIZE = 4;
        for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
          const slice = entries.slice(i, i + CHUNK_SIZE);
          const batchFiles = await Promise.all(slice.map(e => readEntry(e)));
          results.push(...batchFiles);
        }
        fileList.push(...results.flat());
        return fileList;
      }
    }

    if (dataTransfer.files && dataTransfer.files.length > 0) {
      for (let i = 0; i < dataTransfer.files.length; i++) {
        fileList.push(dataTransfer.files[i]);
      }
    }

    return fileList;
  };

  // Import Audio Files (Fast Concurrent Batching)
  const handleImportFiles = async (
    inputFiles: FileList | File[] | string[] | null | undefined,
    targetPlaylistId?: string,
    skipDuplicateCheck = false,
    silent = false
  ) => {
    if (!inputFiles) return;

    let pathsArray: string[] = [];
    let fileArray: File[] = [];

    if (Array.isArray(inputFiles)) {
      if (inputFiles.length > 0 && typeof inputFiles[0] === 'string') {
        pathsArray = inputFiles as string[];
      } else {
        fileArray = inputFiles as File[];
      }
    } else if (inputFiles instanceof FileList) {
      fileArray = Array.from(inputFiles);
    }

    // Filter files
    fileArray = fileArray.filter(file => 
      file.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|aac|ogg|wma|aiff|alac)$/i.test(file.name)
    );

    const totalToProcess = pathsArray.length > 0 ? pathsArray.length : fileArray.length;
    if (totalToProcess === 0) {
      setIsImportingFiles(false);
      setImportProgress(null);
      return;
    }

    const currentLibraryTracks = mergedTracksRef.current;
    if (!skipDuplicateCheck && currentLibraryTracks.length > 0) {
      const existingByPath = new Map<string, Track>();
      for (const t of currentLibraryTracks) {
        if (t.filePath) {
          const norm = t.filePath.replace(/\\/g, '/').toLowerCase();
          existingByPath.set(norm, t);
        }
      }

      const duplicateTracks: Track[] = [];
      const unmatchedPaths: string[] = [];
      const unmatchedFiles: File[] = [];
      if (pathsArray.length > 0) {
        for (const p of pathsArray) {
          const norm = p.replace(/\\/g, '/').toLowerCase();
          const match = existingByPath.get(norm);
          if (match) duplicateTracks.push(match);
          else unmatchedPaths.push(p);
        }
      } else if (fileArray.length > 0) {
        for (const f of fileArray) {
          const fPath = (f as any).path as string | undefined;
          if (fPath) {
            const norm = fPath.replace(/\\/g, '/').toLowerCase();
            const match = existingByPath.get(norm);
            if (match) duplicateTracks.push(match);
            else unmatchedFiles.push(f);
          } else {
            unmatchedFiles.push(f);
          }
        }
      }

      if (duplicateTracks.length > 0) {
        // When dropping directly into a playlist, reuse tracks already in the Library
        // instead of duplicating them in the Library or prompting a Library-duplicate error.
        if (targetPlaylistId && targetPlaylistId !== 'new') {
          const existingIds = duplicateTracks.map(t => t.id);
          setPlaylists(prev => {
            const target = prev.find(p => p.id === targetPlaylistId);
            if (!target || target.isSmart) return prev;
            if (target.isFolder) {
              const childPl = prev.find(p => p.parentId === target.id && !p.isFolder && !p.isSmart);
              if (childPl) {
                return prev.map(p => {
                  if (p.id === childPl.id) {
                    return { ...p, trackIds: Array.from(new Set([...p.trackIds, ...existingIds])) };
                  }
                  if (p.id === target.id) {
                    return { ...p, collapsed: false };
                  }
                  return p;
                });
              }
              const newChild: Playlist = {
                id: `pl_${Date.now()}`,
                name: 'New Playlist',
                parentId: target.id,
                systemType: 'user',
                trackIds: Array.from(new Set(existingIds)),
              };
              return [...prev.map(p => (p.id === target.id ? { ...p, collapsed: false } : p)), newChild];
            }
            return prev.map(p =>
              p.id === targetPlaylistId
                ? { ...p, trackIds: Array.from(new Set([...p.trackIds, ...existingIds])) }
                : p
            );
          });

          // Continue importing only the genuinely new files (if any) into Library + targetPlaylistId
          pathsArray = unmatchedPaths;
          fileArray = unmatchedFiles;
          if (pathsArray.length === 0 && fileArray.length === 0) {
            setIsImportingFiles(false);
            setImportProgress(null);
            return;
          }
        } else {
          setIsImportingFiles(false);
          setImportProgress(null);
          const snapshotInput = pathsArray.length > 0 ? [...pathsArray] : [...fileArray];
          setDuplicateAddRequest({
            targetName: 'Library',
            duplicateCount: duplicateTracks.length,
            duplicateTitle: duplicateTracks[0]?.title,
            onConfirm: () => {
              void handleImportFiles(snapshotInput, targetPlaylistId, true);
            },
          });
          return;
        }
      }
    }

    // Immediately trigger importing UI so screen doesn't freeze (skipped for silent background CD track imports)
    cancelImportRef.current = false;
    if (!silent) {
      flushSync(() => {
        setIsImportingFiles(true);
        setImportProgress(prev => prev || { current: 0, total: 0, statusText: 'Preparing audio files for import...' });
      });

      // Yield to allow browser to render loading modal on screen immediately
      await new Promise(r => setTimeout(r, 20));
    }

    // Automatically convert .wma files to .m4a on import with live LCD panel status
    if (isTauri() && pathsArray.length > 0) {
      const wmaIndices: number[] = [];
      for (let i = 0; i < pathsArray.length; i++) {
        if (/\.wma$/i.test(pathsArray[i])) {
          wmaIndices.push(i);
        }
      }
      if (wmaIndices.length > 0) {
        const updatedPaths = [...pathsArray];
        const failedWmaPaths: string[] = [];
        for (let k = 0; k < wmaIndices.length; k++) {
          if (cancelImportRef.current) {
            setIsImportingFiles(false);
            setImportProgress(null);
            return;
          }
          const idx = wmaIndices[k];
          const wmaPath = updatedPaths[idx];
          const fileName = wmaPath.split(/[/\\]/).pop() || 'audio.wma';
          setImportProgress({
            current: k,
            total: wmaIndices.length,
            statusText: `Converting WMA to M4A (${k + 1}/${wmaIndices.length}): ${fileName}`,
            phase: 'importing',
          });
          const convertedPath = await convertWmaToM4a(wmaPath);
          if (cancelImportRef.current) {
            setIsImportingFiles(false);
            setImportProgress(null);
            return;
          }
          if (convertedPath) {
            updatedPaths[idx] = convertedPath;
          } else {
            failedWmaPaths.push(wmaPath);
          }
        }
        if (failedWmaPaths.length > 0 && (platformInfo.isMacOS || platformInfo.isLinux)) {
          setFfmpegInstallPrompt({
            failedWmaPaths,
            targetPlaylistId,
            installing: false,
          });
        }
        pathsArray = updatedPaths;
      }
    }

    setImportProgress({
      current: 0,
      total: totalToProcess,
      statusText: `Processing 0 of ${totalToProcess} tracks (0%)`,
      phase: 'importing'
    });

    const allNewlyParsed: Track[] = [];

    // Pre-import dynamic convertFileSrc for performance on Tauri
    const { convertFileSrc } = isTauri() 
      ? await import('@tauri-apps/api/core') 
      : { convertFileSrc: null };

    // High-speed branch: If importing paths on Tauri, use parallel Rust batch metadata extraction
    if (pathsArray.length > 0 && isTauri()) {
      const BATCH_SIZE = 50;
      const isMac = platformInfo.isMacOS;
      const normalizeFsKey = (p: string) =>
        isMac ? p.replace(/\\/g, '/') : p.replace(/\\/g, '/').toLowerCase();
      const existingByPath = new Map<string, Track>();
      tracks.forEach(t => {
        if (t.filePath) {
          existingByPath.set(normalizeFsKey(t.filePath), t);
        }
      });
      let completed = 0;

      for (let i = 0; i < pathsArray.length; i += BATCH_SIZE) {
        const chunkPaths = pathsArray.slice(i, i + BATCH_SIZE);
        const metadataMap = await readTauriMusicMetadataBatch(chunkPaths);

        for (const originalPath of chunkPaths) {
          try {
            const filename = originalPath.split(/[/\\]/).pop() || 'imported_song.mp3';
            let path = originalPath;

            const shouldOrganize = appSettings.organizeMusicFolders && !!appSettings.defaultMusicPath;
            const nativeMeta = metadataMap[originalPath];

            const alreadyTrackedOrig = existingByPath.get(normalizeFsKey(originalPath));
            if (shouldOrganize && nativeMeta && !alreadyTrackedOrig) {
              path = await organizeTauriMusicFile(
                originalPath,
                appSettings.defaultMusicPath,
                nativeMeta.artist || 'Unknown Artist',
                nativeMeta.album || 'Unknown Album',
                nativeMeta.title || filename.replace(/\.[^.]+$/, ''),
                filename
              );
            }

            const existingTrackForPath =
              existingByPath.get(normalizeFsKey(path)) || alreadyTrackedOrig;
            const cleanFileName = filename.replace(/\.[^/.]+$/, '').trim();
            const finalTitle = nativeMeta?.title?.trim() || cleanFileName;
            const finalArtist = nativeMeta?.artist?.trim() || 'Unknown Artist';
            const finalAlbum = nativeMeta?.album?.trim() || 'Unknown Album';
            let finalCoverUrl = nativeMeta?.coverUrl || '';
            if (finalCoverUrl && !finalCoverUrl.startsWith('data:') && !finalCoverUrl.startsWith('blob:') && !finalCoverUrl.startsWith('asset:') && !finalCoverUrl.startsWith('http:') && !finalCoverUrl.startsWith('https:') && convertFileSrc) {
              try {
                finalCoverUrl = convertFileSrc(finalCoverUrl);
              } catch {}
            }
            const trackId = existingTrackForPath?.id || `track_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            if (finalCoverUrl) {
              setCachedArtwork(trackId, finalCoverUrl);
              const albumKey = getAlbumArtworkCacheKey(finalAlbum, nativeMeta?.albumArtist, finalArtist);
              if (albumKey && !getCachedArtwork(albumKey)) {
                setCachedArtwork(albumKey, finalCoverUrl);
              }
              if (finalCoverUrl.startsWith('data:')) {
                const blob = dataURLtoBlob(finalCoverUrl);
                if (blob) {
                  saveMediaFile(`cover_${trackId}`, blob).catch(() => {});
                }
              }
            }

            let objectUrl = '';
            try {
              objectUrl = convertFileSrc ? convertFileSrc(path) : path;
            } catch (e) {
              objectUrl = path;
            }

            let finalDuration = nativeMeta?.duration ? Math.round(nativeMeta.duration * 100) / 100 : 0;
            if ((!finalDuration || finalDuration <= 0) && nativeMeta?.sizeBytes && nativeMeta?.bitrate) {
              const est = (nativeMeta.sizeBytes * 8) / (nativeMeta.bitrate * 1000);
              if (est > 0 && isFinite(est)) finalDuration = Math.round(est * 100) / 100;
            }

            const newTrackEntry: Track = {
              id: trackId,
              title: finalTitle,
              artist: finalArtist,
              albumArtist: nativeMeta?.albumArtist?.trim() || undefined,
              album: finalAlbum,
              composer: nativeMeta?.composer?.trim() || undefined,
              publisher: nativeMeta?.publisher?.trim() || undefined,
              lyrics: nativeMeta?.lyrics?.trim() || undefined,
              genre: nativeMeta?.genre?.trim() || 'Uncategorized',
              duration: finalDuration,
              year: nativeMeta?.year,
              trackNumber: nativeMeta?.trackNumber,
              trackTotal: nativeMeta?.trackTotal,
              discNumber: nativeMeta?.discNumber,
              discTotal: nativeMeta?.discTotal,
              bpm: nativeMeta?.bpm,
              mediaKind: nativeMeta?.mediaKind || 'Music',
              comments: nativeMeta?.comments?.trim() || undefined,
              rating: existingTrackForPath?.rating ?? 0,
              playCount: existingTrackForPath?.playCount ?? 0,
              lastPlayed: existingTrackForPath?.lastPlayed,
              coverUrl: finalCoverUrl || existingTrackForPath?.coverUrl || '',
              audioUrl: objectUrl,
              file: undefined,
              format: nativeMeta?.format || 'Audio file',
              bitrate: nativeMeta?.bitrate || 320,
              sampleRate: nativeMeta?.sampleRate || 44100,
              sizeBytes: nativeMeta?.sizeBytes || 0,
              dateAdded: existingTrackForPath?.dateAdded || new Date().toISOString(),
              filePath: path,
              replayGainDb: nativeMeta?.replayGainDb ?? existingTrackForPath?.replayGainDb,
            };
            existingByPath.set(normalizeFsKey(path), newTrackEntry);
            allNewlyParsed.push(newTrackEntry);
          } catch (err) {
            console.error('Failed to parse item:', originalPath, err);
          }
        }

        completed += chunkPaths.length;
        const currentCount = Math.min(completed, totalToProcess);
        const percent = Math.round((currentCount / totalToProcess) * 100);
        setImportProgress({
          current: currentCount,
          total: totalToProcess,
          statusText: `Importing ${currentCount} of ${totalToProcess} tracks (${percent}%)`,
          phase: 'importing'
        });

        // Yield briefly so UI stays responsive
        await new Promise(r => setTimeout(r, 5));
      }
    } else {
      // Standard File fallback: on macOS bound concurrency to 4 to prevent WKWebView stalls and memory spikes; non-macOS remains 16
      const CONCURRENCY = platformInfo.isMacOS ? 4 : 16;
      let completed = 0;

      for (let i = 0; i < totalToProcess; i += CONCURRENCY) {
        const chunk = fileArray.slice(i, i + CONCURRENCY);
        const results = await Promise.all(
          chunk.map(async (item) => {
            try {
              return await parseAudioFile(item);
            } catch (err) {
              console.error('Failed to parse item:', item, err);
              return null;
            }
          })
        );
        const parsedTracks = results.filter((t): t is Track => t !== null);
        if (parsedTracks.length > 0) {
          allNewlyParsed.push(...parsedTracks);
        }

        completed += chunk.length;
        const currentCount = Math.min(completed, totalToProcess);
        const percent = Math.round((currentCount / totalToProcess) * 100);
        setImportProgress({
          current: currentCount,
          total: totalToProcess,
          statusText: `Processing ${currentCount} of ${totalToProcess} tracks (${percent}%)`,
          phase: 'importing'
        });
      }
    }

    if (allNewlyParsed.length > 0) {
      const internedNew = allNewlyParsed.map(t => internTrackStrings(t));
      setTracks(prev => {
        const map = new Map<string, Track>();
        const existingPaths = new Set<string>();

        // Index newly parsed tracks first
        internedNew.forEach(t => {
          map.set(t.id, t);
          if (t.filePath) {
            existingPaths.add(t.filePath.replace(/\\/g, '/').toLowerCase());
          }
        });

        // Add previous tracks, preventing duplicates if pointing to the same file path
        prev.forEach(t => {
          const norm = t.filePath ? t.filePath.replace(/\\/g, '/').toLowerCase() : '';
          if (norm && existingPaths.has(norm)) {
            // Already superseded by newly parsed track for the same file
            return;
          }
          if (!map.has(t.id)) {
            map.set(t.id, internTrackStrings(t));
            if (norm) existingPaths.add(norm);
          }
        });

        const merged = Array.from(map.values());
        merged.sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base', numeric: true }));
        return merged;
      });

      // Persist immediately outside React's async setTracks updater (React 19 batches updaters
      // inside async functions, so reading a variable assigned inside setTracks would see []).
      if (isTauri()) {
        await upsertTracksMetadata(internedNew).catch(() => {});
      } else {
        const prevMap = new Map<string, Track>();
        internedNew.forEach(t => prevMap.set(t.id, t));
        mergedTracksRef.current.forEach(t => {
          if (!prevMap.has(t.id)) prevMap.set(t.id, t);
        });
        saveTracksMetadata(Array.from(prevMap.values())).catch(() => {});
      }

      if (targetPlaylistId) {
        const newIds = allNewlyParsed.map(t => t.id);
        if (targetPlaylistId === 'new') {
          const first = allNewlyParsed[0];
          const plName = first?.artist && first.artist !== 'Unknown Artist' ? `${first.artist} Selection` : `New Playlist ${Date.now().toString().slice(-4)}`;
          const newPl: Playlist = {
            id: `pl_${Date.now()}`,
            name: plName,
            trackIds: newIds,
            systemType: 'user',
          };
          setPlaylists(prev => [...prev, newPl]);
          setSelectedDevice(null);
          setSelectedPlaylistId(newPl.id);
        } else {
          setPlaylists(prev => {
            const target = prev.find(p => p.id === targetPlaylistId);
            if (target?.isFolder) {
              const childPl = prev.find(p => p.parentId === target.id && !p.isFolder && !p.isSmart);
              if (childPl) {
                return prev.map(p => {
                  if (p.id === childPl.id) {
                    const unique = Array.from(new Set([...p.trackIds, ...newIds]));
                    return { ...p, trackIds: unique };
                  }
                  if (p.id === target.id) {
                    return { ...p, collapsed: false };
                  }
                  return p;
                });
              } else {
                const newChild: Playlist = {
                  id: `pl_${Date.now()}`,
                  name: 'New Playlist',
                  parentId: target.id,
                  systemType: 'user',
                  trackIds: newIds,
                };
                return [...prev.map(p => p.id === target.id ? { ...p, collapsed: false } : p), newChild];
              }
            }
            return prev.map(p => {
              if (p.id === targetPlaylistId) {
                const unique = Array.from(new Set([...p.trackIds, ...newIds]));
                return { ...p, trackIds: unique };
              }
              return p;
            });
          });
        }
      }

      // Once music is imported, play the top song — skip for silent background CD imports
      const topSong = internedNew[0];
      if (!silent && topSong && !currentTrack) {
        playTrack(topSong);
      }
    }

    if (!silent) {
      setIsImportingFiles(false);
      setImportProgress(null);
    }
  };
  handleImportFilesRef.current = handleImportFiles;

  // Reset entire library (all tracks, custom playlists, IndexedDB, and localStorage)
  const handleResetLibrary = useCallback(async () => {
    // 1. Stop active audio and release audio resources
    audioEngine.releaseResources();
    setIsPlaying(false);
    setCurrentTrack(null);
    setSelectedTrackIds([]);

    // 2. Reset tracks state to empty
    setTracks(INITIAL_TRACKS);

    // 3. Reset playlists state to default system playlists
    setPlaylists(INITIAL_PLAYLISTS);
    setSelectedPlaylistId('lib_music');

    // 4. Clear IndexedDB storage and in-memory artwork cache
    await clearAllMediaStorage();
    clearCachedArtwork();

    // 5. Clear LocalStorage keys
    try {
      localStorage.removeItem('classitunes_tracks');
      localStorage.removeItem('classitunes_playlists');
      localStorage.removeItem('itunes_tracks'); // legacy key cleanup
      localStorage.removeItem('itunes_playlists'); // legacy key cleanup
      localStorage.setItem('classitunes_selected_playlist_id', 'lib_music');
    } catch (e) {
      console.warn('Failed to clear LocalStorage for library reset:', e);
    }
  }, []);

  // Scan music from specified folder or files list
  const handleScanMusic = useCallback(async (folderPathOrFiles?: string | File[]) => {
    if (!folderPathOrFiles) return;

    if (typeof folderPathOrFiles === 'string') {
      if (isTauri()) {
        const rootName = folderPathOrFiles.split(/[/\\]/).filter(Boolean).pop() || folderPathOrFiles;
        flushSync(() => {
          setIsImportingFiles(true);
          setImportProgress({
            current: 0,
            total: 0,
            statusText: `Preparing to scan: ${rootName}...`,
            phase: 'scanning'
          });
        });
        await new Promise(r => setTimeout(r, 20));

        const paths = await scanTauriDirectory(folderPathOrFiles, (count, folder) => {
          const fName = folder || rootName;
          setImportProgress({
            current: count,
            total: 0,
            statusText: `Scanning: ${fName} (found ${count} audio file${count !== 1 ? 's' : ''})`,
            phase: 'scanning'
          });
        });

        if (paths.length > 0) {
          await handleImportFiles(paths);
        } else {
          setIsImportingFiles(false);
          setImportProgress(null);
        }
      }
    } else if (Array.isArray(folderPathOrFiles) && folderPathOrFiles.length > 0) {
      await handleImportFiles(folderPathOrFiles);
    }
  }, []);

  // Refresh default music path (incremetal sync: scan default path, add new tracks, update modified tracks)
  const handleRefreshLibrary = useCallback(async () => {
    const targetPath = appSettings.defaultMusicPath;
    if (!targetPath) {
      window.alert('Please specify a Default Music Path in Options before refreshing.');
      return;
    }

    if (!isTauri()) {
      window.alert('Library refresh for local directories is supported in the desktop app.');
      return;
    }

    const rootName = targetPath.split(/[/\\]/).filter(Boolean).pop() || targetPath;
    flushSync(() => {
      setIsImportingFiles(true);
      setImportProgress({
        current: 0,
        total: 0,
        statusText: `Scanning default music folder: ${rootName}...`,
        phase: 'scanning'
      });
    });
    await new Promise(r => setTimeout(r, 20));

    // 1. Discover all audio file paths currently under default music folder
    const scannedPaths = await scanTauriDirectory(targetPath, (count, folder) => {
      const fName = folder || rootName;
      setImportProgress({
        current: count,
        total: 0,
        statusText: `Discovering files in: ${fName} (${count} found)`,
        phase: 'scanning'
      });
    });

    if (scannedPaths.length === 0) {
      setIsImportingFiles(false);
      setImportProgress(null);
      return;
    }

    // 2. Identify new paths vs existing paths and check for modifications
    // For macOS, do NOT force path.toLowerCase() because macOS filesystems may be case-sensitive.
    // For Windows, toLowerCase is preserved.
    const isMac = platformInfo.isMacOS;
    const existingPathMap = new Map<string, Track>();
    tracks.forEach(t => {
      if (t.filePath) {
        const key = isMac ? t.filePath.replace(/\\/g, '/') : t.filePath.replace(/\\/g, '/').toLowerCase();
        existingPathMap.set(key, t);
      }
    });

    const newPathsToImport: string[] = [];
    const modifiedTracksToUpdate: { path: string; existingTrack: Track }[] = [];

    setImportProgress({
      current: 0,
      total: scannedPaths.length,
      statusText: 'Checking for new and modified audio files...',
      phase: 'scanning'
    });

    // Check which paths already exist in the library vs need importing
    const pathsToStat: { path: string; existingTrack: Track }[] = [];
    for (const filePath of scannedPaths) {
      const key = isMac ? filePath.replace(/\\/g, '/') : filePath.replace(/\\/g, '/').toLowerCase();
      const existing = existingPathMap.get(key);
      if (!existing) {
        newPathsToImport.push(filePath);
      } else {
        pathsToStat.push({ path: filePath, existingTrack: existing });
      }
    }

    // Batch stat check for existing tracks to detect modifications in a single native call
    if (pathsToStat.length > 0) {
      const stats = await batchStatFiles(pathsToStat.map(p => p.path));
      for (let i = 0; i < pathsToStat.length; i++) {
        const { path, existingTrack } = pathsToStat[i];
        const statResult = stats[i];
        if (statResult && statResult.exists) {
          const currentSize = statResult.size;
          const prevSize = existingTrack.sizeBytes;
          const currentMtime = statResult.mtimeMs;
          const prevDateAdded = typeof existingTrack.dateAdded === 'number' 
            ? existingTrack.dateAdded 
            : Date.parse(existingTrack.dateAdded || '');

          // On macOS, check both file size change AND mtime change if available
          let isModified = false;
          if (prevSize && currentSize && Math.abs(currentSize - prevSize) > 0) {
            isModified = true;
          } else if (currentMtime && prevDateAdded && currentMtime > prevDateAdded + 2000) {
            isModified = true;
          }

          if (isModified) {
            modifiedTracksToUpdate.push({ path, existingTrack });
          }
        }
      }
    }

    const totalToProcess = newPathsToImport.length + modifiedTracksToUpdate.length;

    if (totalToProcess === 0) {
      setIsImportingFiles(false);
      setImportProgress(null);
      return;
    }

    // 3. Process new and modified tracks
    setImportProgress({
      current: 0,
      total: totalToProcess,
      statusText: `Refreshing library (${newPathsToImport.length} new, ${modifiedTracksToUpdate.length} modified)...`,
      phase: 'importing'
    });

    const newlyParsedList: Track[] = [];
    const updatedTrackMap = new Map<string, Track>();
    let completed = 0;

    // On Tauri (Windows / macOS / Linux), process via native Rust metadata reader to avoid giant fetch->Blob->File->JS parser conversions
    if (isTauri()) {
      const BATCH_SIZE = isMac ? 8 : 50;
      const allPaths = [...newPathsToImport, ...modifiedTracksToUpdate.map(m => m.path)];

      for (let i = 0; i < allPaths.length; i += BATCH_SIZE) {
        const chunk = allPaths.slice(i, i + BATCH_SIZE);
        const metaMap = await readTauriMusicMetadataBatch(chunk);
        const { convertFileSrc } = await import('@tauri-apps/api/core');

        for (const p of chunk) {
          const nativeMeta = metaMap[p];
          const filename = p.split(/[/\\]/).pop() || 'song.mp3';
          const cleanFileName = filename.replace(/\.[^/.]+$/, '').trim();
          const finalTitle = nativeMeta?.title?.trim() || cleanFileName;
          const finalArtist = nativeMeta?.artist?.trim() || 'Unknown Artist';
          const finalAlbum = nativeMeta?.album?.trim() || 'Unknown Album';
          let finalCoverUrl = nativeMeta?.coverUrl || '';
          if (finalCoverUrl && !finalCoverUrl.startsWith('data:') && !finalCoverUrl.startsWith('blob:') && !finalCoverUrl.startsWith('asset:') && !finalCoverUrl.startsWith('http:') && !finalCoverUrl.startsWith('https:')) {
            try {
              finalCoverUrl = convertFileSrc(finalCoverUrl);
            } catch {}
          }

          let audioUrl = p;
          try {
            audioUrl = convertFileSrc(p);
          } catch {}

          const isNew = newPathsToImport.includes(p);
          if (isNew) {
            const trackId = `track_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            newlyParsedList.push({
              id: trackId,
              title: finalTitle,
              artist: finalArtist,
              albumArtist: nativeMeta?.albumArtist?.trim() || undefined,
              album: finalAlbum,
              composer: nativeMeta?.composer?.trim() || undefined,
              publisher: nativeMeta?.publisher?.trim() || undefined,
              lyrics: nativeMeta?.lyrics?.trim() || undefined,
              genre: nativeMeta?.genre?.trim() || 'Uncategorized',
              duration: nativeMeta?.duration ? Math.round(nativeMeta.duration * 100) / 100 : 0,
              year: nativeMeta?.year,
              trackNumber: nativeMeta?.trackNumber,
              trackTotal: nativeMeta?.trackTotal,
              discNumber: nativeMeta?.discNumber,
              discTotal: nativeMeta?.discTotal,
              bpm: nativeMeta?.bpm,
              mediaKind: nativeMeta?.mediaKind || 'Music',
              comments: nativeMeta?.comments?.trim() || undefined,
              rating: 0,
              playCount: 0,
              coverUrl: finalCoverUrl,
              audioUrl,
              file: undefined,
              format: nativeMeta?.format || 'Audio file',
              bitrate: nativeMeta?.bitrate || 320,
              sampleRate: nativeMeta?.sampleRate || 44100,
              sizeBytes: nativeMeta?.sizeBytes || 0,
              dateAdded: new Date().toISOString(),
              filePath: p,
              replayGainDb: nativeMeta?.replayGainDb,
            });
          } else {
            const existingMatch = modifiedTracksToUpdate.find(m => m.path === p);
            if (existingMatch) {
              const { existingTrack } = existingMatch;
              updatedTrackMap.set(existingTrack.id, {
                ...existingTrack,
                title: finalTitle,
                artist: finalArtist,
                albumArtist: nativeMeta?.albumArtist?.trim() || existingTrack.albumArtist,
                album: finalAlbum,
                composer: nativeMeta?.composer?.trim() || existingTrack.composer,
                publisher: nativeMeta?.publisher?.trim() || existingTrack.publisher,
                lyrics: nativeMeta?.lyrics?.trim() || existingTrack.lyrics,
                genre: nativeMeta?.genre?.trim() || existingTrack.genre,
                duration: nativeMeta?.duration ? Math.round(nativeMeta.duration * 100) / 100 : existingTrack.duration,
                year: nativeMeta?.year ?? existingTrack.year,
                trackNumber: nativeMeta?.trackNumber ?? existingTrack.trackNumber,
                trackTotal: nativeMeta?.trackTotal ?? existingTrack.trackTotal,
                discNumber: nativeMeta?.discNumber ?? existingTrack.discNumber,
                discTotal: nativeMeta?.discTotal ?? existingTrack.discTotal,
                bpm: nativeMeta?.bpm ?? existingTrack.bpm,
                coverUrl: finalCoverUrl || existingTrack.coverUrl,
                audioUrl: audioUrl || existingTrack.audioUrl,
                format: nativeMeta?.format || existingTrack.format,
                bitrate: nativeMeta?.bitrate || existingTrack.bitrate,
                sampleRate: nativeMeta?.sampleRate || existingTrack.sampleRate,
                sizeBytes: nativeMeta?.sizeBytes || existingTrack.sizeBytes,
                replayGainDb: nativeMeta?.replayGainDb ?? existingTrack.replayGainDb,
              });
            }
          }
        }

        completed += chunk.length;
        setImportProgress({
          current: completed,
          total: totalToProcess,
          statusText: `Refreshing ${completed} of ${totalToProcess} tracks...`,
          phase: 'importing'
        });
        await new Promise(r => setTimeout(r, 10));
      }
    } else {
      // Non-Tauri fallback (browser environment)
      const CONCURRENCY = 8;
      const { convertFileSrc } = await import('@tauri-apps/api/core').catch(() => ({ convertFileSrc: (p: string) => p }));

      // Process new tracks
      for (let i = 0; i < newPathsToImport.length; i += CONCURRENCY) {
        const chunk = newPathsToImport.slice(i, i + CONCURRENCY);
        const results = await Promise.all(
          chunk.map(async (path) => {
            try {
              const filename = path.split(/[/\\]/).pop() || 'song.mp3';
              const assetUrl = convertFileSrc(path);
              const res = await fetch(assetUrl);
              if (!res.ok) return null;
              const blob = await res.blob();
              const ext = filename.split('.').pop()?.toLowerCase() || '';
              const mimeType = ext === 'm4a' || ext === 'aac' || ext === 'mp4' ? 'audio/mp4' : 'audio/mpeg';
              const file = new File([blob], filename, { type: mimeType });
              Object.defineProperty(file, 'path', { value: path, writable: true, configurable: true, enumerable: true });
              return await parseAudioFile(file);
            } catch (e) {
              return null;
            }
          })
        );
        results.forEach(t => { if (t) newlyParsedList.push(t); });
        completed += chunk.length;
        setImportProgress({
          current: completed,
          total: totalToProcess,
          statusText: `Refreshing ${completed} of ${totalToProcess} tracks...`,
          phase: 'importing'
        });
      }

      // Process modified tracks
      for (let i = 0; i < modifiedTracksToUpdate.length; i += CONCURRENCY) {
        const chunk = modifiedTracksToUpdate.slice(i, i + CONCURRENCY);
        await Promise.all(
          chunk.map(async ({ path, existingTrack }) => {
            try {
              const filename = path.split(/[/\\]/).pop() || 'song.mp3';
              const assetUrl = convertFileSrc(path);
              const res = await fetch(assetUrl);
              if (!res.ok) return;
              const blob = await res.blob();
              const ext = filename.split('.').pop()?.toLowerCase() || '';
              const mimeType = ext === 'm4a' || ext === 'aac' || ext === 'mp4' ? 'audio/mp4' : 'audio/mpeg';
              const file = new File([blob], filename, { type: mimeType });
              Object.defineProperty(file, 'path', { value: path, writable: true, configurable: true, enumerable: true });
              const freshParsed = await parseAudioFile(file);
              const merged: Track = {
                ...freshParsed,
                id: existingTrack.id,
                rating: existingTrack.rating,
                playCount: existingTrack.playCount,
                lastPlayed: existingTrack.lastPlayed,
                dateAdded: existingTrack.dateAdded,
              };
              updatedTrackMap.set(existingTrack.id, merged);
            } catch (e) {}
          })
        );
        completed += chunk.length;
        setImportProgress({
          current: completed,
          total: totalToProcess,
          statusText: `Refreshing ${completed} of ${totalToProcess} tracks...`,
          phase: 'importing'
        });
      }
    }

    // Merge into tracks state
    setTracks(prev => {
      const map = new Map<string, Track>();
      prev.forEach(t => map.set(t.id, t));
      // Update modified
      updatedTrackMap.forEach((track, id) => {
        map.set(id, track);
      });
      // Add new
      newlyParsedList.forEach(t => {
        map.set(t.id, t);
      });
      const merged = Array.from(map.values());
      merged.sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base', numeric: true }));
      return merged;
    });

    // Persist immediately outside React's async setTracks updater so refreshed tracks survive restarts
    const changedTracks = [...Array.from(updatedTrackMap.values()), ...newlyParsedList];
    if (changedTracks.length > 0) {
      if (isTauri()) {
        await upsertTracksMetadata(changedTracks).catch(() => {});
      } else {
        const prevMap = new Map<string, Track>();
        mergedTracksRef.current.forEach(t => prevMap.set(t.id, t));
        updatedTrackMap.forEach((track, id) => prevMap.set(id, track));
        newlyParsedList.forEach(t => prevMap.set(t.id, t));
        saveTracksMetadata(Array.from(prevMap.values())).catch(() => {});
      }
    }

    setIsImportingFiles(false);
    setImportProgress(null);
  }, [appSettings.defaultMusicPath, tracks]);

  // Global Drag and Drop Event Handlers
  // In Tauri mode, external OS file drops are handled exclusively by webview.onDragDropEvent.
  // HTML5 drag handlers here only prevent default browser navigation and provide browser-mode fallback for external files.
  const handleDragOverApp = (e: React.DragEvent) => {
    e.preventDefault();
    if (isTauri() || isInternalDragActive()) {
      return;
    }
    if (e.dataTransfer && e.dataTransfer.types) {
      const types = Array.from(e.dataTransfer.types);
      if (types.includes('Files')) {
        setIsDraggingOverApp(true);
      }
    }
  };

  const handleDragLeaveApp = (e: React.DragEvent) => {
    if (isTauri()) return;
    if (e.clientX === 0 || e.clientY === 0) {
      setIsDraggingOverApp(false);
    }
  };

  const handleDropApp = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingOverApp(false);

    if (isTauri() || isInternalDragActive()) {
      return;
    }

    if (e.dataTransfer && e.dataTransfer.types && Array.from(e.dataTransfer.types).includes('Files')) {
      // Show overlay INSTANTLY on drop before starting file system traversal
      flushSync(() => {
        setIsImportingFiles(true);
        setImportProgress({
          current: 0,
          total: 0,
          statusText: 'Scanning dropped folder & audio files...',
          phase: 'scanning'
        });
      });

      // Yield execution so React paints the overlay immediately
      await new Promise(r => setTimeout(r, 20));

      const files = await extractFilesFromDataTransfer(e.dataTransfer);
      if (files.length > 0) {
        await handleImportFiles(files);
      } else {
        setIsImportingFiles(false);
        setImportProgress(null);
      }
    }
  };

  // Rename Playlist
  const handleRenamePlaylist = (playlistId: string, newName: string) => {
    if (!newName.trim()) return;
    setPlaylists(prev => prev.map(p => p.id === playlistId ? { ...p, name: newName.trim() } : p));
  };

  const handleExportPlaylistCsv = useCallback(async () => {
    if (selectedDevice) return;
    const currentPl = playlists.find(p => p.id === selectedPlaylistId);
    const plName = currentPl?.name || (selectedPlaylistId === 'music' ? 'Music' : 'Playlist');
    const metaMap = playbackMetaRef.current;
    const exportTracks = metaMap.size > 0
      ? filteredTracks.map(t => {
          const m = metaMap.get(t.id);
          return m ? { ...t, ...m } : t;
        })
      : filteredTracks;
    await exportPlaylistToDesktopCsv(plName, exportTracks, visibleColumns);
  }, [selectedDevice, playlists, selectedPlaylistId, filteredTracks, visibleColumns]);

  // Mini Player state (self-contained for easy rollback)
  const [isMiniPlayer, setIsMiniPlayer] = useState(false);
  const [miniPlayerAlwaysOnTop, setMiniPlayerAlwaysOnTopState] = useState<boolean>(() => {
    try {
      return localStorage.getItem('classitunes_miniplayer_always_on_top') !== 'false';
    } catch {
      return true;
    }
  });

  const handleToggleMiniPlayer = useCallback(async () => {
    if (!isMiniPlayer) {
      await enterMiniPlayerWindow(miniPlayerAlwaysOnTop, () => {
        flushSync(() => setIsMiniPlayer(true));
      });
    } else {
      await exitMiniPlayerWindow(() => {
        flushSync(() => setIsMiniPlayer(false));
      });
    }
  }, [isMiniPlayer, miniPlayerAlwaysOnTop]);

  const handleToggleMiniPlayerAlwaysOnTop = useCallback(async () => {
    const next = !miniPlayerAlwaysOnTop;
    setMiniPlayerAlwaysOnTopState(next);
    try {
      localStorage.setItem('classitunes_miniplayer_always_on_top', String(next));
    } catch {}
    await setMiniPlayerAlwaysOnTop(next);
  }, [miniPlayerAlwaysOnTop]);

  useEffect(() => {
    const onShortcut = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        void handleToggleMiniPlayer();
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [handleToggleMiniPlayer]);

  // Native OS Global Menu bar (always active on macOS; auto-detected on Linux distros with a top global menu like Zorin/KDE/MATE/Unity)
  const [useNativeGlobalMenu, setUseNativeGlobalMenu] = useState<boolean>(() => platformInfo.isMacOS);

  const nativeMenuActionRef = useRef<(actionId: string) => void>(() => {});
  nativeMenuActionRef.current = (actionId: string) => {
    switch (actionId) {
      case 'file_new_playlist': handleCreatePlaylist(); break;
      case 'file_new_smart_playlist': handleCreateSmartPlaylist(); break;
      case 'file_new_folder': handleCreatePlaylistFolder(); break;
      case 'file_add_files':
        void (async () => {
          const paths = await pickTauriFiles();
          if (paths && paths.length > 0) {
            handleStartImporting('Importing selected audio files...');
            await handleImportFiles(paths);
          }
        })();
        break;
      case 'file_add_folder':
        void (async () => {
          const dir = await pickTauriDirectory();
          if (dir) {
            handleStartImporting('Scanning selected folder...');
            const scanned = await scanTauriDirectory(dir);
            if (scanned && scanned.length > 0) await handleImportFiles(scanned);
            else { setIsImportingFiles(false); setImportProgress(null); }
          }
        })();
        break;
      case 'file_import_m3u': void handleImportPlaylistM3u(); break;
      case 'file_export_m3u': {
        const activePl = playlists.find(p => p.id === selectedPlaylistId);
        if (!selectedDevice && activePl) void handleExportPlaylistM3u(activePl);
        break;
      }
      case 'file_export_csv': if (!selectedDevice) void handleExportPlaylistCsv(); break;
      case 'file_refresh_library': if (appSettings.defaultMusicPath) void handleRefreshLibrary(); break;
      case 'file_reset_library': void handleResetLibrary(); break;
      case 'file_reveal': {
        const t = filteredTracks.find(tr => tr.id === selectedTrackIds[0]);
        if (t?.filePath) void openFileLocation(t.filePath);
        break;
      }
      case 'file_eject_device': if (selectedDevice) void handleEjectDevice(selectedDevice.mountPoint); break;
      case 'file_exit': void tauriClose(); break;
      case 'edit_get_info': {
        const selected = filteredTracks.filter(t => selectedTrackIds.includes(t.id));
        if (selected.length > 0) handleOpenGetInfo(selected.length === 1 ? selected[0] : selected, filteredTracks);
        break;
      }
      case 'edit_get_song_info': {
        if (!selectedAudioCd && !burnModalData) {
          const selectedSet = new Set(selectedTrackIds);
          const useChecks = visibleColumns.includes('checkbox') && checkedTrackIds.size > 0;
          const targets = filteredTracks.filter(
            t => selectedSet.has(t.id) || (useChecks && checkedTrackIds.has(t.id))
          );
          if (targets.length > 0) setSongInfoLookupTracks(targets);
        }
        break;
      }
      case 'edit_select_all': setSelectedTrackIds(filteredTracks.map(t => t.id)); break;
      case 'edit_select_none': setSelectedTrackIds([]); break;
      case 'edit_delete': if (selectedTrackIds.length > 0) handleDeleteTracks(selectedTrackIds); break;
      case 'edit_check_all': if (visibleColumns.includes('checkbox')) handleToggleCheckAll(); break;
      case 'edit_options': setOptionsInitialTab('general'); setIsOptionsOpen(true); break;
      case 'view_list': setViewMode('list'); break;
      case 'view_grid': setViewMode('grid'); break;
      case 'view_customize_columns':
        if (!burnModalData) {
          if (!selectedAudioCd && viewMode !== 'list') setViewMode('list');
          setCustomizeColumnsTrigger(n => n + 1);
        }
        break;
      case 'view_duplicates':
        setSelectedDevice(null);
        setDuplicateViewMode(prev => prev === 'duplicates' ? 'off' : 'duplicates');
        break;
      case 'view_exact_duplicates':
        setSelectedDevice(null);
        setDuplicateViewMode(prev => prev === 'exact' ? 'off' : 'exact');
        break;
      case 'view_group_albums': handleToggleAlbumGrouped(!isAlbumGrouped); break;
      case 'view_sort_album': handleAlbumSortChange('album'); break;
      case 'view_sort_artist': handleAlbumSortChange('artist'); break;
      case 'view_sort_year': handleAlbumSortChange('year'); break;
      case 'view_sort_genre': handleAlbumSortChange('genre'); break;
      case 'view_theme_dark': handleSaveSettings({ ...appSettings, defaultTheme: 'dark' }); break;
      case 'view_theme_light': handleSaveSettings({ ...appSettings, defaultTheme: 'light' }); break;
      case 'view_theme_system': handleSaveSettings({ ...appSettings, defaultTheme: 'system' }); break;
      case 'ctrl_play_pause': togglePlay(); break;
      case 'ctrl_stop': handleStopPlayback(); break;
      case 'ctrl_prev': handlePrevTrack(); break;
      case 'ctrl_next': handleNextTrack(); break;
      case 'ctrl_vol_up': audioEngine.setVolume(Math.min(1, audioEngine.getVolume() + 0.1)); break;
      case 'ctrl_vol_down': audioEngine.setVolume(Math.max(0, audioEngine.getVolume() - 0.1)); break;
      case 'ctrl_mute': audioEngine.setVolume(audioEngine.getVolume() > 0 ? 0 : 0.8); break;
      case 'ctrl_speed_0.5': audioEngine.setPlaybackRate(0.5); break;
      case 'ctrl_speed_0.75': audioEngine.setPlaybackRate(0.75); break;
      case 'ctrl_speed_1.0': audioEngine.setPlaybackRate(1.0); break;
      case 'ctrl_speed_1.25': audioEngine.setPlaybackRate(1.25); break;
      case 'ctrl_speed_1.5': audioEngine.setPlaybackRate(1.5); break;
      case 'ctrl_speed_2.0': audioEngine.setPlaybackRate(2.0); break;
      case 'ctrl_shuffle': setIsShuffle(prev => !prev); break;
      case 'ctrl_repeat_off': setRepeatMode('off'); break;
      case 'ctrl_repeat_all': setRepeatMode('all'); break;
      case 'ctrl_repeat_one': setRepeatMode('one'); break;
      case 'ctrl_norm': handleSaveSettings({ ...appSettings, audioNormalization: !appSettings.audioNormalization }); break;
      case 'ctrl_gain': handleSaveSettings({ ...appSettings, audioGainEnabled: !appSettings.audioGainEnabled }); break;
      case 'window_mini_player': void handleToggleMiniPlayer(); break;
      case 'window_eq': setIsEQOpen(true); break;
      case 'window_visualizer': setIsVisualizerOpen(true); break;
      case 'help_updates': setOptionsInitialTab('updates'); setIsOptionsOpen(true); break;
      case 'help_logs': void openLogDirectory(); break;
      case 'help_about': setIsAboutOpen(true); break;
      default: break;
    }
  };

  useEffect(() => {
    if (!isTauri() || (!platformInfo.isMacOS && !platformInfo.isLinux)) return;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        if (platformInfo.isLinux) {
          const { invoke } = await import('@tauri-apps/api/core');
          const hasGlobal = await invoke<boolean>('has_native_global_menu');
          setUseNativeGlobalMenu(Boolean(hasGlobal));
          if (!hasGlobal) return;
        }
        const { listen } = await import('@tauri-apps/api/event');
        unlisten = await listen<string>('native-menu-action', (event) => {
          if (typeof event.payload === 'string') {
            nativeMenuActionRef.current(event.payload);
          }
        });
      } catch (e) {
        console.warn('Native global menu init notice:', e);
      }
    })();
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  if (isMiniPlayer) {
    return (
      <MiniPlayer
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        onTogglePlay={togglePlay}
        onNextTrack={handleNextTrack}
        onPrevTrack={handlePrevTrack}
        theme={theme}
        alwaysOnTop={miniPlayerAlwaysOnTop}
        onToggleAlwaysOnTop={() => void handleToggleMiniPlayerAlwaysOnTop()}
        onExitMiniPlayer={() => void handleToggleMiniPlayer()}
      />
    );
  }

  return (
    <div 
      onDragOver={handleDragOverApp}
      onDragLeave={handleDragLeaveApp}
      onDrop={handleDropApp}
      onContextMenu={(e) => e.preventDefault()}
      className={`relative flex flex-col h-screen w-full overflow-hidden font-sans select-none transition-colors duration-200 ${
        theme === 'light' ? 'bg-white text-gray-900 light' : 'bg-[#121212] text-gray-100'
      }`}
    >
      {/* Top Header Bar */}
      <HeaderBar
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        onTogglePlay={togglePlay}
        onNextTrack={handleNextTrack}
        onPrevTrack={handlePrevTrack}
        onToggleMiniPlayer={() => void handleToggleMiniPlayer()}
        showCustomTitlebar={!(platformInfo.isLinux && useNativeGlobalMenu)}
        menuBar={
          !useNativeGlobalMenu ? (
            <MenuBar
              theme={theme}
              embedded={true}
            onNewPlaylist={() => handleCreatePlaylist()}
            onNewSmartPlaylist={() => handleCreateSmartPlaylist()}
            onNewPlaylistFolder={() => handleCreatePlaylistFolder()}
            onAddFiles={async () => {
              if (!isTauri()) return;
              const paths = await pickTauriFiles();
              if (paths && paths.length > 0) {
                handleStartImporting('Importing selected audio files...');
                await handleImportFiles(paths);
              }
            }}
            onAddFolder={async () => {
              if (!isTauri()) return;
              const dir = await pickTauriDirectory();
              if (dir) {
                handleStartImporting('Scanning selected folder...');
                const scanned = await scanTauriDirectory(dir);
                if (scanned && scanned.length > 0) {
                  await handleImportFiles(scanned);
                } else {
                  setIsImportingFiles(false);
                  setImportProgress(null);
                }
              }
            }}
            onImportPlaylistM3u={() => void handleImportPlaylistM3u()}
            canExportPlaylistM3u={Boolean(
              !selectedDevice &&
              playlists.find(p => p.id === selectedPlaylistId && (p.isFolder || p.isSmart || !p.systemType || p.systemType === 'user'))
            )}
            onExportPlaylistM3u={() => {
              const activePl = playlists.find(p => p.id === selectedPlaylistId);
              if (activePl) void handleExportPlaylistM3u(activePl);
            }}
            canExportCsv={!selectedDevice}
            onExportCsv={() => void handleExportPlaylistCsv()}
            canRefreshLibrary={Boolean(isTauri() && appSettings.defaultMusicPath)}
            onRefreshLibrary={() => void handleRefreshLibrary()}
            onResetLibrary={() => void handleResetLibrary()}
            canRevealSelectedTrack={Boolean(
              selectedTrackIds.length > 0 &&
              filteredTracks.find(t => t.id === selectedTrackIds[0])?.filePath
            )}
            onRevealSelectedTrack={() => {
              const t = filteredTracks.find(tr => tr.id === selectedTrackIds[0]);
              if (t?.filePath) void openFileLocation(t.filePath);
            }}
            canBurnPlaylist={Boolean(
              hasCdBurner &&
              !selectedDevice &&
              !selectedAudioCd &&
              filteredTracks.length > 0 &&
              playlists.some(p => p.id === selectedPlaylistId && !p.systemType)
            )}
            onBurnPlaylist={() => {
              const activePl = playlists.find(p => p.id === selectedPlaylistId);
              if (activePl) handleOpenBurnPlaylist(activePl);
            }}
            canLookupCdInfo={Boolean(selectedAudioCd)}
            onLookupCdInfo={() => {
              if (selectedAudioCd) setCdLookupTrigger(n => n + 1);
            }}
            canEjectDevice={Boolean(selectedDevice || selectedAudioCd)}
            onEjectDevice={() => {
              if (selectedDevice) void handleEjectDevice(selectedDevice.mountPoint);
              else if (selectedAudioCd) void handleEjectAudioCd(selectedAudioCd.drivePath);
            }}
            onExitApp={() => void tauriClose()}
            hasSelection={selectedTrackIds.length > 0}
            onGetInfo={() => {
              const selected = filteredTracks.filter(t => selectedTrackIds.includes(t.id));
              if (selected.length > 0) handleOpenGetInfo(selected.length === 1 ? selected[0] : selected, filteredTracks);
            }}
            canGetSongInfo={
              !selectedAudioCd &&
              !burnModalData &&
              (selectedTrackIds.length > 0 ||
                (visibleColumns.includes('checkbox') &&
                  checkedTrackIds.size > 0 &&
                  filteredTracks.some(t => checkedTrackIds.has(t.id))))
            }
            onGetSongInfo={() => {
              const selectedSet = new Set(selectedTrackIds);
              const useChecks = visibleColumns.includes('checkbox') && checkedTrackIds.size > 0;
              const targets = filteredTracks.filter(
                t => selectedSet.has(t.id) || (useChecks && checkedTrackIds.has(t.id))
              );
              if (targets.length > 0) setSongInfoLookupTracks(targets);
            }}
            onSelectAll={() => setSelectedTrackIds(filteredTracks.map(t => t.id))}
            onSelectNone={() => setSelectedTrackIds([])}
            onDeleteSelected={() => {
              if (selectedTrackIds.length > 0) handleDeleteTracks(selectedTrackIds);
            }}
            canToggleCheckAll={visibleColumns.includes('checkbox')}
            onToggleCheckAll={handleToggleCheckAll}
            onOpenOptions={() => {
              setOptionsInitialTab('general');
              setIsOptionsOpen(true);
            }}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            canCustomizeColumns={!burnModalData}
            onCustomizeColumns={() => {
              if (!selectedAudioCd && viewMode !== 'list') setViewMode('list');
              setCustomizeColumnsTrigger(n => n + 1);
            }}
            isAlbumGrouped={isAlbumGrouped}
            onToggleAlbumGrouped={handleToggleAlbumGrouped}
            albumSortField={albumSortField}
            onAlbumSortChange={handleAlbumSortChange}
            duplicateViewMode={duplicateViewMode}
            onDuplicateViewModeChange={(mode) => {
              setSelectedDevice(null);
              setDuplicateViewMode(mode);
            }}
            themePreference={appSettings.defaultTheme}
            onThemePreferenceChange={(pref) => handleSaveSettings({ ...appSettings, defaultTheme: pref })}
            isPlaying={isPlaying}
            onTogglePlay={togglePlay}
            onStopPlayback={handleStopPlayback}
            onPrevTrack={handlePrevTrack}
            onNextTrack={handleNextTrack}
            volume={audioEngine.getVolume()}
            onVolumeUp={() => audioEngine.setVolume(Math.min(1, audioEngine.getVolume() + 0.1))}
            onVolumeDown={() => audioEngine.setVolume(Math.max(0, audioEngine.getVolume() - 0.1))}
            onToggleMute={() => audioEngine.setVolume(audioEngine.getVolume() > 0 ? 0 : 0.8)}
            playbackRate={audioEngine.getPlaybackRate()}
            onPlaybackRateChange={(rate) => audioEngine.setPlaybackRate(rate)}
            isShuffle={isShuffle}
            onToggleShuffle={() => setIsShuffle(!isShuffle)}
            repeatMode={repeatMode}
            onSetRepeatMode={setRepeatMode}
            audioNormalization={appSettings.audioNormalization}
            onToggleAudioNormalization={() =>
              handleSaveSettings({ ...appSettings, audioNormalization: !appSettings.audioNormalization })
            }
            audioGainEnabled={Boolean(appSettings.audioGainEnabled)}
            onToggleAudioGain={() =>
              handleSaveSettings({ ...appSettings, audioGainEnabled: !appSettings.audioGainEnabled })
            }
            onMinimize={() => void tauriMinimize()}
            onMaximize={() => void tauriMaximize()}
            onToggleMiniPlayer={() => void handleToggleMiniPlayer()}
            onOpenEQ={() => setIsEQOpen(true)}
            onOpenVisualizer={() => setIsVisualizerOpen(true)}
            onCheckForUpdates={() => {
              setOptionsInitialTab('updates');
              setIsOptionsOpen(true);
            }}
            onOpenLogDirectory={() => void openLogDirectory()}
            onOpenAbout={() => setIsAboutOpen(true)}
            />
          ) : undefined
        }
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        isShuffle={isShuffle}
        onToggleShuffle={() => setIsShuffle(!isShuffle)}
        repeatMode={repeatMode}
        onToggleRepeat={() => {
          if (repeatMode === 'off') setRepeatMode('all');
          else if (repeatMode === 'all') setRepeatMode('one');
          else setRepeatMode('off');
        }}
        onOpenEQ={() => setIsEQOpen(true)}
        onOpenVisualizer={() => setIsVisualizerOpen(true)}
        onUpdateRating={handleUpdateRating}
        theme={theme}
        onToggleTheme={toggleTheme}
        deviceSyncProgress={deviceSyncProgress}
        importProgress={importProgress}
        isImporting={isImportingFiles}
        onStopDeviceSync={handleStopDeviceSync}
        onCancelImport={handleCancelImport}
      />

      {/* Main Content Area: Sidebar + Active View */}
      <div className="flex-1 flex overflow-hidden relative">
        <div style={{ width: `${sidebarWidth}px` }} className="flex shrink-0 h-full relative">
          <Sidebar
            playlists={playlists}
            selectedPlaylistId={selectedDevice || selectedAudioCd || burnModalData ? '' : selectedPlaylistId}
            onSelectPlaylist={(id) => {
              setSelectedDevice(null);
              setSelectedAudioCd(null);
              setIsBurnViewOpen(false);
              setSelectedPlaylistId(id);
              if (id === 'lib_party_shuffle') {
                setPartyShuffleSeed(Date.now());
              }
            }}
            onCreatePlaylist={handleCreatePlaylist}
            onCreatePlaylistFolder={handleCreatePlaylistFolder}
            onCreatePlaylistInFolder={(pId) => handleCreatePlaylist(pId)}
            onCreateSmartPlaylistInFolder={(pId) => handleCreateSmartPlaylist(pId)}
            editingPlaylistId={editingPlaylistId}
            onSetEditingPlaylistId={setEditingPlaylistId}
            onToggleFolderCollapse={handleToggleFolderCollapse}
            onMovePlaylistToFolder={handleMovePlaylistToFolder}
            onCreateSmartPlaylist={() => handleCreateSmartPlaylist()}
            onEditSmartPlaylist={handleEditSmartPlaylist}
            onRenamePlaylist={handleRenamePlaylist}
            onDeletePlaylist={handleDeletePlaylist}
            onExportPlaylistM3u={handleExportPlaylistM3u}
            onImportPlaylistM3u={handleImportPlaylistM3u}
            onBurnPlaylistToCd={hasCdBurner ? handleOpenBurnPlaylist : undefined}
            onDropTracksToPlaylist={handleDropTracksToPlaylist}
            onReorderPlaylists={handleReorderPlaylists}
            onImportFiles={handleImportFiles}
            onStartImporting={handleStartImporting}
            trackCounts={trackCounts}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            onTogglePlay={togglePlay}
            onOpenGetInfo={handleOpenGetInfo}
            theme={theme}
            sidebarWidth={sidebarWidth}
            devices={connectedDevices}
            selectedDeviceId={selectedDevice?.id}
            onSelectDevice={(dev) => {
              setSelectedAudioCd(null);
              setIsBurnViewOpen(false);
              setSelectedDevice(dev);
            }}
            onEjectDevice={handleEjectDevice}
            onDropTracksToDevice={handleDropTracksToDevice}
            audioCds={audioCds}
            selectedAudioCdId={selectedAudioCd?.id}
            onSelectAudioCd={(cd) => {
              setSelectedDevice(null);
              setIsBurnViewOpen(false);
              setSelectedAudioCd(cd);
            }}
            onEjectAudioCd={handleEjectAudioCd}
            onLookupAudioCd={(cd) => {
              setSelectedDevice(null);
              setSelectedAudioCd(cd);
              setCdLookupTrigger(n => n + 1);
            }}
            onOpenAudioCdInfo={(cd) => {
              setSelectedDevice(null);
              setSelectedAudioCd(cd);
              setCdInfoTrigger(n => n + 1);
            }}
            blankBurners={blankBurners}
            selectedBlankBurnerId={isBurnViewOpen ? (sessionBurnQueue.burnerId || blankBurners[0]?.id || null) : null}
            burnQueueCount={sessionBurnQueue.tracks.length}
            onSelectBlankBurner={(burner) => {
              setSelectedDevice(null);
              setSelectedAudioCd(null);
              setSessionBurnQueue(prev => ({
                playlistName: prev.playlistName || 'ClassiTunes CD',
                tracks: prev.tracks,
                burnerId: burner.id,
                burnedFilePaths: prev.burnedFilePaths,
              }));
              setIsBurnViewOpen(true);
            }}
            onEjectBlankBurner={(devicePath) => {
              setBlankBurners(prev => prev.filter(b => b.devicePath !== devicePath));
              setSessionBurnQueue(prev => ({ ...prev, burnedFilePaths: [] }));
              void ejectAudioCd(devicePath).catch(() => {});
              setTimeout(() => { void refreshDevices(); }, 1500);
            }}
            externalDragTargetId={
              externalDragTarget?.kind === 'playlist'
                ? externalDragTarget.id
                : externalDragTarget?.kind === 'device'
                  ? `device-${externalDragTarget.id}`
                  : externalDragTarget?.kind === 'library'
                    ? externalDragTarget.id
                    : null
            }
            externalDragBlockedPlaylistId={
              externalDragTarget?.kind === 'smart-blocked' ? externalDragTarget.id : null
            }
          />
          {/* Resize handle */}
          <div
            className="absolute top-0 right-0 w-1.5 h-full cursor-col-resize hover:bg-blue-500/50 transition-colors z-20"
            onMouseDown={() => setIsResizingSidebar(true)}
          />
        </div>

        {/* Main Content Area: Sidebar + Active View */}
        <main className={`flex-1 flex flex-col overflow-hidden relative transition-colors duration-200 ${
          theme === 'light' ? 'bg-white' : 'bg-[#121212]'
        }`}>
          {burnModalData ? (
            <Suspense fallback={null}>
              <BurnCdView
                playlistName={burnModalData.playlistName}
                initialTracks={burnModalData.tracks}
                preferredBurnerId={burnModalData.burnerId}
                burnedFilePaths={sessionBurnQueue.burnedFilePaths}
                theme={theme}
                appSettings={appSettings}
                onQueueChange={(nextTitle, nextTracks) => {
                  setSessionBurnQueue(prev => ({
                    ...prev,
                    playlistName: nextTitle,
                    tracks: nextTracks,
                  }));
                }}
                onMarkTracksBurned={(paths) => {
                  setSessionBurnQueue(prev => ({
                    ...prev,
                    burnedFilePaths: Array.from(new Set([...prev.burnedFilePaths, ...paths])),
                  }));
                }}
                onOpenBurnSettings={() => {
                  setOptionsInitialTab('cd');
                  setIsOptionsOpen(true);
                }}
                onClose={() => setIsBurnViewOpen(false)}
              />
            </Suspense>
          ) : selectedAudioCd ? (
            <Suspense fallback={null}>
              <AudioCdView
                cdDrive={selectedAudioCd}
                theme={theme}
                appSettings={appSettings}
                currentTrack={currentTrack}
                isPlaying={isPlaying}
                loadingTrackNumber={loadingCdTrackNumber}
                lookupTrigger={cdLookupTrigger}
                infoTrigger={cdInfoTrigger}
                playFirstTrigger={cdPlayFirstTrigger}
                openColumnsTrigger={customizeColumnsTrigger}
                activeRipSession={cdRipSession}
                onRipSessionStart={(discId, trackNumbers) => {
                  if (currentTrack?.id.startsWith(`cd-${discId}-`)) {
                    setCurrentTrack(null);
                    setIsPlaying(false);
                    audioEngine.stop();
                  }
                  setCdRipSession({
                    isRipping: true,
                    discId,
                    progress: null,
                    completedTracks: [],
                    rippingTrackNumbers: trackNumbers,
                  });
                }}
                onRipSessionEnd={() => {
                  setCdRipSession((prev) => ({ ...prev, isRipping: false }));
                }}
                onPlayCdTrack={handlePlayCdTrack}
                onTogglePlayPause={togglePlay}
                onEjectCd={handleEjectAudioCd}
                onOpenCdSettings={() => {
                  setOptionsInitialTab('cd');
                  setIsOptionsOpen(true);
                }}
                onRipComplete={(rippedFiles) => {
                  const remaining = rippedFiles.filter((p) => {
                    const norm = p.trim().toLowerCase();
                    if (importedRippedPathsRef.current.has(norm)) return false;
                    importedRippedPathsRef.current.add(norm);
                    return true;
                  });
                  if (remaining.length > 0) {
                    void handleImportFiles(remaining, undefined, true, true);
                  }
                }}
                onUpdateCdCover={(discId, nextCoverUrl) => {
                  const resolved = resolveNativeCoverUrlSync(nextCoverUrl) || nextCoverUrl;
                  clearCachedArtwork();
                  setCurrentTrack(prev =>
                    prev && prev.id.startsWith(`cd-${discId}-`)
                      ? { ...prev, coverUrl: resolved }
                      : prev
                  );
                }}
                onRowDensityChange={(density) => {
                  handleSaveSettings({ ...appSettings, listViewDensity: density });
                }}
                onSelectedTracksChange={handleCdSelectedTracksChange}
              />
            </Suspense>
          ) : selectedDevice ? (
            <Suspense fallback={null}>
              <DeviceManagerView
                device={selectedDevice}
                tracks={tracks}
                playlists={playlists}
                currentTrack={currentTrack}
                isPlaying={isPlaying}
                onPlayTrack={playTrack}
                onTogglePlay={togglePlay}
                onStopPlayback={handleStopPlayback}
                onOpenGetInfo={handleOpenGetInfo}
                onTrackContextMenu={handleTrackContextMenu}
                onAddTrackToPlaylist={handleAddTrackToPlaylist}
                onEjectDevice={handleEjectDevice}
                onRefreshDevices={refreshDevices}
                theme={theme}
                checkedTrackIds={checkedTrackIds}
                isCheckboxColumnVisible={visibleColumns.includes('checkbox')}
                onDeviceTracksChange={setSelectedDeviceTracks}
                deviceCheckedTrackIds={deviceCheckedTrackIds}
                onDeviceCheckedTrackIdsChange={setDeviceCheckedTrackIds}
                searchQuery={searchQuery}
              />
            </Suspense>
          ) : (
            <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
              {duplicateViewMode !== 'off' && (
                <div
                  className={`px-3 py-1.5 flex items-center justify-between text-xs border-b shrink-0 ${
                    theme === 'light'
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-amber-500/10 border-amber-500/20 text-amber-200'
                  }`}
                >
                  <span>
                    Showing <strong>{filteredTracks.length}</strong>{' '}
                    {duplicateViewMode === 'exact'
                      ? 'exact duplicate items (same Title, Artist, and Album)'
                      : 'duplicate items (same Title and Artist)'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setDuplicateViewMode('off')}
                    className={`px-2.5 py-0.5 rounded font-medium text-[11px] cursor-pointer ${
                      theme === 'light'
                        ? 'bg-amber-200/80 hover:bg-amber-300 text-amber-950'
                        : 'bg-amber-500/20 hover:bg-amber-500/35 text-amber-100'
                    }`}
                  >
                    Show All Items
                  </button>
                </div>
              )}
              {viewMode === 'list' && (
                <ListView
                  tracks={filteredTracks}
                  openColumnsTrigger={customizeColumnsTrigger}
                  playbackMeta={playbackMeta}
                  currentTrack={currentTrack}
                  isPlaying={isPlaying}
                  playlists={playlists}
                  onPlayTrack={playTrack}
                  onUpdateRating={handleUpdateRating}
                  onOpenGetInfo={handleOpenGetInfo}
                  onDeleteTrack={handleDeleteTrack}
                  onDeleteTracks={handleDeleteTracks}
                  onAddTrackToPlaylist={handleAddTrackToPlaylist}
                  onTrackContextMenu={handleTrackContextMenu}
                  onImportFiles={handleImportFiles}
                  onStartImporting={handleStartImporting}
                  theme={theme}
                  selectedTrackIds={selectedTrackIds}
                  missingTrackIds={activeMissingTrackIds}
                  onSelectionChange={handleSelectionChange}
                  searchQuery={searchQuery}
                  onClearSearch={handleClearSearch}
                  checkedTrackIds={checkedTrackIds}
                  onToggleCheckTrack={handleToggleCheckTrack}
                  onToggleCheckAll={handleToggleCheckAll}
                  visibleColumns={visibleColumns}
                  onVisibleColumnsChange={handleVisibleColumnsChange}
                  rowDensity={appSettings.listViewDensity || 'normal'}
                  onRowDensityChange={(density) =>
                    handleSaveSettings({ ...appSettings, listViewDensity: density })
                  }
                  onSortedTracksChange={handleListSortedTracksChange}
                  selectedPlaylist={playlists.find(p => p.id === selectedPlaylistId) || null}
                />
              )}

              {viewMode === 'grid' && (
                <AlbumGridView
                  albums={albums}
                  currentTrack={currentTrack}
                  isPlaying={isPlaying}
                  onPlayTrack={playTrack}
                  onUpdateRating={handleUpdateRating}
                  onOpenGetInfo={handleOpenGetInfo}
                  onDeleteTrack={handleDeleteTrack}
                  onDeleteTracks={handleDeleteTracks}
                  onTrackContextMenu={handleTrackContextMenu}
                  onBackgroundContextMenu={handleAlbumBackgroundContextMenu}
                  onImportFiles={handleImportFiles}
                  onStartImporting={handleStartImporting}
                  theme={theme}
                  searchQuery={searchQuery}
                  onClearSearch={handleClearSearch}
                  selectedTrackIds={selectedTrackIds}
                  onSelectionChange={handleSelectionChange}
                  albumSortField={albumSortField}
                  onAlbumSortChange={handleAlbumSortChange}
                  isAlbumGrouped={isAlbumGrouped}
                  onToggleAlbumGrouped={handleToggleAlbumGrouped}
                  selectedPlaylist={playlists.find(p => p.id === selectedPlaylistId) || null}
                />
              )}
            </div>
          )}

          {/* Contextual External File Drag & Drop Overlay (confined to main pane so Sidebar playlists remain visible) */}
          {isDraggingOverApp && (() => {
            const activePl = playlists.find(p => p.id === selectedPlaylistId);
            const isActiveUserPlaylist = Boolean(
              !selectedDevice &&
              activePl &&
              (!activePl.systemType || activePl.systemType === 'user') &&
              !activePl.isSmart &&
              !activePl.isFolder
            );
            let headline = 'Drop Audio Files to Import into Library';
            let subtext = 'Drop onto any playlist in the Sidebar, or drop here to import into your Library';
            let isBlocked = false;

            if (externalDragTarget?.kind === 'playlist') {
              headline = `Drop to Add to "${externalDragTarget.name}"`;
              subtext = 'Songs already in your Library will be linked without duplicating';
            } else if (externalDragTarget?.kind === 'smart-blocked') {
              headline = `"${externalDragTarget.name}" is a Smart Playlist`;
              subtext = 'Smart Playlists update automatically from rules — drop onto a regular playlist or Library instead';
              isBlocked = true;
            } else if (externalDragTarget?.kind === 'device') {
              headline = `Drop to Sync to "${externalDragTarget.name}"`;
              subtext = 'Imports into Library and transfers to the selected device';
            } else if (externalDragTarget?.kind === 'library') {
              headline = 'Drop Audio Files to Import into Library';
              subtext = 'Supports MP3, WAV, FLAC, M4A, AAC, OGG, AIFF, and M3U/M3U8 playlists';
            } else if (selectedDevice) {
              headline = `Drop to Sync to "${selectedDevice.name}"`;
              subtext = 'Imports into Library and transfers to the connected device';
            } else if (isActiveUserPlaylist && activePl) {
              headline = `Drop to Add to "${activePl.name}"`;
              subtext = 'Songs already in your Library will be linked without duplicating';
            }

            return (
              <div
                className={`absolute inset-0 z-40 flex flex-col items-center justify-center p-8 pointer-events-none animate-in fade-in duration-100 border-2 border-dashed m-2 rounded-xl ${
                  isBlocked
                    ? 'bg-red-950/75 border-red-400/70 text-white backdrop-blur-sm'
                    : 'bg-indigo-950/80 border-blue-400/70 text-white backdrop-blur-sm'
                }`}
              >
                <Upload className={`w-14 h-14 mb-3 ${isBlocked ? 'text-red-300' : 'text-blue-300 animate-bounce'}`} />
                <h2 className="text-xl font-bold tracking-tight text-center">{headline}</h2>
                <p className={`text-xs mt-2 text-center max-w-md ${isBlocked ? 'text-red-200' : 'text-indigo-200'}`}>
                  {subtext}
                </p>
              </div>
            );
          })()}
        </main>
      </div>

      {/* Right Click Context Menu */}
      <ContextMenu
        contextMenu={contextMenu}
        onClose={() => setContextMenu(null)}
        isPlaying={isPlaying}
        currentTrack={currentTrack}
        playlists={playlists}
        devices={connectedDevices}
        onImportToDevice={handleDropTracksToDevice}
        onBurnTracksToCd={hasCdBurner ? (selectedForBurn) => {
          const activePl = playlists.find(p => p.id === selectedPlaylistId);
          setSessionBurnQueue(prev => ({
            playlistName: prev.tracks.length > 0 ? prev.playlistName : (activePl?.name || 'ClassiTunes CD'),
            tracks: [...prev.tracks, ...selectedForBurn],
            burnerId: prev.burnerId,
            burnedFilePaths: prev.burnedFilePaths,
          }));
          setIsBurnViewOpen(true);
        } : undefined}
        onPlayTrack={playTrack}
        onTogglePlay={togglePlay}
        onOpenGetInfo={handleOpenGetInfo}
        onGetSongInfo={!selectedDevice ? (targets) => setSongInfoLookupTracks(targets) : undefined}
        onUpdateRating={handleUpdateRating}
        onAddTrackToPlaylist={handleAddTrackToPlaylist}
        onCreatePlaylistWithTrack={handleCreatePlaylistWithTrack}
        onDeleteTrack={handleDeleteTrack}
        onDeleteTracks={handleDeleteTracks}
        selectedTrackIds={selectedTrackIds}
        checkedTrackIds={checkedTrackIds}
        isCheckboxVisible={visibleColumns.includes('checkbox')}
        onCreatePlaylistWithTracks={handleCreatePlaylistWithTracks}
        tracks={filteredTracks}
        theme={theme}
        isDeviceContext={!!selectedDevice}
        isSmartPlaylist={!selectedDevice && Boolean(playlists.find(p => p.id === selectedPlaylistId)?.isSmart)}
        isAlbumView={viewMode === 'grid'}
        albumSortField={albumSortField}
        onAlbumSortChange={handleAlbumSortChange}
        isAlbumGrouped={isAlbumGrouped}
        onToggleAlbumGrouped={handleToggleAlbumGrouped}
        onPlayAllAlbums={() => {
          if (albums.length > 0 && albums[0].tracks.length > 0) {
            const allTracks = albums.flatMap(a => a.tracks);
            playTrack(allTracks[0], allTracks);
          }
        }}
        onShuffleAllAlbums={() => {
          if (albums.length > 0) {
            const allTracks = albums.flatMap(a => a.tracks);
            const shuffled = [...allTracks].sort(() => Math.random() - 0.5);
            if (shuffled.length > 0) {
              playTrack(shuffled[0], shuffled);
            }
          }
        }}
        onSelectAllAlbums={() => {
          if (viewMode === 'grid') {
            const allTrackIds = albums.flatMap(a => a.tracks.map(t => t.id));
            handleSelectionChange(allTrackIds);
          }
        }}
      />

      {/* Bottom Status Bar */}
      <StatusBar
        tracks={statusBarTracks}
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        onOpenEQ={() => setIsEQOpen(true)}
        onOpenVisualizer={() => setIsVisualizerOpen(true)}
        onOpenAbout={() => setIsAboutOpen(true)}
        onOpenOptions={() => {
          setOptionsInitialTab('general');
          setIsOptionsOpen(true);
        }}
        isShuffle={isShuffle}
        onToggleShuffle={() => setIsShuffle(!isShuffle)}
        repeatMode={repeatMode}
        onToggleRepeat={() => {
          if (repeatMode === 'off') setRepeatMode('all');
          else if (repeatMode === 'all') setRepeatMode('one');
          else setRepeatMode('off');
        }}
        theme={theme}
        onExportCsv={handleExportPlaylistCsv}
        isDeviceView={Boolean(selectedDevice)}
        hideMenuBarButtons={true}
      />

      {/* File Parsing Loading Overlay */}
      {isImportingFiles && (
        <div className="absolute inset-0 z-50 bg-black/80 backdrop-blur-md flex flex-col items-center justify-center text-white p-8 animate-in fade-in duration-150">
          <div className="relative mb-3">
            <Disc className="w-14 h-14 text-cyan-400 animate-spin" />
            <div className="absolute inset-0 rounded-full bg-cyan-400/20 blur-xl animate-pulse" />
          </div>
          <p className="text-base font-bold tracking-wide">
            {importProgress?.phase === 'importing'
              ? 'Importing Music to ClassiTunes...'
              : 'Scanning Your Music Library...'}
          </p>
          
          <div className="flex flex-col items-center mt-3 w-80">
            {importProgress?.phase === 'importing' ? (
              <>
                <div className="w-full bg-gray-800/80 h-2.5 rounded-full overflow-hidden border border-gray-700/80 shadow-inner">
                  <div 
                    className="bg-gradient-to-r from-cyan-500 to-blue-500 h-full transition-all duration-200 rounded-full"
                    style={{ width: `${Math.round((importProgress.current / importProgress.total) * 100)}%` }}
                  />
                </div>
                <p className="text-xs text-cyan-300 mt-2.5 font-mono font-medium text-center truncate max-w-full px-2">
                  {importProgress.statusText || `Processing ${importProgress.current} of ${importProgress.total} tracks (${Math.round((importProgress.current / importProgress.total) * 100)}%)`}
                </p>
              </>
            ) : (
              <>
                <div className="w-full bg-gray-800/80 h-2.5 rounded-full overflow-hidden border border-gray-700/80 relative">
                  <div className="bg-gradient-to-r from-cyan-500 via-blue-500 to-indigo-500 h-full w-1/2 rounded-full animate-shimmer" />
                </div>
                <p className="text-xs text-cyan-300 mt-2.5 font-mono font-medium text-center truncate max-w-full px-2 animate-pulse">
                  {importProgress?.statusText || 'Scanning directory for audio files...'}
                </p>
              </>
            )}
            <p className="text-[11px] text-gray-400 mt-2 text-center">
              {importProgress && importProgress.total > 0 
                ? 'Please wait while metadata and audio tags are indexed' 
                : 'Traversing folders and discovering music files...'}
            </p>
          </div>
        </div>
      )}

      {/* Dialog Modals (Lazy Loaded on demand with zero memory overhead when idle) */}
      <Suspense fallback={null}>
        {isEQOpen && (
          <EqualizerModal
            isOpen={isEQOpen}
            onClose={() => setIsEQOpen(false)}
          />
        )}

        {isVisualizerOpen && (
          <VisualizerModal
            isOpen={isVisualizerOpen}
            onClose={() => setIsVisualizerOpen(false)}
            trackTitle={currentTrack?.title}
            artistName={currentTrack?.artist}
          />
        )}

        {!!editingTracks && editingTracks.length > 0 && (
          <GetInfoModal
            track={editingTracks?.[0] || null}
            tracks={editingTracks}
            navigationTracks={getInfoNavTracks || filteredTracks}
            isOpen={!!editingTracks && editingTracks.length > 0}
            onClose={() => {
              setEditingTracks(null);
              setGetInfoNavTracks(undefined);
            }}
            onSaveTrack={handleSaveTrack}
            onSaveTracks={handleSaveTracks}
            theme={theme}
          />
        )}

        {isSmartPlaylistOpen && (
          <SmartPlaylistModal
            isOpen={isSmartPlaylistOpen}
            onClose={() => setIsSmartPlaylistOpen(false)}
            onSave={handleSaveSmartPlaylist}
            initialPlaylist={editingSmartPlaylist}
          />
        )}

        {isAboutOpen && (
          <AboutModal
            isOpen={isAboutOpen}
            onClose={() => setIsAboutOpen(false)}
            theme={theme}
          />
        )}

        {isOptionsOpen && (
          <OptionsModal
            isOpen={isOptionsOpen}
            onClose={() => setIsOptionsOpen(false)}
            initialTab={optionsInitialTab}
            settings={appSettings}
            onSave={handleSaveSettings}
            theme={theme}
            trackCount={tracks.length}
            onScanMusic={handleScanMusic}
            onRefreshLibrary={handleRefreshLibrary}
            onResetLibrary={handleResetLibrary}
          />
        )}
      </Suspense>

      {deleteRequest && (
        <div className="fixed inset-0 z-[100] bg-black/60 flex items-center justify-center p-4" onClick={() => finishDeleteRequest('cancel')}>
          <div className={`w-full max-w-md rounded-xl border shadow-2xl p-5 ${theme === 'light' ? 'bg-white border-gray-300 text-gray-900' : 'bg-[#1c1c1c] border-[#3a3a3a] text-gray-100'}`} onClick={e => e.stopPropagation()}>
            <div className={`${platformInfo.isMacOS || platformInfo.isLinux ? 'grid grid-cols-[1fr_auto_1fr]' : 'flex justify-between'} items-center mb-2.5 pb-2 border-b border-black/10 dark:border-white/10`}>
              {(platformInfo.isMacOS || platformInfo.isLinux) && (
                <div className="flex items-center justify-start">
                  {isMac && (
                    <button
                      type="button"
                      onClick={() => finishDeleteRequest('cancel')}
                      className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer shrink-0 transition-opacity"
                      title="Cancel"
                    >
                      <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                    </button>
                  )}
                </div>
              )}
              <div className={`flex items-center gap-2 ${platformInfo.isMacOS || platformInfo.isLinux ? 'justify-center' : ''}`}>
                <h3 className="text-sm font-semibold">Delete {deleteRequest.ids.length === 1 ? 'Song' : 'Songs'}</h3>
              </div>
              <div className="flex items-center justify-end">
                {!isMac && (
                  <button
                    type="button"
                    onClick={() => finishDeleteRequest('cancel')}
                    className={`p-1 rounded transition-colors ${theme === 'light' ? 'hover:bg-gray-200 text-gray-500' : 'hover:bg-white/10 text-gray-400 hover:text-white'}`}
                    title="Cancel"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
            <p className={`text-xs leading-5 mb-4 ${theme === 'light' ? 'text-gray-600' : 'text-gray-400'}`}>
              What would you like to delete? You can remove the {deleteRequest.ids.length === 1 ? 'song' : 'songs'} from the ClassiTunes library only, or delete the physical file{deleteRequest.ids.length === 1 ? '' : 's'} as well.
            </p>
            <div className="flex flex-col gap-2">
              <button onClick={() => finishDeleteRequest('library')} className="px-3 py-2 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white">Remove from Library Only</button>
              <button onClick={() => finishDeleteRequest('file')} className="px-3 py-2 rounded-md text-xs font-medium bg-red-600 hover:bg-red-500 text-white">Delete Library Entry and File</button>
              <button onClick={() => finishDeleteRequest('cancel')} className={`px-3 py-2 rounded-md text-xs font-medium border ${theme === 'light' ? 'border-gray-300 hover:bg-gray-100' : 'border-[#444] hover:bg-[#2a2a2a]'}`}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      {duplicateAddRequest && (
        <div className="fixed inset-0 z-[100] bg-black/60 flex items-center justify-center p-4" onClick={() => confirmDuplicateAdd(false)}>
          <div className={`w-full max-w-md rounded-xl border shadow-2xl p-5 ${theme === 'light' ? 'bg-white border-gray-300 text-gray-900' : 'bg-[#1c1c1c] border-[#3a3a3a] text-gray-100'}`} onClick={e => e.stopPropagation()}>
            <div className={`${platformInfo.isMacOS || platformInfo.isLinux ? 'grid grid-cols-[1fr_auto_1fr]' : 'flex justify-between'} items-center mb-2.5 pb-2 border-b border-black/10 dark:border-white/10`}>
              {(platformInfo.isMacOS || platformInfo.isLinux) && (
                <div className="flex items-center justify-start">
                  {isMac && (
                    <button
                      type="button"
                      onClick={() => confirmDuplicateAdd(false)}
                      className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer shrink-0 transition-opacity"
                      title="Cancel"
                    >
                      <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                    </button>
                  )}
                </div>
              )}
              <div className={`flex items-center gap-2 ${platformInfo.isMacOS || platformInfo.isLinux ? 'justify-center' : ''}`}>
                <h3 className="text-sm font-semibold">Duplicate {duplicateAddRequest.duplicateCount === 1 ? 'Song' : 'Songs'}</h3>
              </div>
              <div className="flex items-center justify-end">
                {!isMac && (
                  <button
                    type="button"
                    onClick={() => confirmDuplicateAdd(false)}
                    className={`p-1 rounded transition-colors ${theme === 'light' ? 'hover:bg-gray-200 text-gray-500' : 'hover:bg-white/10 text-gray-400 hover:text-white'}`}
                    title="Cancel"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
            <p className={`text-xs leading-5 mb-4 ${theme === 'light' ? 'text-gray-600' : 'text-gray-400'}`}>
              {duplicateAddRequest.duplicateCount === 1 && duplicateAddRequest.duplicateTitle
                ? `"${duplicateAddRequest.duplicateTitle}" is already in "${duplicateAddRequest.targetName}". Do you want to continue adding it?`
                : `${duplicateAddRequest.duplicateCount} of these songs ${duplicateAddRequest.duplicateCount === 1 ? 'is' : 'are'} already in "${duplicateAddRequest.targetName}". Do you want to continue adding?`}
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => confirmDuplicateAdd(false)} className={`px-3 py-2 rounded-md text-xs font-medium border ${theme === 'light' ? 'border-gray-300 hover:bg-gray-100' : 'border-[#444] hover:bg-[#2a2a2a]'}`}>Cancel</button>
              <button onClick={() => confirmDuplicateAdd(true)} className="px-3 py-2 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white">Continue Adding</button>
            </div>
          </div>
        </div>
      )}
      {ffmpegInstallPrompt && (
        <div
          className="fixed inset-0 z-[100] bg-black/60 flex items-center justify-center p-4"
          onClick={() => { if (!ffmpegInstallPrompt.installing) setFfmpegInstallPrompt(null); }}
        >
          <div
            className={`w-full max-w-md rounded-xl border shadow-2xl p-5 ${theme === 'light' ? 'bg-white border-gray-300 text-gray-900' : 'bg-[#1c1c1c] border-[#3a3a3a] text-gray-100'}`}
            onClick={e => e.stopPropagation()}
          >
            <div className={`${platformInfo.isMacOS || platformInfo.isLinux ? 'grid grid-cols-[1fr_auto_1fr]' : 'flex justify-between'} items-center mb-2.5 pb-2 border-b border-black/10 dark:border-white/10`}>
              {(platformInfo.isMacOS || platformInfo.isLinux) && (
                <div className="flex items-center justify-start">
                  {isMac && !ffmpegInstallPrompt.installing && (
                    <button
                      type="button"
                      onClick={() => setFfmpegInstallPrompt(null)}
                      className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer shrink-0 transition-opacity"
                      title="Close"
                    >
                      <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                    </button>
                  )}
                </div>
              )}
              <div className={`flex items-center gap-2 ${platformInfo.isMacOS || platformInfo.isLinux ? 'justify-center' : ''}`}>
                <h3 className="text-sm font-semibold">FFmpeg Required for WMA Import</h3>
              </div>
              <div className="flex items-center justify-end">
                {!isMac && !ffmpegInstallPrompt.installing && (
                  <button
                    type="button"
                    onClick={() => setFfmpegInstallPrompt(null)}
                    className={`p-1 rounded transition-colors ${theme === 'light' ? 'hover:bg-gray-200 text-gray-500' : 'hover:bg-white/10 text-gray-400 hover:text-white'}`}
                    title="Close"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
            <p className={`text-xs leading-5 mb-3 ${theme === 'light' ? 'text-gray-600' : 'text-gray-400'}`}>
              FFmpeg is required on {platformInfo.isMacOS ? 'macOS' : 'Linux'} to convert and import WMA files into M4A in ClassiTunes.
            </p>
            {ffmpegInstallPrompt.error && (
              <p className="text-[11px] text-red-500 mb-3 whitespace-pre-wrap">{ffmpegInstallPrompt.error}</p>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={ffmpegInstallPrompt.installing}
                onClick={() => setFfmpegInstallPrompt(null)}
                className={`px-3 py-2 rounded-md text-xs font-medium border ${theme === 'light' ? 'border-gray-300 hover:bg-gray-100' : 'border-[#444] hover:bg-[#2a2a2a]'} disabled:opacity-50`}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={ffmpegInstallPrompt.installing}
                onClick={async () => {
                  const { failedWmaPaths, targetPlaylistId } = ffmpegInstallPrompt;
                  setFfmpegInstallPrompt(prev => prev ? { ...prev, installing: true, error: undefined } : null);
                  const res = await installFfmpeg();
                  if (res.success) {
                    setFfmpegInstallPrompt(null);
                    void handleImportFiles(failedWmaPaths, targetPlaylistId, true);
                  } else {
                    setFfmpegInstallPrompt(prev => prev ? { ...prev, installing: false, error: res.message } : null);
                  }
                }}
                className="px-3 py-2 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50"
              >
                {ffmpegInstallPrompt.installing ? 'Installing FFmpeg...' : 'Install FFmpeg'}
              </button>
            </div>
          </div>
        </div>
      )}
      {songInfoLookupTracks && songInfoLookupTracks.length > 0 && (
        <Suspense fallback={null}>
          <GetSongInfoModal
            tracks={songInfoLookupTracks}
            theme={theme}
            onClose={() => setSongInfoLookupTracks(null)}
            onApply={handleSaveTracks}
          />
        </Suspense>
      )}
    </div>
  );
}
