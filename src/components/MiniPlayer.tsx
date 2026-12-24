import React, { useEffect, useState, useRef } from 'react';
import { Track } from '../types';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Maximize2,
  Pin,
  PinOff,
  X,
  Minus,
} from 'lucide-react';
import { audioEngine } from '../services/audioEngine';
import { MarqueeText } from './MarqueeText';
import {
  isTauri,
  tauriClose,
  tauriMinimize,
  tauriStartDragging,
} from '../utils/tauriWindow';
import { platformInfo } from '../utils/platform';

interface MiniPlayerProps {
  currentTrack: Track | null;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onNextTrack: () => void;
  onPrevTrack: () => void;
  theme?: 'dark' | 'light';
  alwaysOnTop: boolean;
  onToggleAlwaysOnTop: () => void;
  onExitMiniPlayer: () => void;
}

function formatMiniTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export const MiniPlayer: React.FC<MiniPlayerProps> = ({
  currentTrack,
  isPlaying,
  onTogglePlay,
  onNextTrack,
  onPrevTrack,
  theme = 'dark',
  alwaysOnTop,
  onToggleAlwaysOnTop,
  onExitMiniPlayer,
}) => {
  const isLight = theme === 'light';
  const isMac = platformInfo.isMacOS;

  const [currentTime, setCurrentTime] = useState<number>(() => audioEngine.getCurrentTime());
  const [duration, setDuration] = useState<number>(() => audioEngine.getDuration() || currentTrack?.duration || 0);
  const [isDraggingSeek, setIsDraggingSeek] = useState(false);
  const [volume, setVolume] = useState<number>(() => audioEngine.getVolume());
  const [isWayland, setIsWayland] = useState(false);
  const lastVolumeRef = useRef<number>(volume > 0 ? volume : 0.8);

  useEffect(() => {
    if (!isTauri() || !platformInfo.isLinux) return;
    void (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const wayland = await invoke<boolean>('is_wayland_session');
        setIsWayland(Boolean(wayland));
      } catch {}
    })();
  }, []);

  useEffect(() => {
    setDuration(audioEngine.getDuration() || currentTrack?.duration || 0);
    setCurrentTime(audioEngine.getCurrentTime());
  }, [currentTrack?.id, currentTrack?.duration]);

  useEffect(() => {
    const unsubTime = audioEngine.onTimeUpdate(() => {
      if (isDraggingSeek) return;
      const next = audioEngine.getCurrentTime();
      setCurrentTime((prev) => (next === 0 || next < prev || Math.abs(next - prev) >= 0.45 ? next : prev));
      const d = audioEngine.getDuration();
      if (d > 0) setDuration(d);
    });
    const unsubMeta = audioEngine.onLoadedMetadata(() => {
      const d = audioEngine.getDuration();
      if (d > 0) setDuration(d);
    });
    return () => {
      unsubTime();
      unsubMeta();
    };
  }, [isDraggingSeek]);

  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  const handleDragMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, a, .no-drag')) return;
    void tauriStartDragging();
  };

  const handleToggleMute = () => {
    if (volume > 0) {
      lastVolumeRef.current = volume;
      setVolume(0);
      audioEngine.setVolume(0);
    } else {
      const restored = lastVolumeRef.current || 0.8;
      setVolume(restored);
      audioEngine.setVolume(restored);
    }
  };

  return (
    <div
      onMouseDown={handleDragMouseDown}
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      className={`h-screen w-screen overflow-hidden select-none flex items-center gap-2.5 px-2 border ${
        isLight
          ? 'bg-gradient-to-b from-[#e4e6e9] via-[#d3d6da] to-[#c2c6cb] border-gray-400/80 text-gray-900'
          : 'bg-gradient-to-b from-[#2f3136] via-[#24262a] to-[#1a1c1f] border-white/15 text-gray-100'
      }`}
    >
      {/* Left Column: Window Controls on top, Play Controls in middle, Volume Slider on bottom */}
      <div
        className="flex flex-col items-center justify-center gap-0.5 shrink-0 no-drag"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {/* Top Row: Close, Minimize, Expand, Pin (macOS traffic lights on macOS) */}
        <div className="flex items-center justify-center gap-1.5 w-full">
          {isMac ? (
            <>
              <button
                type="button"
                onClick={() => void tauriClose()}
                className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] cursor-pointer"
                title="Close"
              />
              <button
                type="button"
                onClick={() => void tauriMinimize()}
                className="w-3 h-3 rounded-full bg-[#ffbd2e] border border-[#dea123] hover:bg-[#ffcc00] cursor-pointer"
                title="Minimize"
              />
              <button
                type="button"
                onClick={onExitMiniPlayer}
                className="w-3 h-3 rounded-full bg-[#27c93f] border border-[#1aab29] hover:bg-[#34c759] cursor-pointer"
                title="Expand to Full Window (Cmd+Shift+M)"
              />
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void tauriClose()}
                className={`p-0.5 rounded transition-colors cursor-pointer ${
                  isLight ? 'hover:bg-red-500 hover:text-white text-gray-700' : 'hover:bg-red-500 hover:text-white text-gray-400'
                }`}
                title="Close"
              >
                <X className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => void tauriMinimize()}
                className={`p-0.5 rounded transition-colors cursor-pointer ${
                  isLight ? 'hover:bg-black/10 text-gray-700' : 'hover:bg-white/10 text-gray-400'
                }`}
                title="Minimize"
              >
                <Minus className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={onExitMiniPlayer}
                className={`p-0.5 rounded transition-colors cursor-pointer ${
                  isLight ? 'hover:bg-black/10 text-gray-700' : 'hover:bg-white/10 text-gray-300'
                }`}
                title="Expand to Full Window (Ctrl+Shift+M)"
              >
                <Maximize2 className="w-3 h-3" />
              </button>
            </>
          )}
          <button
            type="button"
            disabled={isWayland}
            onClick={() => {
              if (!isWayland) onToggleAlwaysOnTop();
            }}
            className={`p-0.5 rounded transition-colors ${
              isWayland
                ? 'opacity-35 cursor-not-allowed text-gray-500'
                : alwaysOnTop
                  ? isLight
                    ? 'bg-blue-600/15 text-blue-700 cursor-pointer'
                    : 'bg-cyan-500/20 text-cyan-400 cursor-pointer'
                  : isLight
                    ? 'hover:bg-black/10 text-gray-600 cursor-pointer'
                    : 'hover:bg-white/10 text-gray-400 cursor-pointer'
            }`}
            title={
              isWayland
                ? 'Always on Top is not supported by Wayland (use Alt+Space → Always on Top)'
                : alwaysOnTop
                  ? 'Unpin Always on Top'
                  : 'Pin Always on Top'
            }
          >
            {isWayland ? <PinOff className="w-3 h-3" /> : alwaysOnTop ? <Pin className="w-3 h-3" /> : <PinOff className="w-3 h-3" />}
          </button>
        </div>

        {/* Middle Row: Prev / Play-Pause / Next */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onPrevTrack}
            className={`p-1.5 rounded-full transition-colors cursor-pointer ${
              isLight ? 'hover:bg-black/10 text-gray-800' : 'hover:bg-white/10 text-gray-200'
            }`}
            title="Previous Track"
          >
            <SkipBack className="w-4 h-4 fill-current" />
          </button>
          <button
            type="button"
            onClick={onTogglePlay}
            className={`w-9 h-9 rounded-full flex items-center justify-center border shadow-sm transition-colors cursor-pointer ${
              isLight
                ? 'bg-gradient-to-b from-white to-gray-200 border-gray-400 text-gray-900 hover:from-gray-50 hover:to-gray-300'
                : 'bg-gradient-to-b from-[#45484f] to-[#2e3036] border-white/20 text-white hover:from-[#52565e] hover:to-[#383b42]'
            }`}
            title={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? (
              <Pause className="w-4 h-4 fill-current" />
            ) : (
              <Play className="w-4 h-4 fill-current ml-0.5" />
            )}
          </button>
          <button
            type="button"
            onClick={onNextTrack}
            className={`p-1.5 rounded-full transition-colors cursor-pointer ${
              isLight ? 'hover:bg-black/10 text-gray-800' : 'hover:bg-white/10 text-gray-200'
            }`}
            title="Next Track"
          >
            <SkipForward className="w-4 h-4 fill-current" />
          </button>
        </div>

        {/* Bottom Row: Volume Mute + Slider directly underneath transport controls */}
        <div className="flex items-center gap-1.5 w-full px-0.5">
          <button
            type="button"
            onClick={handleToggleMute}
            className={`p-0.5 rounded transition-colors cursor-pointer shrink-0 ${
              volume === 0
                ? 'text-red-400 hover:bg-white/10'
                : isLight
                  ? 'hover:bg-black/10 text-gray-700'
                  : 'hover:bg-white/10 text-gray-400'
            }`}
            title={volume === 0 ? 'Unmute' : 'Mute'}
          >
            {volume === 0 ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
          </button>
          <div className="relative w-20 h-3 flex items-center">
            <div
              className={`w-full h-1 rounded-full overflow-hidden ${
                isLight ? 'bg-black/20' : 'bg-white/15'
              }`}
            >
              <div
                className={`h-full ${isLight ? 'bg-gray-700' : 'bg-cyan-400'}`}
                style={{ width: `${Math.round(volume * 100)}%` }}
              />
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.02}
              value={volume}
              onChange={(e) => {
                const v = Number(e.target.value);
                setVolume(v);
                if (v > 0) lastVolumeRef.current = v;
                audioEngine.setVolume(v);
              }}
              aria-label="Volume"
              title={`Volume: ${Math.round(volume * 100)}%`}
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            />
          </div>
        </div>
      </div>

      {/* Right: Compact Classic Mini LCD Strip */}
      <div
        onDoubleClick={onExitMiniPlayer}
        title="Double-click LCD to expand to Full Window"
        className={`flex-1 min-w-0 h-[58px] rounded-md px-2 py-1 flex flex-col justify-between border shadow-inner ${
          isLight
            ? 'bg-gradient-to-b from-[#edf2e3] to-[#dde5ce] border-gray-400/90 text-gray-900'
            : 'bg-gradient-to-b from-[#171a1e] to-[#111317] border-black/80 text-gray-100'
        }`}
      >
        <div className="min-w-0 leading-tight">
          <div className="text-[11px] font-semibold truncate">
            <MarqueeText
              text={currentTrack?.title || 'ClassiTunes Mini Player'}
              className="w-full"
            />
          </div>
          <div className={`text-[10px] truncate ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>
            <MarqueeText
              text={currentTrack ? (currentTrack.artist || 'Unknown Artist') : 'No track playing'}
              className="w-full"
            />
          </div>
        </div>

        {/* Slim Seek Bar + Time */}
        <div
          className="flex items-center gap-1.5 no-drag"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <span className={`text-[9px] tabular-nums shrink-0 ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>
            {formatMiniTime(currentTime)}
          </span>
          <div className="relative flex-1 h-2 flex items-center">
            <div
              className={`w-full h-1 rounded-full overflow-hidden ${
                isLight ? 'bg-black/15' : 'bg-white/15'
              }`}
            >
              <div
                className={`h-full ${isLight ? 'bg-gray-700' : 'bg-cyan-400'}`}
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <input
              type="range"
              min={0}
              max={duration || 1}
              step={0.5}
              value={Math.min(currentTime, duration || 1)}
              onMouseDown={() => setIsDraggingSeek(true)}
              onMouseUp={(e) => {
                setIsDraggingSeek(false);
                audioEngine.seek(Number((e.target as HTMLInputElement).value));
              }}
              onChange={(e) => {
                const v = Number(e.target.value);
                setCurrentTime(v);
                if (!isDraggingSeek) audioEngine.seek(v);
              }}
              aria-label="Seek track position"
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            />
          </div>
          <span className={`text-[9px] tabular-nums shrink-0 ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>
            -{formatMiniTime(Math.max(0, duration - currentTime))}
          </span>
        </div>
      </div>
    </div>
  );
};
