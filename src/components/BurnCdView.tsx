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
  burnedFilePaths?: string[];
  theme: 'dark' | 'light';
  appSettings: AppSettings;
  onQueueChange?: (playlistName: string, tracks: Track[]) => void;
  onMarkTracksBurned?: (filePaths: string[]) => void;
  onOpenBurnSettings: () => void;
  onClose: () => void;
}

interface BurnQueueRow {
  uid: string;
  sourceTrack: Track;
  filePath: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  genre: string;
  year: string;
  duration: number;
  sizeBytes?: number;
  checked: boolean;
}

type BurnColId =
  | 'check'
  | 'num'
  | 'title'
  | 'duration'
  | 'artist'
  | 'album'
  | 'albumArtist'
  | 'genre'
  | 'year'
  | 'order'
  | 'status';

const DEFAULT_BURN_COL_WIDTHS: Record<BurnColId, number> = {
  check: 36,
  num: 38,
  title: 220,
  duration: 60,
  artist: 150,
  album: 145,
  albumArtist: 135,
  genre: 105,
  year: 64,
  order: 92,
  status: 88,
};

const MIN_BURN_COL_WIDTHS: Record<BurnColId, number> = {
  check: 32,
  num: 32,
  title: 100,
  duration: 48,
  artist: 80,
  album: 80,
  albumArtist: 80,
  genre: 64,
  year: 52,
  order: 76,
  status: 64,
};

const LS_BURN_WIDTHS = 'classitunes_burn_col_widths';

function loadBurnColWidths(): Record<BurnColId, number> {
  try {
    const raw = localStorage.getItem(LS_BURN_WIDTHS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const merged = { ...DEFAULT_BURN_COL_WIDTHS };
        for (const key of Object.keys(DEFAULT_BURN_COL_WIDTHS) as BurnColId[]) {
          const v = Number(parsed[key]);
          if (Number.isFinite(v) && v >= MIN_BURN_COL_WIDTHS[key]) {
            merged[key] = v;
          }
        }
        return merged;
      }
    }
  } catch {}
  return { ...DEFAULT_BURN_COL_WIDTHS };
}

function formatDuration(secs: number): string {
  const safe = Math.max(0, Math.floor(secs || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export const BurnCdView: React.FC<BurnCdViewProps> = ({
  playlistName,
  initialTracks,
  preferredBurnerId,
  burnedFilePaths = [],
  theme,
  appSettings,
  onQueueChange,
  onMarkTracksBurned,
  onOpenBurnSettings,
  onClose,
}) => {
  const isLight = theme === 'light';
  const burnedFileSet = useMemo(() => new Set(burnedFilePaths), [burnedFilePaths]);

  const [discTitle, setDiscTitle] = useState<string>(playlistName || 'ClassiTunes CD');
  const [rows, setRows] = useState<BurnQueueRow[]>([]);
  const [burners, setBurners] = useState<CdBurnerDrive[]>([]);
  const [selectedBurnerId, setSelectedBurnerId] = useState<string>('');
  const [isScanning, setIsScanning] = useState(false);

  const [isBurning, setIsBurning] = useState(false);
  const [progress, setProgress] = useState<CdBurnProgressEvent | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [dragRowIdx, setDragRowIdx] = useState<number | null>(null);
  const [colWidths, setColWidths] = useState<Record<BurnColId, number>>(() => loadBurnColWidths());
  const isResizingColRef = React.useRef(false);

  const handleResizeStart = (e: React.MouseEvent, colId: BurnColId) => {
    e.preventDefault();
    e.stopPropagation();
    isResizingColRef.current = true;
    document.body.style.cursor = 'col-resize';
    const startX = e.clientX;
    const startW = colWidths[colId] ?? DEFAULT_BURN_COL_WIDTHS[colId];
    const minW = MIN_BURN_COL_WIDTHS[colId];

    const onMove = (ev: MouseEvent) => {
      const nextW = Math.max(minW, Math.round(startW + (ev.clientX - startX)));
      setColWidths((prev) => ({ ...prev, [colId]: nextW }));
    };

    const onUp = (ev: MouseEvent) => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      setTimeout(() => {
        isResizingColRef.current = false;
      }, 0);
      const finalW = Math.max(minW, Math.round(startW + (ev.clientX - startX)));
      setColWidths((prev) => {
        const updated = { ...prev, [colId]: finalW };
        try {
          localStorage.setItem(LS_BURN_WIDTHS, JSON.stringify(updated));
        } catch {}
        return updated;
      });
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  const totalTableWidth = useMemo(
    () => (Object.keys(DEFAULT_BURN_COL_WIDTHS) as BurnColId[]).reduce((s, k) => s + (colWidths[k] ?? DEFAULT_BURN_COL_WIDTHS[k]), 0),
    [colWidths]
  );

  const discFormat = appSettings.cdBurnFormat || 'AUDIO_CD';
  const writeSpeed = appSettings.cdBurnSpeed ?? 16;
  const gapSeconds = discFormat === 'AUDIO_CD' ? (appSettings.cdBurnGapSeconds ?? 2) : 0;
  const ejectAfter = appSettings.cdBurnEjectAfter !== false;
  const [sortConfig, setSortConfig] = useState<{
    field: 'title' | 'duration' | 'artist' | 'album' | 'albumArtist' | 'genre' | 'year';
    asc: boolean;
  } | null>(null);

  const syncQueueToParent = useCallback(
    (nextTitle: string, nextRows: BurnQueueRow[]) => {
      if (!onQueueChange) return;
      const mapped: Track[] = nextRows.map((r) => {
        const parsedYear = r.year.trim() ? parseInt(r.year.trim(), 10) : undefined;
        return {
          ...r.sourceTrack,
          title: r.title,
          artist: r.artist,
          album: r.album,
          albumArtist: r.albumArtist || undefined,
          genre: r.genre || r.sourceTrack.genre,
          year: parsedYear && Number.isFinite(parsedYear) ? parsedYear : undefined,
        };
      });
      onQueueChange(nextTitle, mapped);
    },
    [onQueueChange]
  );

  const handleSortByColumn = (field: 'title' | 'duration' | 'artist' | 'album' | 'albumArtist' | 'genre' | 'year') => {
    if (isBurning || isResizingColRef.current) return;
    const nextAsc = sortConfig?.field === field ? !sortConfig.asc : true;
    setSortConfig({ field, asc: nextAsc });
    setRows((prev) => {
      const next = [...prev];
      next.sort((a, b) => {
        const cmp =
          field === 'duration'
            ? (a.duration || 0) - (b.duration || 0)
            : field === 'year'
            ? (parseInt(a.year || '0', 10) || 0) - (parseInt(b.year || '0', 10) || 0)
            : (a[field] || '').localeCompare(b[field] || '', undefined, {
                sensitivity: 'base',
                numeric: true,
              });
        return nextAsc ? cmp : -cmp;
      });
      syncQueueToParent(discTitle, next);
      return next;
    });
  };

  // Populate editable burn queue only when initialTracks length/IDs change from outside (e.g. drop or Copy to -> Burn to CD)
  const lastExternalSigRef = React.useRef<string>('');
  useEffect(() => {
    const sig = `${playlistName}::${initialTracks.map((t) => t.id).join(',')}`;
    if (lastExternalSigRef.current === sig) return;
    lastExternalSigRef.current = sig;
    setDiscTitle(playlistName || 'ClassiTunes CD');
    setStatusBanner(null);
    setProgress(null);
    setRows(
      initialTracks
        .filter((t) => Boolean(t.filePath && t.filePath.trim().length > 0))
        .map((t, idx) => ({
          uid: `${t.id}_${idx}`,
          sourceTrack: t,
          filePath: t.filePath!,
          title: t.title || 'Untitled Track',
          artist: t.artist || 'Unknown Artist',
          album: t.album || '',
          albumArtist: t.albumArtist || t.artist || '',
          genre: t.genre || '',
          year: t.year ? String(t.year) : '',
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

  const updateRowField = (
    uid: string,
    field: 'title' | 'artist' | 'album' | 'albumArtist' | 'genre' | 'year',
    value: string
  ) => {
    setRows((prev) => {
      const next = prev.map((r) => (r.uid === uid ? { ...r, [field]: value } : r));
      syncQueueToParent(discTitle, next);
      return next;
    });
  };

  const removeRow = (uid: string) => {
    setRows((prev) => {
      const next = prev.filter((r) => r.uid !== uid);
      syncQueueToParent(discTitle, next);
      return next;
    });
  };

  const moveRow = (fromIdx: number, toIdx: number) => {
    if (toIdx < 0 || toIdx >= rows.length || fromIdx === toIdx) return;
    setRows((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      syncQueueToParent(discTitle, next);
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
        onMarkTracksBurned?.(checkedRows.map((r) => r.filePath));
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
        {/* Far Left: Burn Settings + Blank Disc Status */}
        <div className="flex items-center gap-2 min-w-0 shrink-0">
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

          <button
            type="button"
            disabled={isScanning || isBurning}
            onClick={() => void refreshBurners()}
            title="Refresh blank disc status"
            className={`p-1 rounded-md border transition-colors cursor-pointer disabled:opacity-40 ${
              isLight
                ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-600'
                : 'bg-[#252529] hover:bg-[#303036] border-[#3a3a40] text-gray-300'
            }`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`} />
          </button>

          {activeBurner ? (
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
          ) : (
            <span className="text-[11px] text-amber-500 font-medium">No burner detected</span>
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

        {/* Far Right: Burn Disc + Close */}
        <div className="flex items-center gap-2 shrink-0">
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
          <table
            className={`table-fixed text-left border-collapse ${rowTextClass}`}
            style={{ width: `max(100%, ${totalTableWidth}px)` }}
          >
            <colgroup>
              <col style={{ width: `${colWidths.check}px` }} />
              <col style={{ width: `${colWidths.num}px` }} />
              <col style={{ width: `${colWidths.title}px` }} />
              <col style={{ width: `${colWidths.duration}px` }} />
              <col style={{ width: `${colWidths.artist}px` }} />
              <col style={{ width: `${colWidths.album}px` }} />
              <col style={{ width: `${colWidths.albumArtist}px` }} />
              <col style={{ width: `${colWidths.genre}px` }} />
              <col style={{ width: `${colWidths.year}px` }} />
              <col style={{ width: `${colWidths.order}px` }} />
              <col style={{ width: `${colWidths.status}px` }} />
            </colgroup>
            <thead
              className={`sticky top-0 z-10 border-b text-[11px] font-semibold ${
                isLight
                  ? 'bg-[#e8ecf2] border-gray-300 text-gray-600'
                  : 'bg-[#1a1a1d] border-[#2a2a2e] text-gray-400'
              }`}
            >
              <tr>
                <th className="relative px-2 py-1.5 text-center">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    disabled={isBurning}
                    onChange={toggleAllChecked}
                    className="accent-blue-600 cursor-pointer align-middle"
                    title="Select / deselect all tracks"
                  />
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'check')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th className="relative px-2 py-1.5 text-center">
                  #
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'num')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th
                  onClick={() => handleSortByColumn('title')}
                  title="Click to sort burn order by Title"
                  className="relative px-2 py-1.5 cursor-pointer select-none hover:text-blue-500 transition-colors truncate"
                >
                  Title {sortConfig?.field === 'title' ? (sortConfig.asc ? '▲' : '▼') : ''}
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'title')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th
                  onClick={() => handleSortByColumn('duration')}
                  title="Click to sort burn order by Time"
                  className="relative px-2 py-1.5 text-right cursor-pointer select-none hover:text-blue-500 transition-colors truncate"
                >
                  Time {sortConfig?.field === 'duration' ? (sortConfig.asc ? '▲' : '▼') : ''}
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'duration')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th
                  onClick={() => handleSortByColumn('artist')}
                  title="Click to sort burn order by Artist"
                  className="relative px-2 py-1.5 cursor-pointer select-none hover:text-blue-500 transition-colors truncate"
                >
                  Artist {sortConfig?.field === 'artist' ? (sortConfig.asc ? '▲' : '▼') : ''}
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'artist')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th
                  onClick={() => handleSortByColumn('album')}
                  title="Click to sort burn order by Album"
                  className="relative px-2 py-1.5 cursor-pointer select-none hover:text-blue-500 transition-colors truncate"
                >
                  Album {sortConfig?.field === 'album' ? (sortConfig.asc ? '▲' : '▼') : ''}
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'album')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th
                  onClick={() => handleSortByColumn('albumArtist')}
                  title="Click to sort burn order by Album Artist"
                  className="relative px-2 py-1.5 cursor-pointer select-none hover:text-blue-500 transition-colors truncate"
                >
                  Album Artist {sortConfig?.field === 'albumArtist' ? (sortConfig.asc ? '▲' : '▼') : ''}
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'albumArtist')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th
                  onClick={() => handleSortByColumn('genre')}
                  title="Click to sort burn order by Genre"
                  className="relative px-2 py-1.5 cursor-pointer select-none hover:text-blue-500 transition-colors truncate"
                >
                  Genre {sortConfig?.field === 'genre' ? (sortConfig.asc ? '▲' : '▼') : ''}
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'genre')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th
                  onClick={() => handleSortByColumn('year')}
                  title="Click to sort burn order by Year"
                  className="relative px-2 py-1.5 cursor-pointer select-none hover:text-blue-500 transition-colors truncate"
                >
                  Year {sortConfig?.field === 'year' ? (sortConfig.asc ? '▲' : '▼') : ''}
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'year')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th className="relative px-2 py-1.5 text-center truncate">
                  Order
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'order')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
                <th className="relative px-3 py-1.5 text-right truncate">
                  Status
                  <div
                    onMouseDown={(e) => handleResizeStart(e, 'status')}
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-500/50"
                  />
                </th>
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
                  burnedFileSet.has(row.filePath) ||
                  Boolean(
                    progress &&
                      trackNumInBurn !== null &&
                      ((progress.phase === 'complete' && progress.isComplete) ||
                        (progress.phase === 'burning' && progress.currentIndex > trackNumInBurn))
                  );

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
                    <td className={`px-1.5 ${cellPy}`}>
                      <input
                        type="text"
                        value={row.album}
                        disabled={isBurning}
                        placeholder="Album"
                        onChange={(e) => updateRowField(row.uid, 'album', e.target.value)}
                        className={inlineInputCls}
                      />
                    </td>
                    <td className={`px-1.5 ${cellPy}`}>
                      <input
                        type="text"
                        value={row.albumArtist}
                        disabled={isBurning}
                        placeholder="Album Artist"
                        onChange={(e) => updateRowField(row.uid, 'albumArtist', e.target.value)}
                        className={inlineInputCls}
                      />
                    </td>
                    <td className={`px-1.5 ${cellPy}`}>
                      <input
                        type="text"
                        value={row.genre}
                        disabled={isBurning}
                        placeholder="Genre"
                        onChange={(e) => updateRowField(row.uid, 'genre', e.target.value)}
                        className={inlineInputCls}
                      />
                    </td>
                    <td className={`px-1.5 ${cellPy}`}>
                      <input
                        type="text"
                        value={row.year}
                        disabled={isBurning}
                        placeholder="YYYY"
                        onChange={(e) =>
                          updateRowField(row.uid, 'year', e.target.value.replace(/[^0-9]/g, '').slice(0, 4))
                        }
                        className={`${inlineInputCls} font-mono`}
                      />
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
                      {isActiveTrack ? (
                        <span className={`inline-flex items-center gap-1 text-[11px] capitalize ${isLight ? 'text-blue-600' : 'text-cyan-400'}`}>
                          <Loader2 className="w-3 h-3 animate-spin" />
                          {progress.phase}
                        </span>
                      ) : isDoneTrack ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-500">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Finished
                        </span>
                      ) : (
                        <span className={`text-[10px] ${isLight ? 'text-gray-400' : 'text-gray-600'}`}>
                          {row.checked ? 'Ready' : 'Skip'}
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
