import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Disc,
  Flame,
  RefreshCw,
  Loader2,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  XCircle,
  Settings,
  ArrowUp,
  ArrowDown,
  Trash2,
  X,
} from 'lucide-react';
import { AppSettings, Track } from '../types';
import {
  CdBurnerDrive,
  CdBurnProgressEvent,
  burnPlaylistToCd,
  cancelCdBurn,
  listCdBurners,
} from '../utils/tauriWindow';

interface BurnCdViewProps {
  playlistName: string;
  initialTracks: Track[];
  preferredBurnerId?: string;
  theme: 'dark' | 'light';
  appSettings: AppSettings;
  onOpenBurnSettings: () => void;
  onClose: () => void;
}

interface BurnQueueRow {
  uid: string;
  filePath: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  sizeBytes?: number;
  checked: boolean;
}

function formatDuration(secs: number): string {
  const safe = Math.max(0, Math.floor(secs || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function playBurnCompleteChime(): void {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime + 0.02;
    const notes = [
      { freq: 523.25, start: 0.0, dur: 0.32, gain: 0.14 },
      { freq: 659.25, start: 0.11, dur: 0.34, gain: 0.14 },
      { freq: 783.99, start: 0.22, dur: 0.38, gain: 0.15 },
      { freq: 1046.5, start: 0.33, dur: 0.65, gain: 0.13 },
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
      overtoneGain.gain.setValueAtTime(0.18, now + n.start);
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
    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 1250);
  } catch {}
}

export const BurnCdView: React.FC<BurnCdViewProps> = ({
  playlistName,
  initialTracks,
  preferredBurnerId,
  theme,
  appSettings,
  onOpenBurnSettings,
  onClose,
}) => {
  const isLight = theme === 'light';

  const [discTitle, setDiscTitle] = useState<string>(playlistName || 'ClassiTunes CD');
  const [rows, setRows] = useState<BurnQueueRow[]>([]);
  const [burners, setBurners] = useState<CdBurnerDrive[]>([]);
  const [selectedBurnerId, setSelectedBurnerId] = useState<string>('');
  const [isScanning, setIsScanning] = useState(false);

  const [isBurning, setIsBurning] = useState(false);
  const [progress, setProgress] = useState<CdBurnProgressEvent | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [dragRowIdx, setDragRowIdx] = useState<number | null>(null);

  const discFormat = appSettings.cdBurnFormat || 'AUDIO_CD';
  const writeSpeed = appSettings.cdBurnSpeed ?? 16;
  const gapSeconds = discFormat === 'AUDIO_CD' ? (appSettings.cdBurnGapSeconds ?? 2) : 0;
  const ejectAfter = appSettings.cdBurnEjectAfter !== false;

  // Populate editable burn queue whenever initialTracks change
  useEffect(() => {
    setDiscTitle(playlistName || 'ClassiTunes CD');
    setStatusBanner(null);
    setProgress(null);
    setRows(
      initialTracks
        .filter((t) => Boolean(t.filePath && t.filePath.trim().length > 0))
        .map((t, idx) => ({
          uid: `${t.id}_${idx}`,
          filePath: t.filePath!,
          title: t.title || 'Untitled Track',
          artist: t.artist || 'Unknown Artist',
          album: t.album || '',
          duration: t.duration || 0,
          sizeBytes: t.sizeBytes,
          checked: true,
        }))
    );
  }, [playlistName, initialTracks]);

  const refreshBurners = useCallback(async () => {
    setIsScanning(true);
    try {
      const found = await listCdBurners();
      setBurners(found);
      if (found.length > 0) {
        setSelectedBurnerId((prev) => {
          if (preferredBurnerId && found.some((b) => b.id === preferredBurnerId)) {
            return preferredBurnerId;
          }
          return found.some((b) => b.id === prev) ? prev : found[0].id;
        });
      } else {
        setSelectedBurnerId('');
      }
    } finally {
      setIsScanning(false);
    }
  }, [preferredBurnerId]);

  useEffect(() => {
    void refreshBurners();
  }, [refreshBurners]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let active = true;
    (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const fn = await listen<CdBurnProgressEvent>('cd-burn-progress', (ev) => {
          if (!active) return;
          setProgress(ev.payload);
        });
        if (active) unlisten = fn;
        else fn();
      } catch {}
    })();
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  const activeBurner = burners.find((b) => b.id === selectedBurnerId) || null;
  const maxAudioMin = activeBurner?.maxAudioMinutes || 80;
  const maxMp3Mb = activeBurner && activeBurner.freeMb > 0 ? activeBurner.freeMb : 700;

  const checkedRows = useMemo(() => rows.filter((r) => r.checked), [rows]);
  const allChecked = rows.length > 0 && checkedRows.length === rows.length;

  const totalAudioSecs = useMemo(
    () =>
      checkedRows.reduce((sum, r) => sum + (r.duration || 0), 0) +
      Math.max(0, checkedRows.length - 1) * gapSeconds,
    [checkedRows, gapSeconds]
  );
  const totalAudioMin = totalAudioSecs / 60;

  const estimatedMp3Mb = useMemo(() => {
    const bytes = checkedRows.reduce((sum, r) => {
      const isMp3 = r.filePath.toLowerCase().endsWith('.mp3');
      if (isMp3 && r.sizeBytes && r.sizeBytes > 0) return sum + r.sizeBytes;
      return sum + Math.round(((r.duration || 210) * 192 * 1000) / 8);
    }, 0);
    return bytes / (1024 * 1024);
  }, [checkedRows]);

  const isOverCapacity =
    discFormat === 'AUDIO_CD' ? totalAudioMin > maxAudioMin : estimatedMp3Mb > maxMp3Mb;
  const capacityPct = Math.min(
    100,
    Math.round(
      discFormat === 'AUDIO_CD'
        ? (totalAudioMin / Math.max(1, maxAudioMin)) * 100
        : (estimatedMp3Mb / Math.max(1, maxMp3Mb)) * 100
    )
  );

  const toggleAllChecked = () => {
    const target = !allChecked;
    setRows((prev) => prev.map((r) => ({ ...r, checked: target })));
  };

  const toggleRowChecked = (uid: string) => {
    setRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, checked: !r.checked } : r)));
  };

  const updateRowField = (uid: string, field: 'title' | 'artist', value: string) => {
    setRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, [field]: value } : r)));
  };

  const removeRow = (uid: string) => {
    setRows((prev) => prev.filter((r) => r.uid !== uid));
  };

  const moveRow = (fromIdx: number, toIdx: number) => {
    if (toIdx < 0 || toIdx >= rows.length || fromIdx === toIdx) return;
    setRows((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const handleStartBurn = async () => {
    if (!activeBurner || checkedRows.length === 0 || isBurning || isOverCapacity) return;
    setIsBurning(true);
    setStatusBanner(null);
    setProgress({
      phase: 'preparing',
      currentIndex: 0,
      totalTracks: checkedRows.length,
      currentTitle: '',
      percent: 2,
      message: 'Starting burn…',
      isComplete: false,
    });

    try {
      const res = await burnPlaylistToCd({
        burnerId: activeBurner.id,
        devicePath: activeBurner.devicePath,
        discFormat,
        discTitle: discTitle.trim() || 'ClassiTunes CD',
        writeSpeed,
        gapSeconds,
        ejectAfter,
        tracks: checkedRows.map((r) => ({
          filePath: r.filePath,
          title: r.title.trim() || 'Track',
          artist: r.artist.trim() || 'Unknown Artist',
          durationSecs: r.duration,
        })),
      });

      if (res.success) {
        playBurnCompleteChime();
        setStatusBanner({
          type: 'success',
          text: `${discFormat === 'AUDIO_CD' ? 'Audio CD' : 'MP3 CD'} burned successfully (${res.burnedTracks} tracks)!`,
        });
      } else if (res.cancelled) {
        setStatusBanner({ type: 'info', text: 'CD burn cancelled.' });
      } else {
        setStatusBanner({
          type: 'error',
          text: res.error || 'Burning failed. Make sure a blank CD-R or CD-RW is inserted.',
        });
      }
    } catch (e: any) {
      setStatusBanner({
        type: 'error',
        text: typeof e === 'string' ? e : e?.message || 'Burning failed.',
      });
    } finally {
      setIsBurning(false);
    }
  };

  const handleCancelBurn = async () => {
    await cancelCdBurn();
  };

  const density = appSettings.listViewDensity || 'normal';
  const cellPy = density === 'compact' ? 'py-0.5' : density === 'cozy' ? 'py-1.5' : 'py-1';
  const inputPy = density === 'compact' ? 'py-0' : density === 'cozy' ? 'py-1' : 'py-0.5';
  const rowTextClass = density === 'compact' ? 'text-[11px] leading-tight' : 'text-xs';

  const inlineInputCls = `w-full px-1.5 ${inputPy} rounded border border-transparent focus:outline-none truncate ${rowTextClass} ${
    isLight
      ? 'bg-transparent hover:border-gray-300 focus:bg-white focus:border-blue-500 text-gray-800'
      : 'bg-transparent hover:border-[#3a3a40] focus:bg-[#101012] focus:border-cyan-500 text-gray-200'
  }`;

  const formatLabel = discFormat === 'AUDIO_CD' ? 'Audio CD' : 'MP3 CD';
  const speedLabel = writeSpeed === 0 ? 'Max' : `${writeSpeed}x`;

  return (
    <div
      className={`flex-1 flex flex-col min-h-0 overflow-hidden select-none ${
        isLight ? 'bg-white text-gray-800' : 'bg-[#121212] text-gray-200'
      }`}
    >
      {/* Top Action & Status Strip (matches AudioCdView layout) */}
      <div
        className={`px-4 py-2 border-b shrink-0 flex items-center justify-between gap-3 ${
          isLight
            ? 'bg-gradient-to-b from-[#f7f8fa] to-[#ebedf0] border-gray-300'
            : 'bg-[#1a1a1d] border-[#2a2a2e]'
        }`}
      >
        {/* Left: Burner Drive Selector + Disc Title + Media Status */}
        <div className="flex items-center gap-2 min-w-0">
          <Flame className={`w-4 h-4 shrink-0 ${isLight ? 'text-orange-600' : 'text-amber-400'}`} />

          {burners.length > 0 ? (
            <select
              value={selectedBurnerId}
              disabled={isBurning}
              onChange={(e) => setSelectedBurnerId(e.target.value)}
              className={`px-2 py-1 rounded-md border text-[11px] font-medium outline-none max-w-[200px] ${
                isLight
                  ? 'bg-white border-gray-300 text-gray-800'
                  : 'bg-[#121214] border-[#3a3a40] text-gray-200'
              }`}
              title="Target CD/DVD Burner"
            >
              {burners.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-[11px] text-amber-500 font-medium">No burner detected</span>
          )}

          <button
            type="button"
            disabled={isScanning || isBurning}
            onClick={() => void refreshBurners()}
            title="Refresh optical drives and blank disc status"
            className={`p-1 rounded-md border transition-colors cursor-pointer disabled:opacity-40 ${
              isLight
                ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-600'
                : 'bg-[#252529] hover:bg-[#303036] border-[#3a3a40] text-gray-300'
            }`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`} />
          </button>

          {activeBurner && (
            activeBurner.mediaWritable ? (
              <span className="text-[10px] font-semibold text-emerald-500 flex items-center gap-1 shrink-0">
                <CheckCircle2 className="w-3 h-3" />
                {activeBurner.mediaType} Ready
              </span>
            ) : (
              <span className="text-[10px] font-medium text-amber-500 flex items-center gap-1 shrink-0">
                <AlertTriangle className="w-3 h-3" />
                Insert Blank Disc
              </span>
            )
          )}
        </div>

        {/* Center: Live Burn Progress, Status Pill, or Capacity Meter */}
        <div className="flex-1 min-w-0 flex items-center justify-center px-2">
          {isBurning && progress ? (
            <div
              className={`w-full max-w-md px-3 py-1 rounded-md border flex items-center gap-2.5 text-[11px] ${
                isLight
                  ? 'bg-blue-50/90 border-blue-200 text-blue-900'
                  : 'bg-cyan-950/35 border-cyan-900/60 text-cyan-200'
              }`}
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span className="truncate font-medium">{progress.message}</span>
              <div className={`w-24 shrink-0 h-1.5 rounded-full overflow-hidden ${isLight ? 'bg-blue-200' : 'bg-[#2a2a2e]'}`}>
                <div
                  className={`h-full transition-all duration-200 ${isLight ? 'bg-blue-600' : 'bg-cyan-500'}`}
                  style={{ width: `${Math.min(100, Math.max(2, progress.percent))}%` }}
                />
              </div>
              <span className="font-mono shrink-0 text-[10px]">{progress.percent}%</span>
            </div>
          ) : statusBanner ? (
            <div
              className={`max-w-lg px-2.5 py-1 rounded-md border flex items-center gap-1.5 text-[11px] truncate ${
                statusBanner.type === 'success'
                  ? isLight
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-emerald-950/35 border-emerald-900/60 text-emerald-300'
                  : statusBanner.type === 'error'
                  ? isLight
                    ? 'bg-red-50 border-red-200 text-red-800'
                    : 'bg-red-950/35 border-red-900/60 text-red-300'
                  : isLight
                  ? 'bg-blue-50 border-blue-200 text-blue-800'
                  : 'bg-blue-950/35 border-blue-900/60 text-blue-300'
              }`}
            >
              {statusBanner.type === 'success' ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="truncate">{statusBanner.text}</span>
              <button
                type="button"
                onClick={() => setStatusBanner(null)}
                className="opacity-70 hover:opacity-100 text-[10px] pl-1 shrink-0 cursor-pointer"
              >
                ✕
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 max-w-sm w-full justify-center">
              <div className="flex-1 max-w-[160px] h-1.5 rounded-full overflow-hidden bg-black/15 dark:bg-white/10">
                <div
                  className={`h-full transition-all ${
                    isOverCapacity ? 'bg-red-500' : isLight ? 'bg-blue-600' : 'bg-cyan-500'
                  }`}
                  style={{ width: `${capacityPct}%` }}
                />
              </div>
              <span
                className={`text-[11px] font-mono shrink-0 ${
                  isOverCapacity ? 'text-red-500 font-bold' : isLight ? 'text-gray-600' : 'text-gray-400'
                }`}
              >
                {discFormat === 'AUDIO_CD'
                  ? `${totalAudioMin.toFixed(1)} / ${maxAudioMin} min`
                  : `${estimatedMp3Mb.toFixed(1)} / ${maxMp3Mb} MB`}
              </span>
            </div>
          )}
        </div>

        {/* Far Right: Burn Settings + Burn Disc + Close */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenBurnSettings}
            disabled={isBurning}
            className={`px-2.5 py-1 rounded-md border text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 ${
              isLight
                ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                : 'bg-[#252529] hover:bg-[#303036] border-[#3a3a40] text-gray-200'
            }`}
            title="Configure Disc Format, Write Speed, Gap, and Eject in Preferences"
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Burn Settings</span>
          </button>

          {!isBurning ? (
            <button
              type="button"
              onClick={() => void handleStartBurn()}
              disabled={!activeBurner || checkedRows.length === 0 || isOverCapacity}
              className={`px-3 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                isLight
                  ? 'bg-blue-600 hover:bg-blue-700 text-white'
                  : 'bg-cyan-600 hover:bg-cyan-500 text-white'
              }`}
              title={
                isOverCapacity
                  ? 'Uncheck or remove songs so the disc fits within capacity'
                  : `Burn ${checkedRows.length} songs as ${formatLabel} (${speedLabel})`
              }
            >
              <Flame className="w-3.5 h-3.5" />
              <span>
                Burn ({checkedRows.length}) · {formatLabel}
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleCancelBurn()}
              className="px-3 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white shadow-sm cursor-pointer"
            >
              <XCircle className="w-3.5 h-3.5" />
              <span>Cancel</span>
            </button>
          )}

          {!isBurning && (
            <button
              type="button"
              onClick={onClose}
              title="Close Burn Queue"
              className={`p-1 rounded-md transition-colors cursor-pointer ${
                isLight ? 'hover:bg-black/10 text-gray-500' : 'hover:bg-white/10 text-gray-400'
              }`}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Over-Capacity Warning Bar */}
      {isOverCapacity && !isBurning && (
        <div
          className={`px-4 py-1.5 border-b shrink-0 flex items-center gap-2 text-[11px] ${
            isLight ? 'bg-red-50 border-red-200 text-red-800' : 'bg-red-950/35 border-red-900/50 text-red-300'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>
            Selection exceeds {discFormat === 'AUDIO_CD' ? `${maxAudioMin}-minute Audio CD` : `${maxMp3Mb} MB MP3 CD`} capacity.
            Uncheck or remove tracks below, or switch format in <b>Burn Settings</b>.
          </span>
        </div>
      )}

      {/* Editable Track Queue Table */}
      <div className="flex-1 min-h-0 overflow-auto">
        {rows.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-xs opacity-60">
            <Disc className="w-10 h-10" />
            <span>No songs in the burn queue.</span>
          </div>
        ) : (
          <table className={`w-full text-left border-collapse ${rowTextClass} min-w-[740px]`}>
            <thead
              className={`sticky top-0 z-10 border-b text-[11px] font-semibold ${
                isLight
                  ? 'bg-[#e8ecf2] border-gray-300 text-gray-600'
                  : 'bg-[#1a1a1d] border-[#2a2a2e] text-gray-400'
              }`}
            >
              <tr>
                <th className="w-9 px-2 py-1.5 text-center">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    disabled={isBurning}
                    onChange={toggleAllChecked}
                    className="accent-blue-600 cursor-pointer align-middle"
                    title="Select / deselect all tracks"
                  />
                </th>
                <th className="w-9 px-2 py-1.5 text-center">#</th>
                <th className="px-2 py-1.5 min-w-[200px]">Title</th>
                <th className="w-16 px-2 py-1.5 text-right">Time</th>
                <th className="px-2 py-1.5 min-w-[150px]">Artist</th>
                <th className="px-2 py-1.5 min-w-[150px]">Album</th>
                <th className="w-24 px-2 py-1.5 text-center">Order</th>
                <th className="w-24 px-3 py-1.5 text-right">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const checkedIdx = checkedRows.findIndex((r) => r.uid === row.uid);
                const trackNumInBurn = checkedIdx >= 0 ? checkedIdx + 1 : null;
                const isActiveTrack =
                  isBurning &&
                  progress &&
                  trackNumInBurn !== null &&
                  progress.currentIndex === trackNumInBurn &&
                  !progress.isComplete;
                const isDoneTrack =
                  progress &&
                  trackNumInBurn !== null &&
                  ((progress.phase === 'complete' && progress.isComplete) ||
                    (progress.phase === 'burning' && progress.currentIndex > trackNumInBurn));

                return (
                  <tr
                    key={row.uid}
                    draggable={!isBurning}
                    onDragStart={() => setDragRowIdx(index)}
                    onDragOver={(e) => {
                      if (dragRowIdx === null || dragRowIdx === index) return;
                      e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragRowIdx !== null && dragRowIdx !== index) {
                        moveRow(dragRowIdx, index);
                      }
                      setDragRowIdx(null);
                    }}
                    onDragEnd={() => setDragRowIdx(null)}
                    className={`border-b transition-colors ${
                      dragRowIdx === index ? 'opacity-40' : ''
                    } ${
                      index % 2 === 1
                        ? isLight
                          ? 'bg-[#f4f7fb] border-gray-200/70 hover:bg-blue-50/70'
                          : 'bg-white/[0.025] border-[#222226] hover:bg-white/[0.05]'
                        : isLight
                        ? 'bg-white border-gray-200/70 hover:bg-blue-50/70'
                        : 'bg-transparent border-[#222226] hover:bg-white/[0.05]'
                    }`}
                  >
                    <td className={`px-2 ${cellPy} text-center`}>
                      <input
                        type="checkbox"
                        checked={row.checked}
                        disabled={isBurning}
                        onChange={() => toggleRowChecked(row.uid)}
                        className="accent-blue-600 cursor-pointer align-middle"
                      />
                    </td>
                    <td className={`px-2 ${cellPy} text-center font-mono ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                      {trackNumInBurn ?? '—'}
                    </td>
                    <td className={`px-1.5 ${cellPy}`}>
                      <input
                        type="text"
                        value={row.title}
                        disabled={isBurning}
                        onChange={(e) => updateRowField(row.uid, 'title', e.target.value)}
                        className={`${inlineInputCls} font-medium`}
                      />
                    </td>
                    <td className={`px-2 ${cellPy} text-right font-mono ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>
                      {formatDuration(row.duration)}
                    </td>
                    <td className={`px-1.5 ${cellPy}`}>
                      <input
                        type="text"
                        value={row.artist}
                        disabled={isBurning}
                        onChange={(e) => updateRowField(row.uid, 'artist', e.target.value)}
                        className={inlineInputCls}
                      />
                    </td>
                    <td className={`px-2 ${cellPy} truncate ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>
                      {row.album}
                    </td>
                    <td className={`px-2 ${cellPy} text-center`}>
                      <div className="inline-flex items-center gap-0.5">
                        <button
                          type="button"
                          disabled={isBurning || index === 0}
                          onClick={() => moveRow(index, index - 1)}
                          title="Move track up"
                          className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={isBurning || index === rows.length - 1}
                          onClick={() => moveRow(index, index + 1)}
                          title="Move track down"
                          className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={isBurning}
                          onClick={() => removeRow(row.uid)}
                          title="Remove from burn queue"
                          className="p-1 rounded hover:bg-red-500/20 text-red-500/80 hover:text-red-500 disabled:opacity-25 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </td>
                    <td className={`px-3 ${cellPy} text-right whitespace-nowrap`}>
                      {isDoneTrack ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-500">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Done
                        </span>
                      ) : isActiveTrack ? (
                        <span className={`inline-flex items-center gap-1 text-[11px] capitalize ${isLight ? 'text-blue-600' : 'text-cyan-400'}`}>
                          <Loader2 className="w-3 h-3 animate-spin" />
                          {progress.phase}
                        </span>
                      ) : (
                        <span className={`text-[10px] ${isLight ? 'text-gray-400' : 'text-gray-600'}`}>
                          {row.checked ? 'Ready' : 'Skipped'}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
