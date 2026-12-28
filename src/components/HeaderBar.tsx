import React, { useState, useEffect } from 'react';
import {
  Play, Pause, SkipBack, SkipForward, Volume2, VolumeX,
  Search, Sliders, Shuffle, Repeat, Repeat1, Star,
  Sun, Moon, Minus, Square, X, Disc, List, LayoutGrid, RefreshCw, XCircle, PictureInPicture2
} from 'lucide-react';
import { Track, ViewMode } from '../types';
import { audioEngine } from '../services/audioEngine';
import { tauriMinimize, tauriMaximize, tauriClose, tauriIsMaximized, tauriOnWindowMaximizedChange } from '../utils/tauriWindow';
import { MarqueeText } from './MarqueeText';
import { platformInfo } from '../utils/platform';

export interface DeviceSyncProgressInfo {
  active: boolean;
  current: number;
  total: number;
  percent?: number;
  title: string;
  deviceName?: string;
  isComplete?: boolean;
}

export interface LibraryImportProgressInfo {
  current: number;
  total: number;
  statusText?: string;
  phase?: 'scanning' | 'importing';
}

interface HeaderBarProps {
  currentTrack: Track | null;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onNextTrack: () => void;
  onPrevTrack: () => void;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  isShuffle: boolean;
  onToggleShuffle: () => void;
  repeatMode: 'off' | 'all' | 'one';
  onToggleRepeat: () => void;
  onOpenEQ: () => void;
  onOpenVisualizer: () => void;
  onUpdateRating: (trackId: string, rating: number) => void;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  onToggleMiniPlayer?: () => void;
  menuBar?: React.ReactNode;
  showCustomTitlebar?: boolean;
  deviceSyncProgress?: DeviceSyncProgressInfo | null;
  importProgress?: LibraryImportProgressInfo | null;
  isImporting?: boolean;
  onStopDeviceSync?: () => void;
  onCancelImport?: () => void;
}

const HeaderBarComponent: React.FC<HeaderBarProps> = ({
  currentTrack,
  isPlaying,
  onTogglePlay,
  onNextTrack,
  onPrevTrack,
  viewMode,
  onViewModeChange,
  searchQuery,
  onSearchChange,
  isShuffle,
  onToggleShuffle,
  repeatMode,
  onToggleRepeat,
  onOpenEQ,
  onOpenVisualizer,
  onUpdateRating,
  theme = 'dark',
  onToggleTheme,
  onToggleMiniPlayer,
  menuBar,
  showCustomTitlebar,
  deviceSyncProgress,
  importProgress,
  isImporting,
  onStopDeviceSync,
  onCancelImport,
}) => {
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [isMuted, setIsMuted] = useState(false);
  const [isDraggingSeek, setIsDraggingSeek] = useState(false);
  const [seekVal, setSeekVal] = useState(0);
  const [isMaximized, setIsMaximized] = useState(false);
  const [activeDisplayMode, setActiveDisplayMode] = useState<'player' | 'transfer'>('player');

  const isLight = theme === 'light';

  const formatTransferLabel = (p: DeviceSyncProgressInfo): string => {
    const devName = p.deviceName || 'Device';
    const isStopping =
      p.title === 'Sync stopped' ||
      p.title === 'Stopping sync...' ||
      p.title === 'CD rip stopped' ||
      p.title === 'Stopping CD rip...' ||
      p.title === 'Burn stopped' ||
      p.title === 'Stopping burn...';

    if (devName === 'Audio CD') {
      if (isStopping) return 'Stopping CD Rip';
      return p.isComplete ? 'Finished Ripping Audio CD' : 'Ripping Audio CD';
    }
    if (devName === 'CD Burner') {
      if (isStopping) return 'Stopping CD Burn';
      return p.isComplete ? 'Finished Burning CD' : 'Burning CD';
    }
    if (isStopping) return `Stopping sync "${devName}"`;
    return p.isComplete ? `Finished syncing "${devName}"` : `Updating "${devName}"`;
  };

  useEffect(() => {
    const unsubTime = audioEngine.onTimeUpdate(() => {
      if (!isDraggingSeek) {
        const next = audioEngine.getCurrentTime();
        setCurrentTime(prev => (next === 0 || next < prev || Math.abs(next - prev) >= 0.45 ? next : prev));
      }
    });

    const unsubMeta = audioEngine.onLoadedMetadata(() => {
      const d = audioEngine.getDuration();
      if (d && isFinite(d) && d > 0) {
        setDuration(d);
      }
    });

    return () => {
      unsubTime();
      unsubMeta();
    };
  }, [isDraggingSeek]);

  useEffect(() => {
    if (currentTrack) {
      // Immediately reset position to 0 to prevent the previous song's time offset
      // from temporarily rendering against the new song's duration.
      setCurrentTime(0);
      setSeekVal(0);
      setIsDraggingSeek(false);
      const engDur = audioEngine.getDuration();
      setDuration(engDur && isFinite(engDur) && engDur > 0 ? engDur : (currentTrack.duration || 0));
      // Prioritize player view when a song starts or changes
      setActiveDisplayMode('player');
    } else {
      setCurrentTime(0);
      setDuration(0);
      setSeekVal(0);
      setIsDraggingSeek(false);
    }
  }, [currentTrack?.id]);

  const hasTransferActive = Boolean((deviceSyncProgress && deviceSyncProgress.active) || (isImporting && importProgress));
  const hasPlayerActive = Boolean(currentTrack);

  useEffect(() => {
    if (hasTransferActive && hasPlayerActive) {
      const interval = setInterval(() => {
        setActiveDisplayMode((prev) => (prev === 'player' ? 'transfer' : 'player'));
      }, 3000);
      return () => clearInterval(interval);
    }
  }, [hasTransferActive, hasPlayerActive]);

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = parseFloat(e.target.value);
    setVolume(v);
    setIsMuted(v === 0);
    audioEngine.setVolume(v);
  };

  const toggleMute = () => {
    if (isMuted) {
      setIsMuted(false);
      audioEngine.setVolume(volume || 0.8);
    } else {
      setIsMuted(true);
      audioEngine.setVolume(0);
    }
  };

  const scrubberRef = React.useRef<HTMLDivElement>(null);
  const isDraggingRef = React.useRef(false);
  const seekValRef = React.useRef(0);

  const calculateSeekFromPointer = (clientX: number): number => {
    if (!scrubberRef.current) return 0;
    const rect = scrubberRef.current.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const clickX = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const ratio = clickX / rect.width;
    const totalDuration = duration || currentTrack?.duration || 0;
    return ratio * totalDuration;
  };

  const handleSeekPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return; // Only primary mouse button
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    isDraggingRef.current = true;
    setIsDraggingSeek(true);

    const targetTime = calculateSeekFromPointer(e.clientX);
    seekValRef.current = targetTime;
    setSeekVal(targetTime);
  };

  const handleSeekPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current) return;
    const targetTime = calculateSeekFromPointer(e.clientX);
    seekValRef.current = targetTime;
    setSeekVal(targetTime);
  };

  const handleSeekPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignored if pointer capture was already released
    }

    const finalSeek = calculateSeekFromPointer(e.clientX);
    isDraggingRef.current = false;
    setIsDraggingSeek(false);
    seekValRef.current = finalSeek;
    setSeekVal(finalSeek);

    audioEngine.seek(finalSeek);
    setCurrentTime(finalSeek);
  };

  const formatTime = (secs: number) => {
    if (isNaN(secs) || secs < 0) return '0:00';
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const activeDuration = duration || currentTrack?.duration || 0;
  const remainingTime = Math.max(0, activeDuration - (isDraggingSeek ? seekVal : currentTime));
  const progressPercent = activeDuration > 0 ? ((isDraggingSeek ? seekVal : currentTime) / activeDuration) * 100 : 0;

  const isMac = platformInfo.isMacOS;
  const isLinux = platformInfo.isLinux;
  const isAppWindow = platformInfo.isTauri;

  useEffect(() => {
    if (isMac || !isAppWindow) return;
    let cleanup: (() => void) | null = null;
    let active = true;

    tauriOnWindowMaximizedChange((max) => {
      if (active) setIsMaximized(max);
    }).then((unsub) => {
      if (active) {
        cleanup = unsub;
      } else {
        unsub();
      }
    });

    return () => {
      active = false;
      if (cleanup) cleanup();
    };
  }, [isMac, isAppWindow]);

  const handleMinimize = async () => {
    await tauriMinimize();
  };

  const handleMaximize = async () => {
    const handled = await tauriMaximize();
    if (!handled) {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen().catch(() => { });
      } else {
        await document.exitFullscreen().catch(() => { });
      }
    }
    const max = await tauriIsMaximized();
    setIsMaximized(max);
  };

  const handleClose = async () => {
    const handled = await tauriClose();
    if (!handled) {
      if (confirm('Close ClassiTunes?')) {
        window.close();
      }
    }
  };

  return (
    <header className={`relative select-none z-30 transition-colors duration-200 ${isLight
      ? 'bg-gradient-to-b from-[#e8edf5] via-[#cbd5e2] to-[#b0bed4] border-b border-[#707f96] shadow-md text-gray-950 font-medium'
      : 'bg-[#212121] border-b border-black shadow-md text-gray-100'
      }`}>
      {/* Top Titlebar Strip (Single-plane iTunes 6 style: Menu Bar left | Centered Title | Controls right) */}
      {(showCustomTitlebar ?? !isLinux) ? (
        <>
          <div
            data-tauri-drag-region
            className={`w-full px-2.5 py-1 grid grid-cols-[1fr_auto_1fr] items-center text-xs border-b ${isLight
              ? 'bg-[#2b2b2b] border-black text-white font-bold'
              : 'bg-[#181818] border-[#2a2a2a] text-gray-300'
              }`}
            style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
          >
            {/* Left: macOS Stoplight Controls (if macOS) + Inline Menu Bar */}
            <div className="flex items-center gap-2 justify-self-start" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
              {isMac && isAppWindow && (
                <div className="flex items-center gap-1.5 mr-1">
                  <button
                    type="button"
                    onClick={handleClose}
                    className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer"
                    title="Close"
                    id="titlebar-close-btn"
                  >
                    <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                  </button>
                  <button
                    type="button"
                    onClick={handleMinimize}
                    className="w-3 h-3 rounded-full bg-[#ffbd2e] border border-[#dea123] hover:bg-[#ffcc00] flex items-center justify-center group cursor-pointer"
                    title="Minimize"
                    id="titlebar-minimize-btn"
                  >
                    <Minus className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                  </button>
                  <button
                    type="button"
                    onClick={handleMaximize}
                    className="w-3 h-3 rounded-full bg-[#27c93f] border border-[#1aab29] hover:bg-[#34c759] flex items-center justify-center group cursor-pointer"
                    title="Maximize / Zoom"
                    id="titlebar-maximize-btn"
                  >
                    <Square className="w-1.5 h-1.5 text-black/70 opacity-0 group-hover:opacity-100" />
                  </button>
                </div>
              )}
              {menuBar}
            </div>

            {/* Center: Plain Centered App Title (no icon, draggable) */}
            <div
              data-tauri-drag-region
              className="justify-self-center font-semibold tracking-tight text-[11px] text-white/95 pointer-events-none"
            >
              ClassiTunes
            </div>

            {/* Right: Windows controls */}
            <div className="flex items-center gap-1 justify-self-end" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
              {!isMac && isAppWindow && (
                <>
                  <button
                    type="button"
                    onClick={handleMinimize}
                    className={`p-1 rounded hover:bg-white/10 dark:hover:bg-white/10 ${isLight ? 'text-white font-bold' : 'text-gray-400'}`}
                    title="Minimize"
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={handleMaximize}
                    className={`p-1 rounded hover:bg-white/10 dark:hover:bg-white/10 ${isLight ? 'text-white font-bold' : 'text-gray-400'}`}
                    title={isMaximized ? 'Restore Down' : 'Maximize'}
                    id="titlebar-maximize-btn-win"
                  >
                    {isMaximized ? (
                      <svg className="w-2.5 h-2.5" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2">
                        <path d="M3 3V1H9V7H7" />
                        <rect x="1" y="3" width="6" height="6" />
                      </svg>
                    ) : (
                      <Square className="w-2.5 h-2.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleClose}
                    className={`p-1 rounded hover:bg-red-500 hover:text-white ${isLight ? 'text-white font-bold' : 'text-gray-400'}`}
                    title="Close"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Top Brushed Highlight line */}
          <div className={`h-[1px] w-full ${isLight ? 'bg-white/80' : 'bg-white/10'}`} />
        </>
      ) : (
        menuBar
      )}

      <div
        className="px-3 py-2 grid grid-cols-[auto_1fr_auto] md:grid-cols-[1fr_auto_1fr] items-center gap-2 sm:gap-3 w-full"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {/* Left Section: Transport & Playback Controls (Equal Width Column) */}
        <div className="flex items-center justify-start gap-2 sm:gap-3 min-w-0">
          {/* Transport Buttons */}
          <div className={`flex items-center p-1 rounded-full border shadow-inner shrink-0 ${isLight
            ? 'bg-gradient-to-b from-white to-[#d6dc8f/20] bg-white/60 border-[#9fa8b8]'
            : 'bg-[#1a1a1a] border-[#333]'
            }`}>
            <button
              onClick={onPrevTrack}
              className={`p-1.5 rounded-full transition-colors ${isLight
                ? 'hover:bg-black/10 active:bg-black/20 text-gray-700 hover:text-black'
                : 'hover:bg-white/10 active:bg-white/20 text-gray-300 hover:text-white'
                }`}
              title="Previous Track"
              id="prev-track-btn"
            >
              <SkipBack className="w-4 h-4 fill-current" />
            </button>
            <button
              onClick={onTogglePlay}
              className={`p-2 mx-0.5 rounded-full shadow-lg transition-all ${isLight
                ? 'bg-gradient-to-b from-[#3b82f6] to-[#1d4ed8] text-white border border-[#1d4ed8] hover:from-[#4087fa] hover:to-[#2255e0]'
                : 'bg-[#2a2a2a] hover:bg-[#383838] active:bg-[#444] text-white border border-[#444]'
                }`}
              title={isPlaying ? 'Pause' : 'Play'}
              id="play-pause-btn"
            >
              {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
            </button>
            <button
              onClick={onNextTrack}
              className={`p-1.5 rounded-full transition-colors ${isLight
                ? 'hover:bg-black/10 active:bg-black/20 text-gray-700 hover:text-black'
                : 'hover:bg-white/10 active:bg-white/20 text-gray-300 hover:text-white'
                }`}
              title="Next Track"
              id="next-track-btn"
            >
              <SkipForward className="w-4 h-4 fill-current" />
            </button>
          </div>

          {/* Volume Control */}
          <div className="flex items-center gap-1 ml-0.5 shrink-0">
            <button onClick={toggleMute} className={isLight ? 'text-gray-600 hover:text-black' : 'text-gray-400 hover:text-white'}>
              {isMuted || volume === 0 ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={isMuted ? 0 : volume}
              onChange={handleVolumeChange}
              className={`w-12 sm:w-16 h-1 rounded-lg appearance-none cursor-pointer ${isLight ? 'bg-[#adb8c8] accent-blue-600' : 'bg-[#333] accent-indigo-500'
                }`}
              title="Volume"
              id="volume-slider"
            />
          </div>
        </div>

        {/* Center Section: LCD Display (True Dead Center) */}
        <div className="flex items-center justify-center w-[clamp(260px,38vw,512px)] shrink-0 mx-auto">
          <div className={`relative border rounded-md text-center overflow-hidden transition-colors w-full h-[44px] flex flex-col justify-center ${isLight
            ? 'bg-gradient-to-b from-white via-[#f0f4fa] to-[#dbe5f2] border-[#8a97a8] shadow-[inset_0_1px_3px_rgba(0,0,0,0.15)] text-gray-900'
            : 'bg-gradient-to-b from-[#2a2a2a] to-[#1a1a1a] border-[#333] shadow-[inset_0_1px_3px_rgba(0,0,0,0.5)] text-gray-100'
            }`}>
            {/* Gloss reflection overlay */}
            <div className={`absolute top-0 left-0 right-0 h-1/2 pointer-events-none ${isLight ? 'bg-gradient-to-b from-white/60 to-transparent' : 'bg-gradient-to-b from-white/5 to-transparent'
              }`} />

            {hasTransferActive && hasPlayerActive ? (
              <div className="relative w-full h-[44px] overflow-hidden">
                <div
                  className="w-full transition-transform duration-500 ease-in-out"
                  style={{
                    transform: activeDisplayMode === 'player' ? 'translateY(0px)' : 'translateY(-44px)',
                  }}
                >
                  {/* Slide 1: Player View */}
                  <div className="w-full h-[44px] px-2.5 pt-1.5 pb-1 shrink-0 flex flex-col items-center justify-center box-border">
                    {/* Row 1: Song - Artist with Marquee support for long text */}
                    <div className="w-full text-center px-[44px] leading-none pt-[1px] pb-[2px] overflow-hidden">
                      <MarqueeText
                        text={currentTrack?.artist ? `${currentTrack.title} — ${currentTrack.artist}` : (currentTrack?.title || '')}
                        className={`text-[11px] tracking-normal block leading-none ${isLight ? 'text-gray-900 drop-shadow-[0_1px_0_rgba(255,255,255,0.7)]' : 'text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]'}`}
                      >
                        <span className="font-semibold">{currentTrack?.title}</span>
                        {currentTrack?.artist && (
                          <span className="font-normal opacity-85"> — {currentTrack.artist}</span>
                        )}
                      </MarqueeText>
                    </div>

                    {/* Row 2: LCD Scrubber & Times */}
                    <div className="w-full flex items-center gap-1.5 mt-0.5 px-1">
                      <span
                        className={`text-[10px] tabular-nums font-normal tracking-normal min-w-[34px] text-left leading-none ${isLight ? 'text-gray-600' : 'text-gray-400'}`}
                      >
                        {formatTime(isDraggingSeek ? seekVal : currentTime)}
                      </span>
                      <div
                        ref={scrubberRef}
                        onPointerDown={handleSeekPointerDown}
                        onPointerMove={handleSeekPointerMove}
                        onPointerUp={handleSeekPointerUp}
                        onPointerCancel={handleSeekPointerUp}
                        className="relative flex-1 flex items-center h-3 cursor-pointer select-none touch-none"
                        role="slider"
                        aria-label="Seek track position"
                        aria-valuemin={0}
                        aria-valuemax={activeDuration || 100}
                        aria-valuenow={Math.round(isDraggingSeek ? seekVal : currentTime)}
                        aria-valuetext={formatTime(isDraggingSeek ? seekVal : currentTime)}
                        tabIndex={0}
                        onKeyDown={(e) => {
                          const step = 5;
                          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                            e.preventDefault();
                            const next = Math.max(0, (isDraggingSeek ? seekVal : currentTime) - step);
                            audioEngine.seek(next);
                            setCurrentTime(next);
                            setSeekVal(next);
                          } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                            e.preventDefault();
                            const next = Math.min(activeDuration, (isDraggingSeek ? seekVal : currentTime) + step);
                            audioEngine.seek(next);
                            setCurrentTime(next);
                            setSeekVal(next);
                          }
                        }}
                      >
                        <div
                          className={`absolute left-0 right-0 h-[3px] pointer-events-none rounded-[1px] ${isLight
                            ? 'bg-[#c5cfe0] border-t border-[#a0abbd]'
                            : 'bg-[#151515] border-t border-[#0a0a0a] border-b border-[#262626]'
                            }`}
                        >
                          <div
                            className={`h-full pointer-events-none ${isLight ? 'bg-[#43628e]' : 'bg-[#5b7294]'}`}
                            style={{ width: `${Math.min(100, Math.max(0, progressPercent))}%` }}
                          />
                        </div>

                        <div
                          className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 pointer-events-none"
                          style={{ left: `${Math.min(100, Math.max(0, progressPercent))}%` }}
                        >
                          <div
                            className={`w-[9px] h-[9px] rounded-full border-[1.5px] border-white shadow-[0_1px_3px_rgba(0,0,0,0.45)] ${isLight ? 'bg-[#2563eb]' : 'bg-[#3b82f6]'
                              }`}
                          />
                        </div>
                      </div>
                      <span
                        className={`text-[10px] tabular-nums font-normal tracking-normal min-w-[34px] text-right leading-none ${isLight ? 'text-gray-600' : 'text-gray-400'}`}
                      >
                        -{formatTime(remainingTime)}
                      </span>
                    </div>
                  </div>

                  {/* Slide 2: Transfer Status View */}
                  <div className="relative w-full h-[44px] px-2.5 pt-1.5 pb-1 shrink-0 flex flex-col items-center justify-center box-border">
                    {/* Fixed Stop button on the far right */}
                    {deviceSyncProgress && deviceSyncProgress.active && !deviceSyncProgress.isComplete && onStopDeviceSync && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onStopDeviceSync();
                        }}
                        className="absolute right-2 top-1 p-0.5 rounded-full hover:bg-black/10 dark:hover:bg-white/10 text-gray-400 hover:text-red-500 transition-colors z-10"
                        title="Stop sync"
                      >
                        <XCircle className="w-3 h-3" />
                      </button>
                    )}
                    {!(deviceSyncProgress && deviceSyncProgress.active) && isImporting && importProgress && onCancelImport && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCancelImport();
                        }}
                        className="absolute right-2 top-1 p-0.5 rounded-full hover:bg-black/10 dark:hover:bg-white/10 text-gray-400 hover:text-red-500 transition-colors z-10"
                        title="Cancel"
                      >
                        <XCircle className="w-3 h-3" />
                      </button>
                    )}
                    <div className="w-full flex items-center justify-center text-center text-[11px] leading-tight px-6 font-medium overflow-hidden">
                      <div className="flex items-center justify-center gap-1.5 truncate max-w-full">
                        <RefreshCw className={`w-3 h-3 shrink-0 ${
                          deviceSyncProgress?.isComplete ? 'text-emerald-500' : 'text-blue-500 animate-spin'
                        }`} />
                        {deviceSyncProgress && deviceSyncProgress.active ? (
                          <>
                            <span className={`truncate font-semibold ${isLight ? 'text-gray-900' : 'text-white'}`}>
                              {formatTransferLabel(deviceSyncProgress)}
                            </span>
                            {!deviceSyncProgress.isComplete && deviceSyncProgress.total > 0 && !deviceSyncProgress.title.startsWith('Stopping') && (
                              <span className={`text-[10px] tabular-nums shrink-0 font-medium ${isLight ? 'text-gray-600' : 'text-gray-300'}`}>
                                ({deviceSyncProgress.current} of {deviceSyncProgress.total})
                              </span>
                            )}
                            {deviceSyncProgress.title && (
                              <span className={`truncate text-[10px] font-normal ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                                — {deviceSyncProgress.title}
                              </span>
                            )}
                          </>
                        ) : importProgress ? (
                          <>
                            <span className={`truncate font-semibold ${isLight ? 'text-gray-900' : 'text-white'}`}>
                              {importProgress.phase === 'importing' ? 'Importing Music' : 'Scanning Music'}
                            </span>
                            {importProgress.total > 0 && (
                              <span className={`text-[10px] tabular-nums shrink-0 font-medium ${isLight ? 'text-gray-600' : 'text-gray-300'}`}>
                                ({importProgress.current} of {importProgress.total})
                              </span>
                            )}
                            {importProgress.statusText && (
                              <span className={`truncate text-[10px] font-normal ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                                — {importProgress.statusText}
                              </span>
                            )}
                          </>
                        ) : null}
                      </div>
                    </div>

                    <div className="w-full flex items-center justify-center gap-2 mt-1 px-1">
                      <div className={`relative flex-1 h-[7px] rounded-full overflow-hidden border shadow-inner ${
                        isLight ? 'bg-black/10 border-black/15' : 'bg-black/50 border-white/10'
                      }`}>
                        {(() => {
                          const currentVal = deviceSyncProgress?.active ? deviceSyncProgress.current : (importProgress?.current || 0);
                          const totalVal = deviceSyncProgress?.active ? deviceSyncProgress.total : (importProgress?.total || 0);
                          const pct =
                            deviceSyncProgress?.active && typeof deviceSyncProgress.percent === 'number'
                              ? deviceSyncProgress.percent
                              : totalVal > 0
                              ? (currentVal / totalVal) * 100
                              : 5;
                          return (
                            <div
                              className="h-full bg-gradient-to-r from-blue-600 via-blue-500 to-indigo-500 rounded-full transition-all duration-200 relative overflow-hidden"
                              style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                            >
                              <div className="absolute inset-0 bg-[linear-gradient(45deg,rgba(255,255,255,0.3)_25%,transparent_25%,transparent_50%,rgba(255,255,255,0.3)_50%,rgba(255,255,255,0.3)_75%,transparent_75%,transparent)] bg-[length:14px_14px] animate-[pulse_2s_infinite]" />
                            </div>
                          );
                        })()}
                      </div>
                      <span className={`text-[9px] tabular-nums font-bold min-w-[28px] text-right ${
                        isLight ? 'text-blue-700' : 'text-blue-400'
                      }`}>
                        {(() => {
                          if (deviceSyncProgress?.active && typeof deviceSyncProgress.percent === 'number') {
                            return `${Math.round(Math.min(100, Math.max(0, deviceSyncProgress.percent)))}%`;
                          }
                          const currentVal = deviceSyncProgress?.active ? deviceSyncProgress.current : (importProgress?.current || 0);
                          const totalVal = deviceSyncProgress?.active ? deviceSyncProgress.total : (importProgress?.total || 0);
                          return totalVal > 0 ? `${Math.round((currentVal / totalVal) * 100)}%` : '0%';
                        })()}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ) : hasTransferActive ? (
              <div className="flex flex-col items-center justify-center relative w-full h-full px-2.5 pt-1.5 pb-1 box-border">
                {/* Fixed Stop button on the far right */}
                {deviceSyncProgress && deviceSyncProgress.active && !deviceSyncProgress.isComplete && onStopDeviceSync && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onStopDeviceSync();
                    }}
                    className="absolute right-2 top-1 p-0.5 rounded-full hover:bg-black/10 dark:hover:bg-white/10 text-gray-400 hover:text-red-500 transition-colors z-10"
                    title="Stop sync"
                  >
                    <XCircle className="w-3 h-3" />
                  </button>
                )}
                {!(deviceSyncProgress && deviceSyncProgress.active) && isImporting && importProgress && onCancelImport && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCancelImport();
                    }}
                    className="absolute right-2 top-1 p-0.5 rounded-full hover:bg-black/10 dark:hover:bg-white/10 text-gray-400 hover:text-red-500 transition-colors z-10"
                    title="Cancel"
                  >
                    <XCircle className="w-3 h-3" />
                  </button>
                )}
                {/* Row 1: Status text with sync/import spinner - Centered */}
                <div className="w-full flex items-center justify-center text-center text-[11px] leading-tight px-6 font-medium overflow-hidden">
                  <div className="flex items-center justify-center gap-1.5 truncate max-w-full">
                    <RefreshCw className={`w-3 h-3 shrink-0 ${
                      deviceSyncProgress?.isComplete ? 'text-emerald-500' : 'text-blue-500 animate-spin'
                    }`} />
                    {deviceSyncProgress && deviceSyncProgress.active ? (
                      <>
                        <span className={`truncate font-semibold ${isLight ? 'text-gray-900' : 'text-white'}`}>
                          {formatTransferLabel(deviceSyncProgress)}
                        </span>
                        {!deviceSyncProgress.isComplete && deviceSyncProgress.total > 0 && !deviceSyncProgress.title.startsWith('Stopping') && (
                          <span className={`text-[10px] tabular-nums shrink-0 font-medium ${isLight ? 'text-gray-600' : 'text-gray-300'}`}>
                            ({deviceSyncProgress.current} of {deviceSyncProgress.total})
                          </span>
                        )}
                        {deviceSyncProgress.title && (
                          <span className={`truncate text-[10px] font-normal ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                            — {deviceSyncProgress.title}
                          </span>
                        )}
                      </>
                    ) : importProgress ? (
                      <>
                        <span className={`truncate font-semibold ${isLight ? 'text-gray-900' : 'text-white'}`}>
                          {importProgress.phase === 'importing' ? 'Importing Music' : 'Scanning Music'}
                        </span>
                        {importProgress.total > 0 && (
                          <span className={`text-[10px] tabular-nums shrink-0 font-medium ${isLight ? 'text-gray-600' : 'text-gray-300'}`}>
                            ({importProgress.current} of {importProgress.total})
                          </span>
                        )}
                        {importProgress.statusText && (
                          <span className={`truncate text-[10px] font-normal ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                            — {importProgress.statusText}
                          </span>
                        )}
                      </>
                    ) : null}
                  </div>
                </div>

                {/* Row 2: Classic Barber-pole Striped Progress Bar */}
                <div className="w-full flex items-center justify-center gap-2 mt-1 px-1">
                  <div className={`relative flex-1 h-[7px] rounded-full overflow-hidden border shadow-inner ${
                    isLight ? 'bg-black/10 border-black/15' : 'bg-black/50 border-white/10'
                  }`}>
                    {(() => {
                      const currentVal = deviceSyncProgress?.active ? deviceSyncProgress.current : (importProgress?.current || 0);
                      const totalVal = deviceSyncProgress?.active ? deviceSyncProgress.total : (importProgress?.total || 0);
                      const pct =
                        deviceSyncProgress?.active && typeof deviceSyncProgress.percent === 'number'
                          ? deviceSyncProgress.percent
                          : totalVal > 0
                          ? (currentVal / totalVal) * 100
                          : 5;
                      return (
                        <div
                          className="h-full bg-gradient-to-r from-blue-600 via-blue-500 to-indigo-500 rounded-full transition-all duration-200 relative overflow-hidden"
                          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                        >
                          {/* Barber pole diagonal candy-stripe gloss animation */}
                          <div className="absolute inset-0 bg-[linear-gradient(45deg,rgba(255,255,255,0.3)_25%,transparent_25%,transparent_50%,rgba(255,255,255,0.3)_50%,rgba(255,255,255,0.3)_75%,transparent_75%,transparent)] bg-[length:14px_14px] animate-[pulse_2s_infinite]" />
                        </div>
                      );
                    })()}
                  </div>
                  <span className={`text-[9px] tabular-nums font-bold min-w-[28px] text-right ${
                    isLight ? 'text-blue-700' : 'text-blue-400'
                  }`}>
                    {(() => {
                      if (deviceSyncProgress?.active && typeof deviceSyncProgress.percent === 'number') {
                        return `${Math.round(Math.min(100, Math.max(0, deviceSyncProgress.percent)))}%`;
                      }
                      const currentVal = deviceSyncProgress?.active ? deviceSyncProgress.current : (importProgress?.current || 0);
                      const totalVal = deviceSyncProgress?.active ? deviceSyncProgress.total : (importProgress?.total || 0);
                      return totalVal > 0 ? `${Math.round((currentVal / totalVal) * 100)}%` : '0%';
                    })()}
                  </span>
                </div>
              </div>
            ) : currentTrack ? (
              <div className="flex flex-col items-center relative w-full">
                {/* Row 1: Song - Artist with Marquee support for long text */}
                <div className="w-full text-center px-[44px] leading-none pt-[1px] pb-[2px] overflow-hidden">
                  <MarqueeText
                    text={currentTrack.artist ? `${currentTrack.title} — ${currentTrack.artist}` : currentTrack.title}
                    className={`text-[11px] tracking-normal block leading-none ${isLight ? 'text-gray-900 drop-shadow-[0_1px_0_rgba(255,255,255,0.7)]' : 'text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]'}`}
                  >
                    <span className="font-semibold">{currentTrack.title}</span>
                    {currentTrack.artist && (
                      <span className="font-normal opacity-85"> — {currentTrack.artist}</span>
                    )}
                  </MarqueeText>
                </div>

                {/* Row 3: LCD Scrubber & Times (typeface matches 2nd row: system sans, 12px font-normal, tabular-nums, normal spacing) */}
                <div className="w-full flex items-center gap-1.5 mt-0.5 px-1">
                  <span
                    className={`text-[10px] tabular-nums font-normal tracking-normal min-w-[34px] text-left leading-none ${isLight ? 'text-gray-600' : 'text-gray-400'}`}
                  >
                    {formatTime(isDraggingSeek ? seekVal : currentTime)}
                  </span>
                  <div
                    ref={scrubberRef}
                    onPointerDown={handleSeekPointerDown}
                    onPointerMove={handleSeekPointerMove}
                    onPointerUp={handleSeekPointerUp}
                    onPointerCancel={handleSeekPointerUp}
                    className="relative flex-1 flex items-center h-3 cursor-pointer select-none touch-none"
                    role="slider"
                    aria-label="Seek track position"
                    aria-valuemin={0}
                    aria-valuemax={activeDuration || 100}
                    aria-valuenow={Math.round(isDraggingSeek ? seekVal : currentTime)}
                    aria-valuetext={formatTime(isDraggingSeek ? seekVal : currentTime)}
                    tabIndex={0}
                    onKeyDown={(e) => {
                      const step = 5; // 5 seconds jump with arrow keys
                      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                        e.preventDefault();
                        const next = Math.max(0, (isDraggingSeek ? seekVal : currentTime) - step);
                        audioEngine.seek(next);
                        setCurrentTime(next);
                        setSeekVal(next);
                      } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        const next = Math.min(activeDuration, (isDraggingSeek ? seekVal : currentTime) + step);
                        audioEngine.seek(next);
                        setCurrentTime(next);
                        setSeekVal(next);
                      }
                    }}
                  >
                    {/* Flat Recessed Track Background */}
                    <div
                      className={`absolute left-0 right-0 h-[3px] pointer-events-none rounded-[1px] ${isLight
                        ? 'bg-[#c5cfe0] border-t border-[#a0abbd]'
                        : 'bg-[#151515] border-t border-[#0a0a0a] border-b border-[#262626]'
                        }`}
                    >
                      {/* Flat Progress Bar Fill */}
                      <div
                        className={`h-full pointer-events-none ${isLight
                          ? 'bg-[#43628e]'
                          : 'bg-[#5b7294]'
                          }`}
                        style={{ width: `${Math.min(100, Math.max(0, progressPercent))}%` }}
                      />
                    </div>

                    {/* Scrubber Thumb Knob Indicator */}
                    <div
                      className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 pointer-events-none"
                      style={{ left: `${Math.min(100, Math.max(0, progressPercent))}%` }}
                    >
                      <div
                        className={`w-[9px] h-[9px] rounded-full border-[1.5px] border-white shadow-[0_1px_3px_rgba(0,0,0,0.45)] ${isLight ? 'bg-[#2563eb]' : 'bg-[#3b82f6]'
                          }`}
                      />
                    </div>
                  </div>
                  <span
                    className={`text-[10px] tabular-nums font-normal tracking-normal min-w-[34px] text-right leading-none ${isLight ? 'text-gray-600' : 'text-gray-400'}`}
                  >
                    -{formatTime(remainingTime)}
                  </span>
                </div>
              </div>
            ) : (
              <div
                className={`w-full text-[11px] font-normal tracking-normal flex items-center justify-center gap-1.5 my-auto ${isLight ? 'text-gray-600' : 'text-gray-400'}`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse shrink-0" />
                <span className="truncate">ClassiTunes — Start by playing a track from your library.</span>
              </div>
            )}
          </div>
        </div>

        {/* Right Section: View Mode, Search & Controls */}
        <div className="flex items-center justify-end gap-1.5 sm:gap-2.5 min-w-0">
          {/* Classic View Mode Segmented Control */}
          <div className={`flex items-center p-0.5 rounded-md border shrink-0 text-xs ${
            isLight ? 'bg-[#d8e0ed] border-[#9aa7b9]' : 'bg-[#1e1e1e] border-[#333]'
          }`}>
            <button
              onClick={() => onViewModeChange('list')}
              className={`flex items-center gap-1 px-2 py-1 rounded transition-all font-medium text-[11px] ${
                viewMode === 'list'
                  ? isLight
                    ? 'bg-white text-blue-700 shadow-sm font-semibold'
                    : 'bg-[#383838] text-white shadow font-semibold'
                  : isLight
                    ? 'text-gray-600 hover:text-black'
                    : 'text-gray-400 hover:text-white'
              }`}
              title="Songs View"
              id="view-list-btn"
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onViewModeChange('grid')}
              className={`flex items-center gap-1 px-2 py-1 rounded transition-all font-medium text-[11px] ${
                viewMode === 'grid'
                  ? isLight
                    ? 'bg-white text-blue-700 shadow-sm font-semibold'
                    : 'bg-[#383838] text-white shadow font-semibold'
                  : isLight
                    ? 'text-gray-600 hover:text-black'
                    : 'text-gray-400 hover:text-white'
              }`}
              title="Albums View"
              id="view-grid-btn"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Search Pill */}
          <div className="relative flex items-center shrink min-w-[60px] sm:min-w-[80px]">
            <Search className={`w-3 h-3 absolute left-2 pointer-events-none ${isLight ? 'text-gray-500' : 'text-gray-400'}`} />
            <input
              type="text"
              placeholder="Search Library"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              className={`pl-6 pr-2 py-1 text-[11px] rounded-full focus:outline-none w-16 xs:w-24 sm:w-32 lg:w-40 transition-all ${isLight
                ? 'bg-white border border-[#9aa7b9] text-gray-900 placeholder-gray-500 focus:border-blue-500 shadow-inner'
                : 'bg-[#1a1a1a] border border-[#333] text-white placeholder-gray-500 focus:border-indigo-500'
                }`}
              id="search-input"
            />
            {searchQuery && (
              <button
                onClick={() => onSearchChange('')}
                className={`absolute right-2 text-xs font-bold ${isLight ? 'text-gray-500 hover:text-black' : 'text-gray-400 hover:text-white'}`}
              >
                ×
              </button>
            )}
          </div>
        </div>
      </div>
    </header>
  );
};

export const HeaderBar = React.memo(HeaderBarComponent);
