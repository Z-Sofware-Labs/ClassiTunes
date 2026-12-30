import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Disc,
  Loader2,
  Download,
  Search,
  ArrowUpFromLine,
  CheckCircle2,
  AlertCircle,
  Settings,
  XCircle,
  Image as ImageIcon,
  Music,
  SlidersHorizontal,
  RotateCcw,
  Info,
  X,
  ClipboardPaste,
} from 'lucide-react';
import { AppSettings, Track } from '../types';
import { platformInfo } from '../utils/platform';
import {
  AudioCdDrive,
  CdLookupRelease,
  CdRipProgressEvent,
  ItunesAlbumResult,
  cancelCdRip,
  lookupCdMetadata,
  searchItunesAlbums,
  fetchItunesAlbumTracks,
  cacheCdCoverImage,
  ripAudioCd,
  resolveNativeCoverUrlSync,
  isTauri,
} from '../utils/tauriWindow';

interface AudioCdViewProps {
  cdDrive: AudioCdDrive;
  theme: 'dark' | 'light';
  appSettings: AppSettings;
  currentTrack: Track | null;
  isPlaying: boolean;
  loadingTrackNumber: number | null;
  lookupTrigger?: number;
  infoTrigger?: number;
  playFirstTrigger?: number;
  openColumnsTrigger?: number;
  activeRipSession?: {
    isRipping: boolean;
    discId: string | null;
    progress: CdRipProgressEvent | null;
    completedTracks: number[];
    rippingTrackNumbers?: number[];
  };
  onRipSessionStart?: (discId: string, trackNumbers: number[]) => void;
  onRipSessionEnd?: () => void;
  onPlayCdTrack: (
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
      startSector: number;
      endSector: number;
      durationSecs: number;
      aiffPath?: string | null;
    }>
  ) => void;
  onTogglePlayPause: () => void;
  onEjectCd: (drivePath: string) => void;
  onOpenCdSettings: () => void;
  onRipComplete: (rippedFiles: string[]) => void;
  onUpdateCdCover?: (discId: string, coverUrl: string) => void;
}

interface EditableTrackRow {
  trackNumber: number;
  startSector: number;
  endSector: number;
  durationSecs: number;
  title: string;
  artist: string;
  aiffPath?: string | null;
  checked: boolean;
}

type CdColumnId =
  | 'check'
  | 'trackNumber'
  | 'title'
  | 'time'
  | 'artist'
  | 'albumTitle'
  | 'albumArtist'
  | 'genre'
  | 'year'
  | 'status';

interface CdColumnDef {
  id: CdColumnId;
  label: string;
  defaultWidth: number;
  minWidth: number;
  align?: 'left' | 'center' | 'right';
  required?: boolean;
}

const CD_COLUMNS: CdColumnDef[] = [
  { id: 'check', label: 'Check', defaultWidth: 36, minWidth: 32, align: 'center' },
  { id: 'trackNumber', label: '#', defaultWidth: 38, minWidth: 32, align: 'center' },
  { id: 'title', label: 'Title', defaultWidth: 220, minWidth: 110, required: true },
  { id: 'time', label: 'Time', defaultWidth: 58, minWidth: 48, align: 'right' },
  { id: 'artist', label: 'Artist', defaultWidth: 150, minWidth: 90 },
  { id: 'albumTitle', label: 'Album Title', defaultWidth: 165, minWidth: 95 },
  { id: 'albumArtist', label: 'Album Artist', defaultWidth: 145, minWidth: 90 },
  { id: 'genre', label: 'Genre', defaultWidth: 110, minWidth: 70 },
  { id: 'year', label: 'Year', defaultWidth: 64, minWidth: 54 },
  { id: 'status', label: 'Status', defaultWidth: 92, minWidth: 68, align: 'right' },
];

const CD_COLUMN_MAP: Record<CdColumnId, CdColumnDef> = CD_COLUMNS.reduce(
  (acc, c) => {
    acc[c.id] = c;
    return acc;
  },
  {} as Record<CdColumnId, CdColumnDef>
);

const DEFAULT_CD_ORDER: CdColumnId[] = CD_COLUMNS.map((c) => c.id);
const DEFAULT_CD_VISIBLE: CdColumnId[] = [...DEFAULT_CD_ORDER];
const DEFAULT_CD_WIDTHS: Record<CdColumnId, number> = CD_COLUMNS.reduce(
  (acc, c) => {
    acc[c.id] = c.defaultWidth;
    return acc;
  },
  {} as Record<CdColumnId, number>
);

const LS_CD_ORDER = 'classitunes_cd_column_order';
const LS_CD_VISIBLE = 'classitunes_cd_visible_columns';
const LS_CD_WIDTHS = 'classitunes_cd_column_widths';
const LS_CD_META_PREFIX = 'classitunes_cd_meta_v1_';

interface SavedCdMetadata {
  albumTitle: string;
  albumArtist: string;
  year: string;
  genre: string;
  coverUrl: string;
  tracks: Record<number, { title: string; artist: string; checked?: boolean }>;
}

// In-memory cache preserves full CD metadata (including large pasted base64 covers) across view switches,
// while localStorage persists across app restarts and CD re-insertions (like classic iTunes' CD Info.cidb).
const MEMORY_CD_META_CACHE = new Map<string, SavedCdMetadata>();

function loadSavedCdMeta(discId: string): SavedCdMetadata | null {
  if (!discId) return null;
  const mem = MEMORY_CD_META_CACHE.get(discId);
  if (mem) return mem;
  try {
    const raw = localStorage.getItem(`${LS_CD_META_PREFIX}${discId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const meta = parsed as SavedCdMetadata;
      MEMORY_CD_META_CACHE.set(discId, meta);
      return meta;
    }
  } catch {}
  return null;
}

function saveCdMeta(discId: string, meta: SavedCdMetadata): void {
  if (!discId) return;
  MEMORY_CD_META_CACHE.set(discId, meta);
  try {
    localStorage.setItem(`${LS_CD_META_PREFIX}${discId}`, JSON.stringify(meta));
  } catch {
    // If a large pasted base64 cover exceeds localStorage's ~5MB quota, still persist all text metadata
    // (and keep the full cover in MEMORY_CD_META_CACHE for this session).
    try {
      const lightMeta: SavedCdMetadata = {
        ...meta,
        coverUrl: meta.coverUrl.startsWith('data:') ? '' : meta.coverUrl,
      };
      localStorage.setItem(`${LS_CD_META_PREFIX}${discId}`, JSON.stringify(lightMeta));
    } catch {}
  }
}

function loadSavedOrder(): CdColumnId[] {
  try {
    const raw = localStorage.getItem(LS_CD_ORDER);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((id): id is CdColumnId => id in CD_COLUMN_MAP);
        const missing = DEFAULT_CD_ORDER.filter((id) => !valid.includes(id));
        return [...valid, ...missing];
      }
    }
  } catch {}
  return [...DEFAULT_CD_ORDER];
}

function loadSavedVisible(order: CdColumnId[]): CdColumnId[] {
  try {
    const raw = localStorage.getItem(LS_CD_VISIBLE);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const set = new Set<CdColumnId>(parsed.filter((id): id is CdColumnId => id in CD_COLUMN_MAP));
        set.add('title');
        return order.filter((id) => set.has(id));
      }
    }
  } catch {}
  return [...DEFAULT_CD_VISIBLE];
}

function loadSavedWidths(): Record<CdColumnId, number> {
  try {
    const raw = localStorage.getItem(LS_CD_WIDTHS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const merged = { ...DEFAULT_CD_WIDTHS };
        for (const col of CD_COLUMNS) {
          const v = parsed[col.id];
          if (typeof v === 'number' && Number.isFinite(v) && v >= col.minWidth) {
            merged[col.id] = Math.round(v);
          }
        }
        return merged;
      }
    }
  } catch {}
  return { ...DEFAULT_CD_WIDTHS };
}

function formatDuration(secs: number): string {
  const safe = Math.max(0, Math.floor(secs || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export const AudioCdView: React.FC<AudioCdViewProps> = ({
  cdDrive,
  theme,
  appSettings,
  currentTrack,
  isPlaying,
  loadingTrackNumber,
  lookupTrigger = 0,
  infoTrigger = 0,
  playFirstTrigger = 0,
  openColumnsTrigger = 0,
  activeRipSession,
  onRipSessionStart,
  onRipSessionEnd,
  onPlayCdTrack,
  onTogglePlayPause,
  onEjectCd,
  onOpenCdSettings,
  onRipComplete,
  onUpdateCdCover,
}) => {
  const isLight = theme === 'light';
  const isMac = platformInfo.isMacOS;
  const coverInputRef = useRef<HTMLInputElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const colMenuRef = useRef<HTMLDivElement>(null);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const lastLookupTriggerRef = useRef<number>(lookupTrigger);
  const lastInfoTriggerRef = useRef<number>(infoTrigger);
  const lastPlayFirstTriggerRef = useRef<number>(playFirstTrigger);
  const lastColumnsTriggerRef = useRef<number>(openColumnsTrigger);

  // Manual CD "Get Info" Modal State + Apple iTunes Album Search
  const [isCdInfoModalOpen, setIsCdInfoModalOpen] = useState(false);
  const [cdInfoDraft, setCdInfoDraft] = useState({
    albumTitle: '',
    albumArtist: '',
    genre: '',
    year: '',
    coverUrl: '',
  });
  // Single or Multi-Track Song Info modal (opened from right-click context menu -> Get Info)
  const [songInfoModal, setSongInfoModal] = useState<{
    trackNumbers: number[];
    title: string;
    artist: string;
    artistTouched: boolean;
    artistMixed: boolean;
    albumTitle: string;
    albumArtist: string;
    genre: string;
    year: string;
    coverUrl: string;
  } | null>(null);
  const [itunesQuery, setItunesQuery] = useState('');
  const [itunesResults, setItunesResults] = useState<ItunesAlbumResult[]>([]);
  const [isSearchingItunes, setIsSearchingItunes] = useState(false);
  const [applyingItunesId, setApplyingItunesId] = useState<number | null>(null);
  const [itunesSearchError, setItunesSearchError] = useState<string | null>(null);

  // Row selection + translucent rubber-band marquee box state
  const [selectedTrackNums, setSelectedTrackNums] = useState<number[]>([]);
  const selectedTrackNumsRef = useRef<number[]>([]);
  selectedTrackNumsRef.current = selectedTrackNums;
  // Classic iTunes single-click-to-edit cell state (no hover input borders; double-click plays track)
  const [editingCell, setEditingCell] = useState<{
    trackNumber: number;
    field: 'title' | 'artist' | 'albumTitle' | 'albumArtist' | 'genre' | 'year';
  } | null>(null);
  const editClickTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (editClickTimerRef.current !== null) {
        window.clearTimeout(editClickTimerRef.current);
      }
    };
  }, []);
  const [selectionBox, setSelectionBox] = useState<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);
  const isBoxMouseDownRef = useRef(false);
  const isBoxDraggingRef = useRef(false);
  const boxStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const boxInitialSelectionRef = useRef<number[]>([]);
  const boxRowRectsRef = useRef<Array<{ trackNumber: number; rect: DOMRect }>>([]);
  const boxBlankClickRef = useRef(false);

  const initialSavedMeta = useMemo(() => loadSavedCdMeta(cdDrive.discId), [cdDrive.discId]);

  const [albumTitle, setAlbumTitle] = useState<string>(
    () => initialSavedMeta?.albumTitle || cdDrive.label || 'Audio CD'
  );
  const [albumArtist, setAlbumArtist] = useState<string>(
    () => initialSavedMeta?.albumArtist || 'Unknown Artist'
  );
  const [year, setYear] = useState<string>(() => initialSavedMeta?.year || '');
  const [genre, setGenre] = useState<string>(() => initialSavedMeta?.genre || '');
  const [coverUrl, setCoverUrl] = useState<string>(() => initialSavedMeta?.coverUrl || '');
  const [rows, setRows] = useState<EditableTrackRow[]>(() =>
    cdDrive.tracks.map((t) => {
      const savedTrk = initialSavedMeta?.tracks?.[t.trackNumber];
      return {
        trackNumber: t.trackNumber,
        startSector: t.startSector,
        endSector: t.endSector,
        durationSecs: t.durationSecs,
        title: savedTrk?.title || t.title || `Track ${t.trackNumber.toString().padStart(2, '0')}`,
        artist: savedTrk?.artist || t.artist || '',
        aiffPath: t.aiffPath ?? null,
        checked: savedTrk?.checked ?? true,
      };
    })
  );

  // Customizable columns state (persisted in localStorage)
  const [columnOrder, setColumnOrder] = useState<CdColumnId[]>(() => loadSavedOrder());
  const [visibleColumns, setVisibleColumns] = useState<CdColumnId[]>(() => loadSavedVisible(loadSavedOrder()));
  const [columnWidths, setColumnWidths] = useState<Record<CdColumnId, number>>(() => loadSavedWidths());
  const [colMenuPos, setColMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [draggingCol, setDraggingCol] = useState<CdColumnId | null>(null);
  const [dragOverCol, setDragOverCol] = useState<{ id: CdColumnId; side: 'before' | 'after' } | null>(null);
  const [isResizingCol, setIsResizingCol] = useState(false);
  const isResizingColRef = useRef(false);

  // CD Info lookup state (MusicBrainz, Apple iTunes, or Both)
  const [isLookingUp, setIsLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupReleases, setLookupReleases] = useState<CdLookupRelease[]>([]);
  const [selectedReleaseIdx, setSelectedReleaseIdx] = useState<number>(0);
  const [lookupSource, setLookupSource] = useState<'both' | 'musicbrainz' | 'itunes'>('both');
  const [modalLookupStatus, setModalLookupStatus] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  // Ripping state (hydrated from App-level activeRipSession, strictly scoped to this discId
  // so swapping to a different CD never carries over completed/progress status from the previous disc)
  const isSameRipSessionDisc = Boolean(
    activeRipSession?.discId && activeRipSession.discId === cdDrive.discId
  );
  const isThisDiscRipping = Boolean(activeRipSession?.isRipping && isSameRipSessionDisc);
  const [localIsRipping, setLocalIsRipping] = useState(false);
  const isRipping = localIsRipping || isThisDiscRipping;
  const ripProgress = isSameRipSessionDisc ? (activeRipSession?.progress ?? null) : null;
  const completedTracks = useMemo(
    () => new Set<number>(isSameRipSessionDisc ? (activeRipSession?.completedTracks ?? []) : []),
    [isSameRipSessionDisc, activeRipSession?.completedTracks]
  );
  const activeRipTrackSet = useMemo(
    () => new Set<number>(isSameRipSessionDisc ? (activeRipSession?.rippingTrackNumbers ?? []) : []),
    [isSameRipSessionDisc, activeRipSession?.rippingTrackNumbers]
  );
  const [ripMessage, setRipMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Track which discId is currently hydrated in state so switching discs reloads cleanly without overwriting
  const hydratedDiscIdRef = useRef<string>(cdDrive.discId);

  // CD-only right-click context menu
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

  // Reload persisted CD metadata only when the physical discId actually changes
  useEffect(() => {
    if (hydratedDiscIdRef.current === cdDrive.discId) return;
    hydratedDiscIdRef.current = cdDrive.discId;
    const saved = loadSavedCdMeta(cdDrive.discId);
    setAlbumTitle(saved?.albumTitle || cdDrive.label || 'Audio CD');
    setAlbumArtist(saved?.albumArtist || 'Unknown Artist');
    setYear(saved?.year || '');
    setGenre(saved?.genre || '');
    setCoverUrl(saved?.coverUrl || '');
    setLookupReleases([]);
    setSelectedReleaseIdx(0);
    setLookupError(null);
    setRipMessage(null);
    setSelectedTrackNums([]);
    setRows(
      cdDrive.tracks.map((t) => {
        const savedTrk = saved?.tracks?.[t.trackNumber];
        return {
          trackNumber: t.trackNumber,
          startSector: t.startSector,
          endSector: t.endSector,
          durationSecs: t.durationSecs,
          title: savedTrk?.title || t.title || `Track ${t.trackNumber.toString().padStart(2, '0')}`,
          artist: savedTrk?.artist || t.artist || '',
          aiffPath: t.aiffPath ?? null,
          checked: savedTrk?.checked ?? true,
        };
      })
    );
  }, [cdDrive.discId, cdDrive.drivePath, cdDrive.label, cdDrive.tracks]);

  // Auto-save CD metadata per discId whenever the user edits cells, pastes cover art, or fetches album info
  useEffect(() => {
    if (hydratedDiscIdRef.current !== cdDrive.discId || rows.length === 0) return;
    const trackMap: Record<number, { title: string; artist: string; checked: boolean }> = {};
    for (const r of rows) {
      trackMap[r.trackNumber] = { title: r.title, artist: r.artist, checked: r.checked };
    }
    saveCdMeta(cdDrive.discId, {
      albumTitle,
      albumArtist,
      year,
      genre,
      coverUrl,
      tracks: trackMap,
    });
  }, [cdDrive.discId, albumTitle, albumArtist, year, genre, coverUrl, rows]);

  // Global mouse listeners for Audio CD translucent rubber-band selection box
  useEffect(() => {
    const resetBox = () => {
      isBoxMouseDownRef.current = false;
      isBoxDraggingRef.current = false;
      boxStartPosRef.current = null;
      boxBlankClickRef.current = false;
      setSelectionBox(null);
    };

    const onMove = (e: MouseEvent) => {
      if (!isBoxMouseDownRef.current || !boxStartPosRef.current) return;
      const dx = e.clientX - boxStartPosRef.current.x;
      const dy = e.clientY - boxStartPosRef.current.y;
      if (!isBoxDraggingRef.current && Math.hypot(dx, dy) > 5) {
        isBoxDraggingRef.current = true;
      }
      if (!isBoxDraggingRef.current) return;

      setSelectionBox({
        startX: boxStartPosRef.current.x,
        startY: boxStartPosRef.current.y,
        currentX: e.clientX,
        currentY: e.clientY,
      });

      const left = Math.min(boxStartPosRef.current.x, e.clientX);
      const top = Math.min(boxStartPosRef.current.y, e.clientY);
      const right = Math.max(boxStartPosRef.current.x, e.clientX);
      const bottom = Math.max(boxStartPosRef.current.y, e.clientY);

      const hit: number[] = [];
      for (const item of boxRowRectsRef.current) {
        const r = item.rect;
        if (!(right <= r.left || left >= r.right || bottom <= r.top || top >= r.bottom)) {
          hit.push(item.trackNumber);
        }
      }
      setSelectedTrackNums(Array.from(new Set([...boxInitialSelectionRef.current, ...hit])));
    };

    const onUp = () => {
      if (!isBoxMouseDownRef.current) return;
      if (!isBoxDraggingRef.current && boxBlankClickRef.current) {
        setSelectedTrackNums([]);
      }
      resetBox();
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', resetBox);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', resetBox);
    };
  }, []);

  const handleCdTableMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, select, textarea, a, svg, th')) return;

    const isRow = Boolean(target.closest('tbody tr[data-cd-track]'));
    boxBlankClickRef.current = !isRow;
    isBoxMouseDownRef.current = true;
    isBoxDraggingRef.current = false;
    boxStartPosRef.current = { x: e.clientX, y: e.clientY };
    boxInitialSelectionRef.current = e.shiftKey || e.ctrlKey || e.metaKey ? [...selectedTrackNumsRef.current] : [];

    const rects: Array<{ trackNumber: number; rect: DOMRect }> = [];
    const container = tableContainerRef.current;
    if (container) {
      container.querySelectorAll<HTMLElement>('tbody tr[data-cd-track]').forEach((el) => {
        const num = Number(el.getAttribute('data-cd-track'));
        const rect = el.getBoundingClientRect();
        if (Number.isFinite(num) && rect.width > 0 && rect.height > 0) {
          rects.push({ trackNumber: num, rect });
        }
      });
    }
    boxRowRectsRef.current = rects;
  };

  const handleCdRowClick = (trackNumber: number, e: React.MouseEvent) => {
    if (isBoxDraggingRef.current) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input')) return;

    if (e.ctrlKey || e.metaKey) {
      setSelectedTrackNums((prev) =>
        prev.includes(trackNumber) ? prev.filter((n) => n !== trackNumber) : [...prev, trackNumber]
      );
    } else if (e.shiftKey && selectedTrackNumsRef.current.length > 0) {
      const anchor = selectedTrackNumsRef.current[selectedTrackNumsRef.current.length - 1];
      const lo = Math.min(anchor, trackNumber);
      const hi = Math.max(anchor, trackNumber);
      const range = rows.filter((r) => r.trackNumber >= lo && r.trackNumber <= hi).map((r) => r.trackNumber);
      setSelectedTrackNums(Array.from(new Set([...selectedTrackNumsRef.current, ...range])));
    } else {
      setSelectedTrackNums([trackNumber]);
    }
  };

  const setCheckedForSelected = (checked: boolean) => {
    const selSet = new Set(selectedTrackNums);
    if (selSet.size === 0) return;
    setRows((prev) => prev.map((r) => (selSet.has(r.trackNumber) ? { ...r, checked } : r)));
  };

  // Dismiss menus on outside click / Escape
  useEffect(() => {
    if (!contextMenu && !colMenuPos) return;
    const onDown = (e: MouseEvent) => {
      if (contextMenu && contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
      if (colMenuPos && colMenuRef.current && !colMenuRef.current.contains(e.target as Node)) {
        setColMenuPos(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
        setColMenuPos(null);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [contextMenu, colMenuPos]);

  // Column customization helpers
  const persistColumns = useCallback(
    (order: CdColumnId[], visible: CdColumnId[]) => {
      setColumnOrder(order);
      setVisibleColumns(visible);
      try {
        localStorage.setItem(LS_CD_ORDER, JSON.stringify(order));
        localStorage.setItem(LS_CD_VISIBLE, JSON.stringify(visible));
      } catch {}
    },
    []
  );

  const toggleColumnVisibility = (colId: CdColumnId) => {
    if (CD_COLUMN_MAP[colId].required) return;
    const isCurrentlyVisible = visibleColumns.includes(colId);
    let nextVisible: CdColumnId[];
    if (isCurrentlyVisible) {
      nextVisible = visibleColumns.filter((id) => id !== colId);
    } else {
      const nextSet = new Set([...visibleColumns, colId]);
      nextVisible = columnOrder.filter((id) => nextSet.has(id));
    }
    persistColumns(columnOrder, nextVisible);
  };

  const resetColumns = () => {
    const order = [...DEFAULT_CD_ORDER];
    const visible = [...DEFAULT_CD_VISIBLE];
    const widths = { ...DEFAULT_CD_WIDTHS };
    persistColumns(order, visible);
    setColumnWidths(widths);
    try {
      localStorage.setItem(LS_CD_WIDTHS, JSON.stringify(widths));
    } catch {}
  };

  const reorderColumns = (fromId: CdColumnId, toId: CdColumnId, side: 'before' | 'after') => {
    if (fromId === toId) return;
    const nextOrder = columnOrder.filter((id) => id !== fromId);
    const targetIdx = nextOrder.indexOf(toId);
    if (targetIdx === -1) return;
    const insertIdx = side === 'after' ? targetIdx + 1 : targetIdx;
    nextOrder.splice(insertIdx, 0, fromId);

    const visibleSet = new Set(visibleColumns);
    const nextVisible = nextOrder.filter((id) => visibleSet.has(id));
    persistColumns(nextOrder, nextVisible);
  };

  const handleResizeStart = (e: React.MouseEvent, colId: CdColumnId) => {
    e.preventDefault();
    e.stopPropagation();
    isResizingColRef.current = true;
    setIsResizingCol(true);
    document.body.style.cursor = 'col-resize';
    const startX = e.clientX;
    const startW = columnWidths[colId] ?? CD_COLUMN_MAP[colId].defaultWidth;
    const minW = CD_COLUMN_MAP[colId].minWidth;

    const onMove = (ev: MouseEvent) => {
      const nextW = Math.max(minW, Math.round(startW + (ev.clientX - startX)));
      setColumnWidths((prev) => ({ ...prev, [colId]: nextW }));
    };

    const onUp = (ev: MouseEvent) => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      isResizingColRef.current = false;
      setIsResizingCol(false);
      document.body.style.cursor = '';
      const finalW = Math.max(minW, Math.round(startW + (ev.clientX - startX)));
      setColumnWidths((prev) => {
        const updated = { ...prev, [colId]: finalW };
        try {
          localStorage.setItem(LS_CD_WIDTHS, JSON.stringify(updated));
        } catch {}
        return updated;
      });
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  const openColumnMenuAt = (clientX: number, clientY: number) => {
    const menuWidth = 210;
    const menuHeight = 360;
    const x = Math.min(clientX, window.innerWidth - menuWidth - 8);
    const y = Math.min(clientY, window.innerHeight - menuHeight - 8);
    setContextMenu(null);
    setColMenuPos({ x: Math.max(8, x), y: Math.max(8, y) });
  };

  const applyRelease = useCallback(
    (rel: CdLookupRelease) => {
      setAlbumTitle(rel.title || cdDrive.label || 'Audio CD');
      setAlbumArtist(rel.artist || 'Unknown Artist');
      setYear(rel.year ? String(rel.year) : '');
      setGenre(rel.genre || '');
      if (rel.coverUrl) {
        setCoverUrl(rel.coverUrl);
        onUpdateCdCover?.(cdDrive.discId, rel.coverUrl);
      }
      setRows((prev) =>
        prev.map((row) => {
          const matched = rel.tracks.find((t) => t.trackNumber === row.trackNumber);
          if (!matched) return row;
          return {
            ...row,
            title: matched.title || row.title,
            artist: matched.artist || rel.artist || row.artist,
          };
        })
      );
    },
    [cdDrive.label]
  );

  const handleLookupMetadata = useCallback(
    async (enrichWithItunes: boolean = true) => {
      if (isLookingUp || isRipping) return;
      setIsLookingUp(true);
      setLookupError(null);
      setModalLookupStatus(null);
      setRipMessage(null);
      try {
        const releases = await lookupCdMetadata(cdDrive.discId, cdDrive.toc, enrichWithItunes);
        setLookupReleases(releases);
        if (releases.length === 0) {
          const msg = 'No matching album found in MusicBrainz for this disc. Try searching Apple iTunes or enter info manually below.';
          setLookupError(msg);
          setModalLookupStatus({ type: 'error', text: msg });
        } else {
          setSelectedReleaseIdx(0);
          const top = releases[0];
          applyRelease(top);
          setCdInfoDraft({
            albumTitle: top.title || cdDrive.label || 'Audio CD',
            albumArtist: top.artist || 'Unknown Artist',
            genre: top.genre || '',
            year: top.year ? String(top.year) : '',
            coverUrl: top.coverUrl || '',
          });
          setModalLookupStatus({
            type: 'success',
            text: enrichWithItunes
              ? `Found "${top.title}" via MusicBrainz + Apple iTunes.`
              : `Found "${top.title}" via MusicBrainz.`,
          });
        }
      } catch (e: any) {
        const msg = typeof e === 'string' ? e : e?.message || 'MusicBrainz lookup failed.';
        setLookupError(msg);
        setModalLookupStatus({ type: 'error', text: msg });
      } finally {
        setIsLookingUp(false);
      }
    },
    [applyRelease, cdDrive.discId, cdDrive.label, cdDrive.toc, isLookingUp, isRipping]
  );

  const openCdInfoModal = useCallback(() => {
    setCdInfoDraft({
      albumTitle,
      albumArtist,
      genre,
      year,
      coverUrl,
    });
    const hasCustomArtist =
      albumArtist.trim().length > 0 && albumArtist.trim().toLowerCase() !== 'unknown artist';
    const hasCustomAlbum =
      albumTitle.trim().length > 0 && !albumTitle.trim().toLowerCase().startsWith('audio cd');
    const prefill = [hasCustomArtist ? albumArtist.trim() : '', hasCustomAlbum ? albumTitle.trim() : '']
      .filter(Boolean)
      .join(' ');
    setItunesQuery(prefill);
    setItunesResults([]);
    setItunesSearchError(null);
    setModalLookupStatus(null);
    setIsCdInfoModalOpen(true);
  }, [albumArtist, albumTitle, coverUrl, genre, year]);

  // Open CD Info dialog when invoked from MenuBar or Sidebar right-click menu
  useEffect(() => {
    if (lookupTrigger > lastLookupTriggerRef.current) {
      lastLookupTriggerRef.current = lookupTrigger;
      openCdInfoModal();
    }
  }, [lookupTrigger, openCdInfoModal]);

  const handleSearchItunes = async () => {
    const q = itunesQuery.trim();
    if (!q || isSearchingItunes) return;
    setIsSearchingItunes(true);
    setItunesSearchError(null);
    try {
      const res = await searchItunesAlbums(q, rows.length);
      setItunesResults(res);
      if (res.length === 0) {
        setItunesSearchError('No matching albums found on Apple iTunes.');
      }
    } catch (e: any) {
      setItunesSearchError(typeof e === 'string' ? e : e?.message || 'iTunes search failed.');
    } finally {
      setIsSearchingItunes(false);
    }
  };

  const handleApplyItunesAlbum = async (album: ItunesAlbumResult) => {
    if (applyingItunesId !== null) return;
    setApplyingItunesId(album.collectionId);
    setItunesSearchError(null);
    try {
      const rel = await fetchItunesAlbumTracks(album.collectionId);
      applyRelease(rel);
      setCdInfoDraft({
        albumTitle: rel.title,
        albumArtist: rel.artist,
        genre: rel.genre || '',
        year: rel.year ? String(rel.year) : '',
        coverUrl: rel.coverUrl || '',
      });
      setItunesResults([]);
      setRipMessage({
        type: 'success',
        text: `Applied "${rel.title}" (${rel.tracks.length} tracks) from Apple iTunes.`,
      });
      setIsCdInfoModalOpen(false);
    } catch (e: any) {
      setItunesSearchError(typeof e === 'string' ? e : e?.message || 'Failed to fetch album tracks.');
    } finally {
      setApplyingItunesId(null);
    }
  };

  // Trigger manual CD Get Info modal when invoked from Sidebar right-click menu
  useEffect(() => {
    if (infoTrigger > lastInfoTriggerRef.current) {
      lastInfoTriggerRef.current = infoTrigger;
      openCdInfoModal();
    }
  }, [infoTrigger, openCdInfoModal]);

  // Open CD column customization menu when invoked from View -> Customize Columns
  useEffect(() => {
    if (openColumnsTrigger > lastColumnsTriggerRef.current) {
      lastColumnsTriggerRef.current = openColumnsTrigger;
      openColumnMenuAt(window.innerWidth - 230, 118);
    }
  }, [openColumnsTrigger]);

  const saveCdInfoModal = () => {
    setAlbumTitle(cdInfoDraft.albumTitle);
    setAlbumArtist(cdInfoDraft.albumArtist);
    setGenre(cdInfoDraft.genre);
    setYear(cdInfoDraft.year);
    setCoverUrl(cdInfoDraft.coverUrl);
    if (cdInfoDraft.coverUrl) {
      onUpdateCdCover?.(cdDrive.discId, cdInfoDraft.coverUrl);
    }
    setIsCdInfoModalOpen(false);
  };

  const openSongInfoModal = useCallback(
    (targetNums?: number[]) => {
      const nums =
        targetNums && targetNums.length > 0
          ? targetNums
          : selectedTrackNums.length > 0
          ? selectedTrackNums
          : rows.length > 0
          ? [rows[0].trackNumber]
          : [];
      if (nums.length === 0) return;
      const matchedRows = rows.filter((r) => nums.includes(r.trackNumber));
      if (matchedRows.length === 0) return;

      const isMulti = matchedRows.length > 1;
      const firstArtist = matchedRows[0].artist || '';
      const artistMixed = isMulti && matchedRows.some((r) => (r.artist || '') !== firstArtist);

      setSongInfoModal({
        trackNumbers: matchedRows.map((r) => r.trackNumber),
        title: isMulti ? '' : matchedRows[0].title,
        artist: artistMixed ? '' : firstArtist,
        artistTouched: !isMulti,
        artistMixed,
        albumTitle,
        albumArtist,
        genre,
        year,
        coverUrl,
      });
    },
    [albumArtist, albumTitle, coverUrl, genre, rows, selectedTrackNums, year]
  );

  const saveSongInfoModal = () => {
    if (!songInfoModal) return;
    const targetSet = new Set(songInfoModal.trackNumbers);
    const isMulti = songInfoModal.trackNumbers.length > 1;

    setRows((prev) =>
      prev.map((row) => {
        if (!targetSet.has(row.trackNumber)) return row;
        return {
          ...row,
          title: !isMulti ? songInfoModal.title : row.title,
          artist: !isMulti || songInfoModal.artistTouched ? songInfoModal.artist : row.artist,
        };
      })
    );
    setAlbumTitle(songInfoModal.albumTitle);
    setAlbumArtist(songInfoModal.albumArtist);
    setGenre(songInfoModal.genre);
    setYear(songInfoModal.year);
    if (songInfoModal.coverUrl !== coverUrl) {
      setCoverUrl(songInfoModal.coverUrl);
      if (songInfoModal.coverUrl) {
        onUpdateCdCover?.(cdDrive.discId, songInfoModal.coverUrl);
      }
    }
    setSongInfoModal(null);
  };

  const handleCoverFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      if (typeof reader.result === 'string') {
        const cachedPath = (await cacheCdCoverImage(reader.result)) || reader.result;
        if (songInfoModal) {
          setSongInfoModal((prev) => (prev ? { ...prev, coverUrl: cachedPath } : prev));
        } else if (isCdInfoModalOpen) {
          setCdInfoDraft((prev) => ({ ...prev, coverUrl: cachedPath }));
        } else {
          setCoverUrl(cachedPath);
          onUpdateCdCover?.(cdDrive.discId, cachedPath);
          setRipMessage({ type: 'info', text: 'Album cover saved.' });
        }
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handlePasteCoverFromClipboard = useCallback(async () => {
    try {
      let pastedDataUrl: string | null = null;
      if (isTauri()) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const clipData = await invoke<string | null>('read_clipboard_native');
          if (clipData) {
            const trimmed = clipData.trim();
            if (
              trimmed.startsWith('data:image/') ||
              trimmed.startsWith('http://') ||
              trimmed.startsWith('https://')
            ) {
              pastedDataUrl = trimmed;
            }
          }
        } catch {}
      }

      if (!pastedDataUrl && navigator.clipboard?.read) {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imgType = item.types.find((t) => t.startsWith('image/'));
            if (imgType) {
              const blob = await item.getType(imgType);
              pastedDataUrl = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || ''));
                reader.onerror = () => reject(new Error('Failed to read clipboard image'));
                reader.readAsDataURL(blob);
              });
              break;
            }
          }
        } catch {}
      }

      if (pastedDataUrl) {
        const cachedPath = (await cacheCdCoverImage(pastedDataUrl)) || pastedDataUrl;
        if (songInfoModal) {
          setSongInfoModal((prev) => (prev ? { ...prev, coverUrl: cachedPath } : prev));
        } else if (isCdInfoModalOpen) {
          setCdInfoDraft((prev) => ({ ...prev, coverUrl: cachedPath }));
        } else {
          setCoverUrl(cachedPath);
          onUpdateCdCover?.(cdDrive.discId, cachedPath);
          setRipMessage({ type: 'success', text: 'Album cover pasted and saved.' });
        }
      } else {
        setRipMessage({ type: 'error', text: 'No image found in clipboard.' });
      }
    } catch {
      setRipMessage({ type: 'error', text: 'Could not read image from clipboard.' });
    }
  }, [cdDrive.discId, isCdInfoModalOpen, onUpdateCdCover, songInfoModal]);

  const checkedCount = useMemo(() => rows.filter((r) => r.checked).length, [rows]);
  const allChecked = rows.length > 0 && checkedCount === rows.length;

  const toggleAllChecked = () => {
    const target = !allChecked;
    setRows((prev) => prev.map((r) => ({ ...r, checked: target })));
  };

  const toggleRowChecked = (trackNumber: number) => {
    setRows((prev) =>
      prev.map((r) => (r.trackNumber === trackNumber ? { ...r, checked: !r.checked } : r))
    );
  };

  const updateRowField = (trackNumber: number, field: 'title' | 'artist', value: string) => {
    setRows((prev) =>
      prev.map((r) => (r.trackNumber === trackNumber ? { ...r, [field]: value } : r))
    );
  };

  const ripFormat = appSettings.cdRipFormat || 'FLAC';
  const rawBitrate = Number(appSettings.cdRipBitrate || '256') || 256;
  const ripBitrate = ripFormat === 'AAC' ? Math.min(256, rawBitrate) : rawBitrate;
  const ripDestDir = (appSettings.defaultMusicPath || '').trim();

  const handleStartRip = async () => {
    if (isRipping) return;
    const selected = rows.filter((r) => r.checked);
    if (selected.length === 0) {
      setRipMessage({ type: 'error', text: 'Select at least one track to rip.' });
      return;
    }

    setLocalIsRipping(true);
    onRipSessionStart?.(cdDrive.discId, selected.map((r) => r.trackNumber));
    setRipMessage(null);

    const parsedYear = year.trim() ? parseInt(year.trim(), 10) : null;
    try {
      const result = await ripAudioCd({
        drivePath: cdDrive.drivePath,
        discId: cdDrive.discId,
        album: albumTitle.trim() || 'Audio CD',
        albumArtist: albumArtist.trim() || 'Unknown Artist',
        year: parsedYear && Number.isFinite(parsedYear) ? parsedYear : null,
        genre: genre.trim() || null,
        coverUrl: coverUrl.trim() || null,
        destDir: ripDestDir,
        format: ripFormat,
        bitrateKbps: ripBitrate,
        ejectAfter: Boolean(appSettings.cdRipEjectAfter),
        cdTotalTracks: cdDrive.tracks.length,
        tracks: selected.map((r) => ({
          trackNumber: r.trackNumber,
          startSector: r.startSector,
          endSector: r.endSector,
          title: r.title.trim() || `Track ${r.trackNumber.toString().padStart(2, '0')}`,
          artist: r.artist.trim() || albumArtist.trim() || 'Unknown Artist',
          aiffPath: r.aiffPath ?? null,
        })),
      });

      if (result.rippedFiles.length > 0) {
        onRipComplete(result.rippedFiles);
      }

      if (result.cancelled) {
        setRipMessage({
          type: 'info',
          text: `Ripping cancelled (${result.rippedFiles.length} ${result.rippedFiles.length === 1 ? 'track' : 'tracks'} saved).`,
        });
      } else if (result.errors.length > 0) {
        setRipMessage({
          type: 'error',
          text: `Ripped ${result.rippedFiles.length} tracks with ${result.errors.length} error(s): ${result.errors[0]}`,
        });
      } else {
        setRipMessage({
          type: 'success',
          text: `Ripped ${result.rippedFiles.length} ${result.rippedFiles.length === 1 ? 'track' : 'tracks'} as ${ripFormat} and added to Library.`,
        });
      }
    } catch (e: any) {
      setRipMessage({
        type: 'error',
        text: typeof e === 'string' ? e : e?.message || 'Failed to rip Audio CD.',
      });
    } finally {
      setLocalIsRipping(false);
      onRipSessionEnd?.();
    }
  };

  const handleCancelRip = async () => {
    await cancelCdRip();
  };

  const handleRowPlay = (row: EditableTrackRow) => {
    const cdTrackId = `cd-${cdDrive.discId}-${row.trackNumber}`;
    if (currentTrack?.id === cdTrackId) {
      onTogglePlayPause();
      return;
    }
    const parsedYear = year.trim() ? parseInt(year.trim(), 10) : undefined;
    onPlayCdTrack(
      cdDrive,
      row.trackNumber,
      {
        title: row.title.trim() || `Track ${row.trackNumber.toString().padStart(2, '0')}`,
        artist: row.artist.trim() || albumArtist.trim() || 'Unknown Artist',
        album: albumTitle.trim() || 'Audio CD',
        genre: genre.trim() || 'Audio CD',
        year: parsedYear && Number.isFinite(parsedYear) ? parsedYear : undefined,
        coverUrl: coverUrl.trim() || undefined,
      },
      rows.map((r) => ({
        trackNumber: r.trackNumber,
        title: r.title.trim() || `Track ${r.trackNumber.toString().padStart(2, '0')}`,
        artist: r.artist.trim() || albumArtist.trim() || 'Unknown Artist',
        startSector: r.startSector,
        endSector: r.endSector,
        durationSecs: r.durationSecs,
        aiffPath: r.aiffPath ?? null,
      }))
    );
  };

  // Start playing Track 1 when Play is clicked in the main header while viewing this Audio CD
  useEffect(() => {
    if (playFirstTrigger > lastPlayFirstTriggerRef.current) {
      lastPlayFirstTriggerRef.current = playFirstTrigger;
      if (rows.length > 0) {
        handleRowPlay(rows[0]);
      }
    }
  }, [playFirstTrigger]);

  const handleBodyContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 210;
    const menuHeight = 160;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8);
    setColMenuPos(null);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y) });
  };

  const formatSummary =
    ripFormat === 'FLAC' || ripFormat === 'WAV' ? ripFormat : `${ripFormat} ${ripBitrate}k`;

  const density = appSettings.listViewDensity || 'normal';
  const cellPy = density === 'compact' ? 'py-0.5' : density === 'cozy' ? 'py-1.5' : 'py-1';
  const inputPy = density === 'compact' ? 'py-0' : density === 'cozy' ? 'py-1' : 'py-0.5';
  const rowTextClass = density === 'compact' ? 'text-[11px] leading-tight' : 'text-xs';

  const activeInputCls = `w-full px-1.5 ${inputPy} rounded border focus:outline-none truncate ${rowTextClass} ${
    isLight
      ? 'bg-white border-blue-500 text-gray-900'
      : 'bg-[#101012] border-cyan-500 text-gray-100'
  }`;

  const flatCellCls = `w-full px-1.5 ${inputPy} truncate cursor-default ${rowTextClass} ${
    isLight ? 'text-gray-800' : 'text-gray-200'
  }`;

  const scheduleCellEdit = (
    e: React.MouseEvent,
    trackNumber: number,
    field: 'title' | 'artist' | 'albumTitle' | 'albumArtist' | 'genre' | 'year'
  ) => {
    if (isRipping || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    if (editClickTimerRef.current !== null) {
      window.clearTimeout(editClickTimerRef.current);
      editClickTimerRef.current = null;
    }
    editClickTimerRef.current = window.setTimeout(() => {
      editClickTimerRef.current = null;
      setEditingCell({ trackNumber, field });
    }, 220);
  };

  const renderEditableCell = (
    colId: 'title' | 'artist' | 'albumTitle' | 'albumArtist' | 'genre' | 'year',
    row: EditableTrackRow,
    value: string,
    placeholder: string,
    onChange: (val: string) => void,
    extraCls = ''
  ) => {
    const isEditing =
      !isRipping && editingCell?.trackNumber === row.trackNumber && editingCell?.field === colId;
    if (isEditing) {
      return (
        <td
          key={colId}
          className={`px-1 ${cellPy}`}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <input
            type="text"
            autoFocus
            value={value}
            placeholder={placeholder}
            onChange={(e) => onChange(e.target.value)}
            onBlur={() => setEditingCell(null)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === 'Escape') {
                e.preventDefault();
                setEditingCell(null);
              }
            }}
            className={`${activeInputCls} ${extraCls}`}
          />
        </td>
      );
    }
    return (
      <td
        key={colId}
        className={`px-1 ${cellPy}`}
        onClick={(e) => scheduleCellEdit(e, row.trackNumber, colId)}
      >
        <div className={`${flatCellCls} ${extraCls} ${!value ? 'opacity-45' : ''}`}>
          {value || placeholder}
        </div>
      </td>
    );
  };

  const totalTableWidth = useMemo(
    () =>
      visibleColumns.reduce(
        (sum, id) => sum + (columnWidths[id] ?? CD_COLUMN_MAP[id].defaultWidth),
        32 // column-picker button column
      ),
    [visibleColumns, columnWidths]
  );

  const renderCell = (colId: CdColumnId, row: EditableTrackRow) => {
    const cdTrackId = `cd-${cdDrive.discId}-${row.trackNumber}`;
    const isCurrent = currentTrack?.id === cdTrackId;
    const isRowLoading = loadingTrackNumber === row.trackNumber;
    const isActiveRipRow =
      isRipping && ripProgress && ripProgress.trackNumber === row.trackNumber && !ripProgress.isComplete;
    const isDone = completedTracks.has(row.trackNumber);
    const isSkippedDuringRip =
      isRipping && activeRipTrackSet.size > 0 && !activeRipTrackSet.has(row.trackNumber);
    const effectiveChecked = isSkippedDuringRip ? false : row.checked;

    switch (colId) {
      case 'check':
        return (
          <td key={colId} className={`px-1 ${cellPy} text-center`}>
            <input
              type="checkbox"
              checked={effectiveChecked}
              disabled={isRipping}
              onChange={() => toggleRowChecked(row.trackNumber)}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              className="accent-blue-600 cursor-pointer align-middle"
            />
          </td>
        );
      case 'trackNumber':
        return (
          <td key={colId} className={`px-1.5 ${cellPy} text-center font-mono ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
            {row.trackNumber}
          </td>
        );
      case 'title':
        return renderEditableCell(
          'title',
          row,
          row.title,
          `Track ${row.trackNumber.toString().padStart(2, '0')}`,
          (val) => updateRowField(row.trackNumber, 'title', val),
          'font-medium'
        );
      case 'time':
        return (
          <td key={colId} className={`px-2 ${cellPy} text-right font-mono ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>
            {formatDuration(row.durationSecs)}
          </td>
        );
      case 'artist':
        return renderEditableCell(
          'artist',
          row,
          row.artist,
          albumArtist || 'Unknown Artist',
          (val) => updateRowField(row.trackNumber, 'artist', val)
        );
      case 'albumTitle':
        return renderEditableCell(
          'albumTitle',
          row,
          albumTitle,
          'Audio CD',
          (val) => setAlbumTitle(val)
        );
      case 'albumArtist':
        return renderEditableCell(
          'albumArtist',
          row,
          albumArtist,
          'Unknown Artist',
          (val) => setAlbumArtist(val)
        );
      case 'genre':
        return renderEditableCell(
          'genre',
          row,
          genre,
          'Genre',
          (val) => setGenre(val)
        );
      case 'year':
        return renderEditableCell(
          'year',
          row,
          year,
          'YYYY',
          (val) => setYear(val.replace(/[^0-9]/g, '').slice(0, 4)),
          'font-mono'
        );
      case 'status':
        return (
          <td key={colId} className={`px-2 ${cellPy} text-right whitespace-nowrap overflow-hidden`}>
            {isDone ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-500">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Done
              </span>
            ) : isActiveRipRow ? (
              <span className={`inline-flex items-center gap-1 text-[11px] font-mono ${isLight ? 'text-blue-600' : 'text-cyan-400'}`}>
                <Loader2 className="w-3 h-3 animate-spin" />
                {ripProgress.trackPercent}%
              </span>
            ) : isRowLoading ? (
              <span className={`text-[11px] ${isLight ? 'text-blue-600' : 'text-cyan-400'}`}>
                Reading…
              </span>
            ) : isCurrent ? (
              <span className={`inline-flex items-center gap-1 text-[11px] font-medium ${isLight ? 'text-blue-600' : 'text-cyan-400'}`}>
                <Music className="w-3 h-3" />
                {isPlaying ? 'Playing' : 'Paused'}
              </span>
            ) : (
              <span className={`text-[10px] ${isLight ? 'text-gray-400' : 'text-gray-600'}`}>
                {effectiveChecked ? 'Ready' : 'Skip'}
              </span>
            )}
          </td>
        );
    }
  };

  return (
    <div
      onContextMenu={handleBodyContextMenu}
      className={`flex-1 flex flex-col min-h-0 overflow-hidden select-none relative ${
        isLight ? 'bg-white text-gray-800' : 'bg-[#121212] text-gray-200'
      }`}
    >
      <input
        ref={coverInputRef}
        type="file"
        accept="image/*"
        onChange={handleCoverFileChange}
        className="hidden"
      />

      {/* Slim iTunes-style Top Strip: Get CD Info on Left, Ripping Status in Center, Rip Settings + Rip on Right */}
      <div
        className={`px-4 py-2 border-b shrink-0 flex items-center justify-between gap-3 ${
          isLight
            ? 'bg-gradient-to-b from-[#f7f8fa] to-[#ebedf0] border-gray-300'
            : 'bg-[#1a1a1d] border-[#2a2a2e]'
        }`}
      >
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={openCdInfoModal}
            disabled={isRipping}
            className={`px-2.5 py-1 rounded-md border text-[11px] font-medium flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer disabled:opacity-40 ${
              isLight
                ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                : 'bg-[#252529] hover:bg-[#303036] border-[#3a3a40] text-gray-200'
            }`}
            title="Open CD Info to look up or edit album metadata"
          >
            <Info className="w-3.5 h-3.5" />
            <span>Get CD Info</span>
          </button>

          {lookupReleases.length > 1 && !isRipping && (
            <select
              value={selectedReleaseIdx}
              onChange={(e) => {
                const idx = Number(e.target.value);
                setSelectedReleaseIdx(idx);
                if (lookupReleases[idx]) applyRelease(lookupReleases[idx]);
              }}
              title="Multiple MusicBrainz releases matched this disc"
              className={`px-2 py-1 rounded-md border text-[11px] outline-none max-w-[180px] ${
                isLight
                  ? 'bg-white border-gray-300 text-gray-800'
                  : 'bg-[#121214] border-[#3a3a40] text-gray-200'
              }`}
            >
              {lookupReleases.map((rel, idx) => (
                <option key={rel.mbid || idx} value={idx}>
                  {rel.title} {rel.year ? `(${rel.year})` : ''}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Center: Compact Ripping State Indicator (On-going / Successful / Failed) */}
        <div className="flex-1 min-w-0 flex items-center justify-center px-2">
          {isRipping ? (
            <div
              className={`px-2.5 py-1 rounded-md border flex items-center gap-1.5 text-[11px] font-medium ${
                isLight
                  ? 'bg-blue-50/90 border-blue-200 text-blue-800'
                  : 'bg-cyan-950/35 border-cyan-900/60 text-cyan-200'
              }`}
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>Ripping on-going</span>
            </div>
          ) : ripMessage ? (
            <div
              title={ripMessage.text}
              className={`max-w-lg px-2.5 py-1 rounded-md border flex items-center gap-1.5 text-[11px] font-medium truncate ${
                ripMessage.type === 'success'
                  ? isLight
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-emerald-950/35 border-emerald-900/60 text-emerald-300'
                  : ripMessage.type === 'error'
                  ? isLight
                    ? 'bg-red-50 border-red-200 text-red-800'
                    : 'bg-red-950/35 border-red-900/60 text-red-300'
                  : isLight
                  ? 'bg-blue-50 border-blue-200 text-blue-800'
                  : 'bg-blue-950/35 border-blue-900/60 text-blue-300'
              }`}
            >
              {ripMessage.type === 'success' ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="truncate">
                {ripMessage.type === 'success'
                  ? 'Ripping successful'
                  : ripMessage.type === 'error'
                  ? 'Ripping failed'
                  : 'Ripping cancelled'}
              </span>
              <button
                type="button"
                onClick={() => setRipMessage(null)}
                className="opacity-70 hover:opacity-100 text-[10px] pl-1 shrink-0 cursor-pointer"
                title="Dismiss"
              >
                ✕
              </button>
            </div>
          ) : lookupError ? (
            <div
              className={`max-w-lg px-2.5 py-1 rounded-md border flex items-center gap-1.5 text-[11px] truncate ${
                isLight
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-amber-950/35 border-amber-900/60 text-amber-300'
              }`}
            >
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{lookupError}</span>
              <button
                type="button"
                onClick={() => setLookupError(null)}
                className="opacity-70 hover:opacity-100 text-[10px] pl-1 shrink-0 cursor-pointer"
                title="Dismiss"
              >
                ✕
              </button>
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenCdSettings}
            disabled={isRipping}
            className={`px-2.5 py-1 rounded-md border text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 ${
              isLight
                ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                : 'bg-[#252529] hover:bg-[#303036] border-[#3a3a40] text-gray-200'
            }`}
            title="Configure CD rip format, bitrate, and destination folder"
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Rip Settings</span>
          </button>

          {!isRipping ? (
            <button
              type="button"
              onClick={handleStartRip}
              disabled={checkedCount === 0}
              className={`px-3 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                isLight
                  ? 'bg-blue-600 hover:bg-blue-700 text-white'
                  : 'bg-cyan-600 hover:bg-cyan-500 text-white'
              }`}
              title={`Rip ${checkedCount} checked tracks as ${formatSummary}`}
            >
              <Download className="w-3.5 h-3.5" />
              <span>Rip ({checkedCount}) · {formatSummary}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleCancelRip}
              className="px-3 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white shadow-sm cursor-pointer"
            >
              <XCircle className="w-3.5 h-3.5" />
              <span>Cancel</span>
            </button>
          )}
        </div>
      </div>

      {/* Full-Height Customizable Track List Table */}
      <div
        ref={tableContainerRef}
        onMouseDown={handleCdTableMouseDown}
        className="flex-1 min-h-0 overflow-auto relative"
      >
        {selectionBox && typeof document !== 'undefined' && createPortal(
          <div
            className="fixed pointer-events-none z-50 border border-blue-500/80 bg-blue-500/20 dark:bg-cyan-400/20 dark:border-cyan-400/80 rounded-[2px] shadow-sm backdrop-blur-[1px]"
            style={{
              left: `${Math.min(selectionBox.startX, selectionBox.currentX)}px`,
              top: `${Math.min(selectionBox.startY, selectionBox.currentY)}px`,
              width: `${Math.abs(selectionBox.currentX - selectionBox.startX)}px`,
              height: `${Math.abs(selectionBox.currentY - selectionBox.startY)}px`,
            }}
          />,
          document.body
        )}
        <table
          className={`table-fixed text-left border-collapse ${rowTextClass}`}
          style={{ width: `max(100%, ${totalTableWidth}px)` }}
        >
          <colgroup>
            {visibleColumns.map((colId) => (
              <col
                key={colId}
                style={{ width: `${columnWidths[colId] ?? CD_COLUMN_MAP[colId].defaultWidth}px` }}
              />
            ))}
            <col />
          </colgroup>
          <thead
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openColumnMenuAt(e.clientX, e.clientY);
            }}
            className={`sticky top-0 z-10 border-b text-[11px] font-semibold ${
              isLight
                ? 'bg-[#e8ecf2] border-gray-300 text-gray-600'
                : 'bg-[#1a1a1d] border-[#2a2a2e] text-gray-400'
            }`}
          >
            <tr>
              {visibleColumns.map((colId) => {
                const col = CD_COLUMN_MAP[colId];
                const isOverBefore = dragOverCol?.id === colId && dragOverCol.side === 'before';
                const isOverAfter = dragOverCol?.id === colId && dragOverCol.side === 'after';
                const alignCls =
                  col.align === 'center'
                    ? 'text-center'
                    : col.align === 'right'
                    ? 'text-right'
                    : 'text-left';

                return (
                  <th
                    key={colId}
                    draggable={!isResizingCol}
                    onDragStart={(e) => {
                      if (isResizingColRef.current || (e.target as HTMLElement).closest('.cd-col-resizer')) {
                        e.preventDefault();
                        return;
                      }
                      setDraggingCol(colId);
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', colId);
                    }}
                    onDragOver={(e) => {
                      if (!draggingCol || draggingCol === colId) return;
                      e.preventDefault();
                      const rect = e.currentTarget.getBoundingClientRect();
                      const side = e.clientX - rect.left < rect.width / 2 ? 'before' : 'after';
                      setDragOverCol({ id: colId, side });
                    }}
                    onDragLeave={() => {
                      if (dragOverCol?.id === colId) setDragOverCol(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggingCol && draggingCol !== colId && dragOverCol) {
                        reorderColumns(draggingCol, colId, dragOverCol.side);
                      }
                      setDraggingCol(null);
                      setDragOverCol(null);
                    }}
                    onDragEnd={() => {
                      setDraggingCol(null);
                      setDragOverCol(null);
                    }}
                    className={`relative px-2 py-1.5 select-none truncate cursor-grab active:cursor-grabbing border-r ${
                      isLight ? 'border-gray-300/70' : 'border-white/[0.06]'
                    } ${alignCls} ${
                      draggingCol === colId ? 'opacity-40' : ''
                    } ${
                      isOverBefore
                        ? isLight
                          ? 'border-l-2 border-l-blue-600'
                          : 'border-l-2 border-l-cyan-400'
                        : ''
                    } ${
                      isOverAfter
                        ? isLight
                          ? 'border-r-2 border-r-blue-600'
                          : 'border-r-2 border-r-cyan-400'
                        : ''
                    }`}
                    title="Drag to reorder column · Drag right edge to resize · Right-click to show/hide columns"
                  >
                    {colId === 'check' ? (
                      <input
                        type="checkbox"
                        checked={allChecked}
                        disabled={isRipping}
                        onChange={toggleAllChecked}
                        onClick={(e) => e.stopPropagation()}
                        className="accent-blue-600 cursor-pointer align-middle"
                        title="Select / deselect all tracks"
                      />
                    ) : (
                      <span className="truncate">{col.label}</span>
                    )}

                    {/* Column Resize Handle */}
                    <div
                      onMouseDown={(e) => handleResizeStart(e, colId)}
                      onDragStart={(e) => e.preventDefault()}
                      onClick={(e) => e.stopPropagation()}
                      draggable={false}
                      className={`cd-col-resizer absolute top-0 -right-1 w-2.5 h-full z-30 cursor-col-resize transition-colors ${
                        isLight ? 'hover:bg-blue-500/60' : 'hover:bg-cyan-400/60'
                      }`}
                      title="Drag to resize column"
                    />
                  </th>
                );
              })}

              {/* Column Customizer Button */}
              <th className="min-w-[32px] px-1 py-1.5 text-right">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    openColumnMenuAt(rect.right - 210, rect.bottom + 4);
                  }}
                  title="Customize columns (show/hide, reset)"
                  className={`p-1 rounded transition-colors cursor-pointer ${
                    isLight ? 'hover:bg-black/10 text-gray-600' : 'hover:bg-white/10 text-gray-400'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const cdTrackId = `cd-${cdDrive.discId}-${row.trackNumber}`;
              const isCurrent = currentTrack?.id === cdTrackId;
              const isRowSelected = selectedTrackNums.includes(row.trackNumber);

              return (
                <tr
                  key={row.trackNumber}
                  data-cd-track={row.trackNumber}
                  onClick={(e) => handleCdRowClick(row.trackNumber, e)}
                  onContextMenu={() => {
                    if (!selectedTrackNums.includes(row.trackNumber)) {
                      setSelectedTrackNums([row.trackNumber]);
                    }
                  }}
                  onDoubleClick={() => {
                    if (editClickTimerRef.current !== null) {
                      window.clearTimeout(editClickTimerRef.current);
                      editClickTimerRef.current = null;
                    }
                    setEditingCell(null);
                    handleRowPlay(row);
                  }}
                  className={`border-b transition-colors ${
                    isRowSelected
                      ? isLight
                        ? 'bg-blue-500/20 border-blue-300/80'
                        : 'bg-cyan-500/20 border-cyan-700/50'
                      : isCurrent
                      ? isLight
                        ? 'bg-blue-100/80 border-blue-200'
                        : 'bg-cyan-950/35 border-cyan-900/40'
                      : index % 2 === 1
                      ? isLight
                        ? 'bg-[#f4f7fb] border-gray-200/70 hover:bg-blue-50/70'
                        : 'bg-white/[0.025] border-[#222226] hover:bg-white/[0.05]'
                      : isLight
                      ? 'bg-white border-gray-200/70 hover:bg-blue-50/70'
                      : 'bg-transparent border-[#222226] hover:bg-white/[0.05]'
                  }`}
                >
                  {visibleColumns.map((colId) => renderCell(colId, row))}
                  <td className="w-8" />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Column Customizer Popover (Header Right-Click or Sliders Button) */}
      {colMenuPos && (
        <div
          ref={colMenuRef}
          style={{ left: `${colMenuPos.x}px`, top: `${colMenuPos.y}px` }}
          className={`fixed z-[85] w-52 py-1.5 rounded-lg shadow-2xl border text-xs ${
            isLight
              ? 'bg-white/98 border-gray-300 text-gray-800'
              : 'bg-[#222226]/98 border-[#3a3a40] text-gray-200'
          }`}
        >
          <div
            className={`px-3 py-1 mb-1 border-b text-[10px] font-bold uppercase tracking-wider ${
              isLight ? 'border-gray-200 text-gray-500' : 'border-white/10 text-gray-400'
            }`}
          >
            Audio CD Columns
          </div>

          {CD_COLUMNS.map((col) => {
            const checked = visibleColumns.includes(col.id);
            return (
              <label
                key={col.id}
                className={`w-full px-3 py-1 flex items-center gap-2.5 cursor-pointer transition-colors ${
                  col.required ? 'opacity-60 cursor-not-allowed' : ''
                } ${
                  isLight ? 'hover:bg-blue-50' : 'hover:bg-white/5'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={col.required}
                  onChange={() => toggleColumnVisibility(col.id)}
                  className="accent-blue-600"
                />
                <span>{col.label}</span>
              </label>
            );
          })}

          <div className={`my-1 border-t ${isLight ? 'border-gray-200' : 'border-white/10'}`} />

          <button
            type="button"
            onClick={() => {
              resetColumns();
              setColMenuPos(null);
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2 text-left transition-colors ${
              isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
            }`}
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset Columns</span>
          </button>
        </div>
      )}

      {/* CD-Only Right-Click Context Menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          className={`fixed z-[80] w-52 py-1.5 rounded-lg shadow-2xl border text-xs ${
            isLight
              ? 'bg-white/98 border-gray-300 text-gray-800'
              : 'bg-[#222226]/98 border-[#3a3a40] text-gray-200'
          }`}
        >
          <div
            className={`px-3 py-1 mb-1 border-b text-[10px] font-bold uppercase tracking-wider ${
              isLight ? 'border-gray-200 text-gray-500' : 'border-white/10 text-gray-400'
            }`}
          >
            Audio CD
          </div>

          <button
            type="button"
            disabled={isRipping}
            onClick={() => {
              setContextMenu(null);
              openSongInfoModal();
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
              isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
            }`}
          >
            <Info className="w-3.5 h-3.5" />
            <span>
              {selectedTrackNums.length > 1
                ? `Get Info (${selectedTrackNums.length} Songs)`
                : 'Get Info'}
            </span>
          </button>

          <button
            type="button"
            disabled={isLookingUp || isRipping}
            onClick={() => {
              setContextMenu(null);
              void handleLookupMetadata();
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
              isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
            }`}
          >
            <Search className="w-3.5 h-3.5" />
            <span>Get CD Track Names</span>
          </button>

          <button
            type="button"
            disabled={isRipping}
            onClick={() => {
              setContextMenu(null);
              coverInputRef.current?.click();
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
              isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
            }`}
          >
            <ImageIcon className="w-3.5 h-3.5" />
            <span>Set Album Cover…</span>
          </button>

          <button
            type="button"
            disabled={isRipping}
            onClick={() => {
              setContextMenu(null);
              void handlePasteCoverFromClipboard();
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
              isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
            }`}
          >
            <ClipboardPaste className="w-3.5 h-3.5" />
            <span>Paste Album Cover</span>
          </button>

          <button
            type="button"
            disabled={isRipping}
            onClick={() => {
              setContextMenu(null);
              onOpenCdSettings();
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
              isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Rip Settings…</span>
          </button>

          {selectedTrackNums.length > 0 && (
            <>
              <div className={`my-1 border-t ${isLight ? 'border-gray-200' : 'border-white/10'}`} />
              <button
                type="button"
                disabled={isRipping}
                onClick={() => {
                  setCheckedForSelected(true);
                  setContextMenu(null);
                }}
                className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
                  isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
                }`}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Check Selected ({selectedTrackNums.length})</span>
              </button>
              <button
                type="button"
                disabled={isRipping}
                onClick={() => {
                  setCheckedForSelected(false);
                  setContextMenu(null);
                }}
                className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
                  isLight ? 'hover:bg-blue-600 hover:text-white' : 'hover:bg-cyan-600 hover:text-white'
                }`}
              >
                <XCircle className="w-3.5 h-3.5" />
                <span>Uncheck Selected ({selectedTrackNums.length})</span>
              </button>
            </>
          )}

          <div className={`my-1 border-t ${isLight ? 'border-gray-200' : 'border-white/10'}`} />

          <button
            type="button"
            disabled={isRipping}
            onClick={() => {
              setContextMenu(null);
              onEjectCd(cdDrive.drivePath);
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors disabled:opacity-40 ${
              isLight ? 'hover:bg-red-600 hover:text-white text-red-600' : 'hover:bg-red-600 hover:text-white text-red-400'
            }`}
          >
            <ArrowUpFromLine className="w-3.5 h-3.5" />
            <span>Eject Audio CD</span>
          </button>
        </div>
      )}

      {/* Song Info Modal (Single or Multi-Track Batch Edit on Audio CD) */}
      {songInfoModal && (
        <div
          className="fixed inset-0 z-[92] bg-black/65 flex items-center justify-center p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setSongInfoModal(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Get Song Info"
            className={`w-full max-w-[440px] rounded-xl shadow-2xl border overflow-hidden text-xs ${
              isLight
                ? 'bg-[#f6f6f6] border-gray-300 text-gray-800'
                : 'bg-[#1c1c1e] border-[#333] text-gray-200'
            }`}
          >
            <div
              className={`px-4 py-2.5 border-b flex items-center justify-between ${
                isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#242428] border-[#333]'
              }`}
            >
              <div className="flex items-center gap-2 font-bold text-sm">
                {isMac && (
                  <button
                    type="button"
                    onClick={() => setSongInfoModal(null)}
                    className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer mr-1 shrink-0 transition-opacity"
                    title="Close"
                  >
                    <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                  </button>
                )}
                <Music className={`w-4 h-4 ${isLight ? 'text-blue-600' : 'text-cyan-400'}`} />
                <span>
                  {songInfoModal.trackNumbers.length > 1
                    ? `Get Song Info (${songInfoModal.trackNumbers.length} Songs)`
                    : `Get Song Info — Track ${songInfoModal.trackNumbers[0]}`}
                </span>
              </div>
              {!isMac && (
                <button
                  type="button"
                  onClick={() => setSongInfoModal(null)}
                  className={`p-1 rounded transition-colors ${
                    isLight ? 'hover:bg-black/10 text-gray-500' : 'hover:bg-white/10 text-gray-400'
                  }`}
                  title="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="p-4 space-y-3">
              {songInfoModal.trackNumbers.length > 1 && (
                <div
                  className={`px-2.5 py-1.5 rounded-md border text-[11px] ${
                    isLight
                      ? 'bg-blue-50 border-blue-200 text-blue-800'
                      : 'bg-cyan-950/35 border-cyan-900/60 text-cyan-200'
                  }`}
                >
                  Editing <b>{songInfoModal.trackNumbers.length} selected tracks</b> at once. Leave Artist untouched to keep each song&apos;s existing artist.
                </div>
              )}

              <div className="flex items-start gap-4">
                <div className="flex flex-col items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => coverInputRef.current?.click()}
                    title="Click to select album artwork"
                    className={`group relative w-20 h-20 rounded-lg border overflow-hidden shrink-0 flex items-center justify-center cursor-pointer ${
                      isLight
                        ? 'bg-slate-200 border-gray-300'
                        : 'bg-[#27272c] border-[#3a3a40]'
                    }`}
                  >
                    {songInfoModal.coverUrl ? (
                      <img
                        src={resolveNativeCoverUrlSync(songInfoModal.coverUrl) || songInfoModal.coverUrl}
                        alt="Album Cover"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <Disc className={`w-9 h-9 ${isLight ? 'text-blue-500/80' : 'text-cyan-400/80'}`} />
                    )}
                    <div className="absolute inset-0 bg-black/55 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white text-[10px] font-medium">
                      Browse
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePasteCoverFromClipboard()}
                    className={`w-20 px-1.5 py-1 rounded border text-[10px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
                      isLight
                        ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                        : 'bg-[#27272c] hover:bg-[#33333a] border-[#3a3a40] text-gray-200'
                    }`}
                    title="Paste album cover from clipboard"
                  >
                    <ClipboardPaste className="w-3 h-3" />
                    <span>Paste</span>
                  </button>
                </div>

                <div className="flex-1 space-y-2">
                  {songInfoModal.trackNumbers.length === 1 && (
                    <div>
                      <label className="block font-semibold text-[11px] mb-0.5">Title</label>
                      <input
                        type="text"
                        value={songInfoModal.title}
                        onChange={(e) =>
                          setSongInfoModal((prev) => (prev ? { ...prev, title: e.target.value } : prev))
                        }
                        placeholder={`Track ${songInfoModal.trackNumbers[0]}`}
                        className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                          isLight
                            ? 'bg-white border-gray-300 focus:border-blue-500'
                            : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                        }`}
                      />
                    </div>
                  )}
                  <div>
                    <label className="block font-semibold text-[11px] mb-0.5">Artist</label>
                    <input
                      type="text"
                      value={songInfoModal.artist}
                      onChange={(e) =>
                        setSongInfoModal((prev) =>
                          prev ? { ...prev, artist: e.target.value, artistTouched: true, artistMixed: false } : prev
                        )
                      }
                      placeholder={songInfoModal.artistMixed ? 'Multiple Values (leave blank to keep)' : 'Unknown Artist'}
                      className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                        isLight
                          ? 'bg-white border-gray-300 focus:border-blue-500'
                          : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                      }`}
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-[11px] mb-0.5">Album Title</label>
                    <input
                      type="text"
                      value={songInfoModal.albumTitle}
                      onChange={(e) =>
                        setSongInfoModal((prev) => (prev ? { ...prev, albumTitle: e.target.value } : prev))
                      }
                      placeholder="Audio CD"
                      className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                        isLight
                          ? 'bg-white border-gray-300 focus:border-blue-500'
                          : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                      }`}
                    />
                  </div>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-[11px] mb-0.5">Album Artist</label>
                <input
                  type="text"
                  value={songInfoModal.albumArtist}
                  onChange={(e) =>
                    setSongInfoModal((prev) => (prev ? { ...prev, albumArtist: e.target.value } : prev))
                  }
                  placeholder="Unknown Artist"
                  className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                    isLight
                      ? 'bg-white border-gray-300 focus:border-blue-500'
                      : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                  }`}
                />
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label className="block font-semibold text-[11px] mb-0.5">Genre</label>
                  <input
                    type="text"
                    value={songInfoModal.genre}
                    onChange={(e) =>
                      setSongInfoModal((prev) => (prev ? { ...prev, genre: e.target.value } : prev))
                    }
                    placeholder="e.g. Rock, Pop, Jazz"
                    className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                      isLight
                        ? 'bg-white border-gray-300 focus:border-blue-500'
                        : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                    }`}
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[11px] mb-0.5">Year</label>
                  <input
                    type="text"
                    value={songInfoModal.year}
                    onChange={(e) =>
                      setSongInfoModal((prev) =>
                        prev ? { ...prev, year: e.target.value.replace(/[^0-9]/g, '').slice(0, 4) } : prev
                      )
                    }
                    placeholder="YYYY"
                    className={`w-full px-2.5 py-1.5 rounded-md border outline-none font-mono ${
                      isLight
                        ? 'bg-white border-gray-300 focus:border-blue-500'
                        : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                    }`}
                  />
                </div>
              </div>
            </div>

            <div
              className={`px-4 py-2.5 border-t flex items-center justify-end gap-2 ${
                isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#242428] border-[#333]'
              }`}
            >
              <button
                type="button"
                onClick={() => setSongInfoModal(null)}
                className={`px-3 py-1.5 rounded-md border text-xs font-medium cursor-pointer ${
                  isLight
                    ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                    : 'bg-[#2a2a2e] hover:bg-[#34343a] border-[#444] text-gray-200'
                }`}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveSongInfoModal}
                className={`px-4 py-1.5 rounded-md text-xs font-semibold text-white cursor-pointer ${
                  isLight ? 'bg-blue-600 hover:bg-blue-700' : 'bg-cyan-600 hover:bg-cyan-500'
                }`}
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual CD "Get Info" Dialog */}
      {isCdInfoModalOpen && (
        <div
          className="fixed inset-0 z-[90] bg-black/65 flex items-center justify-center p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setIsCdInfoModalOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="CD Info"
            className={`w-full max-w-[440px] rounded-xl shadow-2xl border overflow-hidden text-xs ${
              isLight
                ? 'bg-[#f6f6f6] border-gray-300 text-gray-800'
                : 'bg-[#1c1c1e] border-[#333] text-gray-200'
            }`}
          >
            <div
              className={`px-4 py-2.5 border-b flex items-center justify-between ${
                isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#242428] border-[#333]'
              }`}
            >
              <div className="flex items-center gap-2 font-bold text-sm">
                {isMac && (
                  <button
                    type="button"
                    onClick={() => setIsCdInfoModalOpen(false)}
                    className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer mr-1 shrink-0 transition-opacity"
                    title="Close"
                  >
                    <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                  </button>
                )}
                <Disc className={`w-4 h-4 ${isLight ? 'text-blue-600' : 'text-cyan-400'}`} />
                <span>CD Info</span>
              </div>
              {!isMac && (
                <button
                  type="button"
                  onClick={() => setIsCdInfoModalOpen(false)}
                  className={`p-1 rounded transition-colors ${
                    isLight ? 'hover:bg-black/10 text-gray-500' : 'hover:bg-white/10 text-gray-400'
                  }`}
                  title="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="p-4 space-y-3">
              {/* Automatic Online Lookup (MusicBrainz / Apple iTunes / Both) */}
              <div
                className={`p-2.5 rounded-lg border space-y-2 ${
                  isLight ? 'bg-white border-gray-300' : 'bg-[#151518] border-[#303036]'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <label className="font-semibold text-[11px] shrink-0">
                    Lookup
                  </label>
                  <select
                    value={lookupSource}
                    onChange={(e) => {
                      setLookupSource(e.target.value as 'both' | 'musicbrainz' | 'itunes');
                      setModalLookupStatus(null);
                      setItunesSearchError(null);
                    }}
                    className={`flex-1 min-w-0 px-2 py-1.5 rounded-md border outline-none text-[11px] font-medium ${
                      isLight
                        ? 'bg-gray-50 border-gray-300 focus:border-blue-500 text-gray-800'
                        : 'bg-[#101012] border-[#3a3a40] focus:border-cyan-500 text-gray-200'
                    }`}
                  >
                    <option value="both">Both (MusicBrainz + Apple iTunes)</option>
                    <option value="musicbrainz">MusicBrainz (Auto DiscID)</option>
                    <option value="itunes">Apple iTunes (Album / Artist)</option>
                  </select>
                  <button
                    type="button"
                    disabled={
                      isRipping ||
                      (lookupSource === 'itunes'
                        ? isSearchingItunes || !itunesQuery.trim()
                        : isLookingUp)
                    }
                    onClick={() => {
                      if (lookupSource === 'itunes') {
                        void handleSearchItunes();
                      } else {
                        void handleLookupMetadata(lookupSource === 'both');
                      }
                    }}
                    title={
                      lookupSource === 'itunes'
                        ? 'Search Apple iTunes'
                        : lookupSource === 'both'
                        ? 'Auto-search CD via MusicBrainz + Apple iTunes'
                        : 'Auto-search CD via MusicBrainz'
                    }
                    className={`p-1.5 rounded-md text-white flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 transition-colors ${
                      isLight ? 'bg-blue-600 hover:bg-blue-700' : 'bg-cyan-600 hover:bg-cyan-500'
                    }`}
                  >
                    {(lookupSource === 'itunes' ? isSearchingItunes : isLookingUp) ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>

                {(lookupSource === 'musicbrainz' || lookupSource === 'both') && lookupReleases.length > 1 && (
                  <select
                    value={selectedReleaseIdx}
                    onChange={(e) => {
                      const idx = Number(e.target.value);
                      setSelectedReleaseIdx(idx);
                      const rel = lookupReleases[idx];
                      if (rel) {
                        applyRelease(rel);
                        setCdInfoDraft({
                          albumTitle: rel.title || cdDrive.label || 'Audio CD',
                          albumArtist: rel.artist || 'Unknown Artist',
                          genre: rel.genre || '',
                          year: rel.year ? String(rel.year) : '',
                          coverUrl: rel.coverUrl || '',
                        });
                      }
                    }}
                    className={`w-full px-2 py-1 rounded-md border text-[11px] outline-none ${
                      isLight
                        ? 'bg-gray-50 border-gray-300 text-gray-800'
                        : 'bg-[#101012] border-[#3a3a40] text-gray-200'
                    }`}
                    title="Select matching MusicBrainz release"
                  >
                    {lookupReleases.map((rel, idx) => (
                      <option key={rel.mbid || idx} value={idx}>
                        {rel.title} {rel.year ? `(${rel.year})` : ''}
                      </option>
                    ))}
                  </select>
                )}

                {modalLookupStatus && (
                  <p
                    className={`text-[11px] ${
                      modalLookupStatus.type === 'success'
                        ? 'text-emerald-500'
                        : modalLookupStatus.type === 'error'
                        ? 'text-amber-500'
                        : isLight
                        ? 'text-blue-600'
                        : 'text-cyan-400'
                    }`}
                  >
                    {modalLookupStatus.text}
                  </p>
                )}

                {(lookupSource === 'itunes' || lookupSource === 'both') && (
                  <div className="space-y-1.5 pt-0.5">
                    {lookupSource === 'both' && (
                      <label className={`block text-[10px] font-medium ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                        Or search Apple iTunes by Album / Artist:
                      </label>
                    )}
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={itunesQuery}
                        onChange={(e) => setItunesQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleSearchItunes();
                          }
                        }}
                        className={`flex-1 min-w-0 px-2.5 py-1.5 rounded-md border outline-none text-xs ${
                          isLight
                            ? 'bg-gray-50 border-gray-300 focus:border-blue-500'
                            : 'bg-[#101012] border-[#3a3a40] focus:border-cyan-500'
                        }`}
                      />
                      <button
                        type="button"
                        disabled={isSearchingItunes || !itunesQuery.trim()}
                        onClick={() => void handleSearchItunes()}
                        className={`px-3 py-1.5 rounded-md text-[11px] font-semibold text-white flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-40 ${
                          isLight ? 'bg-blue-600 hover:bg-blue-700' : 'bg-cyan-600 hover:bg-cyan-500'
                        }`}
                      >
                        {isSearchingItunes ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                        <span>Search</span>
                      </button>
                    </div>

                    {lookupSource === 'itunes' && !itunesQuery.trim() && (
                      <p className="text-[11px] text-amber-500 flex items-center gap-1">
                        <AlertCircle className="w-3 h-3 shrink-0" />
                        <span>Enter an album or artist name first to enable Apple iTunes search.</span>
                      </p>
                    )}

                    {itunesSearchError && (
                      <p className="text-[11px] text-amber-500">{itunesSearchError}</p>
                    )}

                    {itunesResults.length > 0 && (
                      <div className="max-h-40 overflow-y-auto space-y-1 pt-1">
                        {itunesResults.map((alb) => {
                          const exactMatch = alb.trackCount === rows.length;
                          const isApplying = applyingItunesId === alb.collectionId;
                          return (
                            <button
                              key={alb.collectionId}
                              type="button"
                              disabled={applyingItunesId !== null}
                              onClick={() => void handleApplyItunesAlbum(alb)}
                              className={`w-full p-1.5 rounded-md border flex items-center gap-2.5 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                                isLight
                                  ? 'bg-gray-50 hover:bg-blue-50 border-gray-200 hover:border-blue-300'
                                  : 'bg-[#1c1c20] hover:bg-cyan-950/40 border-[#2e2e34] hover:border-cyan-700'
                              }`}
                            >
                              {alb.artworkUrl ? (
                                <img
                                  src={alb.artworkUrl}
                                  alt=""
                                  className="w-9 h-9 rounded object-cover shrink-0"
                                />
                              ) : (
                                <div className="w-9 h-9 rounded bg-black/20 flex items-center justify-center shrink-0">
                                  <Disc className="w-4 h-4 opacity-50" />
                                </div>
                              )}
                              <div className="flex-1 min-w-0">
                                <div className="font-semibold truncate text-[11px]">{alb.title}</div>
                                <div className={`text-[10px] truncate ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                                  {alb.artist} {alb.year ? `· ${alb.year}` : ''} {alb.genre ? `· ${alb.genre}` : ''}
                                </div>
                              </div>
                              <div className="shrink-0 text-right">
                                {isApplying ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-500" />
                                ) : (
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                                      exactMatch
                                        ? 'bg-emerald-500/20 text-emerald-500 font-semibold'
                                        : isLight
                                        ? 'bg-gray-200 text-gray-600'
                                        : 'bg-white/10 text-gray-400'
                                    }`}
                                  >
                                    {alb.trackCount} trk
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex items-start gap-4">
                <div className="flex flex-col items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => coverInputRef.current?.click()}
                    title="Click to select album artwork"
                    className={`group relative w-20 h-20 rounded-lg border overflow-hidden shrink-0 flex items-center justify-center cursor-pointer ${
                      isLight
                        ? 'bg-slate-200 border-gray-300'
                        : 'bg-[#27272c] border-[#3a3a40]'
                    }`}
                  >
                    {cdInfoDraft.coverUrl ? (
                      <img
                        src={resolveNativeCoverUrlSync(cdInfoDraft.coverUrl) || cdInfoDraft.coverUrl}
                        alt="Album Cover"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <Disc className={`w-9 h-9 ${isLight ? 'text-blue-500/80' : 'text-cyan-400/80'}`} />
                    )}
                    <div className="absolute inset-0 bg-black/55 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white text-[10px] font-medium">
                      Browse
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePasteCoverFromClipboard()}
                    className={`w-20 px-1.5 py-1 rounded border text-[10px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
                      isLight
                        ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                        : 'bg-[#27272c] hover:bg-[#33333a] border-[#3a3a40] text-gray-200'
                    }`}
                    title="Paste album cover from clipboard"
                  >
                    <ClipboardPaste className="w-3 h-3" />
                    <span>Paste</span>
                  </button>
                </div>

                <div className="flex-1 space-y-2">
                  <div>
                    <label className="block font-semibold text-[11px] mb-0.5">Album Title</label>
                    <input
                      type="text"
                      value={cdInfoDraft.albumTitle}
                      onChange={(e) => setCdInfoDraft((prev) => ({ ...prev, albumTitle: e.target.value }))}
                      placeholder="Audio CD"
                      className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                        isLight
                          ? 'bg-white border-gray-300 focus:border-blue-500'
                          : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                      }`}
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-[11px] mb-0.5">Album Artist</label>
                    <input
                      type="text"
                      value={cdInfoDraft.albumArtist}
                      onChange={(e) => setCdInfoDraft((prev) => ({ ...prev, albumArtist: e.target.value }))}
                      placeholder="Unknown Artist"
                      className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                        isLight
                          ? 'bg-white border-gray-300 focus:border-blue-500'
                          : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                      }`}
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label className="block font-semibold text-[11px] mb-0.5">Genre</label>
                  <input
                    type="text"
                    value={cdInfoDraft.genre}
                    onChange={(e) => setCdInfoDraft((prev) => ({ ...prev, genre: e.target.value }))}
                    placeholder="e.g. Rock, Pop, Jazz"
                    className={`w-full px-2.5 py-1.5 rounded-md border outline-none ${
                      isLight
                        ? 'bg-white border-gray-300 focus:border-blue-500'
                        : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                    }`}
                  />
                </div>
                <div>
                  <label className="block font-semibold text-[11px] mb-0.5">Year</label>
                  <input
                    type="text"
                    value={cdInfoDraft.year}
                    onChange={(e) =>
                      setCdInfoDraft((prev) => ({
                        ...prev,
                        year: e.target.value.replace(/[^0-9]/g, '').slice(0, 4),
                      }))
                    }
                    placeholder="YYYY"
                    className={`w-full px-2.5 py-1.5 rounded-md border outline-none font-mono ${
                      isLight
                        ? 'bg-white border-gray-300 focus:border-blue-500'
                        : 'bg-[#121214] border-[#3a3a40] focus:border-cyan-500'
                    }`}
                  />
                </div>
              </div>
            </div>

            <div
              className={`px-4 py-2.5 border-t flex items-center justify-end gap-2 ${
                isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#242428] border-[#333]'
              }`}
            >
              <button
                type="button"
                onClick={() => setIsCdInfoModalOpen(false)}
                className={`px-3 py-1.5 rounded-md border text-xs font-medium cursor-pointer ${
                  isLight
                    ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                    : 'bg-[#2a2a2e] hover:bg-[#34343a] border-[#444] text-gray-200'
                }`}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveCdInfoModal}
                className={`px-4 py-1.5 rounded-md text-xs font-semibold text-white cursor-pointer ${
                  isLight ? 'bg-blue-600 hover:bg-blue-700' : 'bg-cyan-600 hover:bg-cyan-500'
                }`}
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
