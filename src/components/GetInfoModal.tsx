import React, { useState, useEffect, useCallback, useRef } from 'react';
import { X, Info, Image as ImageIcon, FileText, Sparkles, RefreshCw, CheckCircle2, Music, Tag, Disc, AlertCircle, ChevronLeft, ChevronRight, ClipboardPaste, Copy, Upload, Trash2, FolderOpen } from 'lucide-react';
import { Track } from '../types';
import { extractID3TagsFromTrack, ExtractedID3Tags } from '../services/metadataParser';
import { platformInfo } from '../utils/platform';
import { isTauri, readTauriMusicMetadata, resolveNativeCoverUrlSync, dbGetTrackLyrics } from '../utils/tauriWindow';

type EditableTrack = Track & { artworkDataUrl?: string; artworkRemoved?: boolean };

export interface GetInfoModalProps {
  track?: Track | null;
  tracks?: Track[] | null;
  isOpen: boolean;
  onClose: () => void;
  onSaveTrack: (updatedTrack: EditableTrack) => void | Promise<void>;
  onSaveTracks?: (updatedTracks: EditableTrack[]) => void | Promise<void>;
  theme?: 'dark' | 'light';
  /** Ordered list of tracks for prev/next navigation (e.g. displayTracks or album tracks) */
  navigationTracks?: Track[];
}

export const GetInfoModal: React.FC<GetInfoModalProps> = ({
  track,
  tracks,
  isOpen,
  onClose,
  onSaveTrack,
  onSaveTracks,
  theme = 'dark',
  navigationTracks,
}) => {
  const isLight = theme === 'light';
  const isMac = platformInfo.isMacOS;
  const centerTitle = platformInfo.isMacOS || platformInfo.isLinux;

  // Navigation state: internalNavTrack overrides `track` prop while navigating
  const [internalNavTrack, setInternalNavTrack] = useState<Track | null>(null);
  const [navIndex, setNavIndex] = useState(-1);
  const navInitTrackIdRef = React.useRef<string | null>(null);
  // True while the modal is navigating between songs — prevents the tab from resetting
  const isNavigatingRef = React.useRef(false);

  const activeTracks = React.useMemo(() => {
    // Multi-edit mode: tracks prop contains multiple items — navigation doesn't apply.
    if (tracks && tracks.length > 1) return tracks;
    // Single-track mode: internalNavTrack overrides the original track prop when the
    // user navigates to an adjacent song via the prev/next buttons.
    const singleT = internalNavTrack || (tracks && tracks.length === 1 ? tracks[0] : null) || track;
    if (singleT) return [singleT];
    return [];
  }, [tracks, track, internalNavTrack]);

  // isMulti is based purely on the tracks prop (multi-edit mode), not navigation
  const isMulti = !!(tracks && tracks.length > 1);
  // Convenience: the single track being displayed/edited (navigation-aware)
  const singleTrack = activeTracks[0] ?? null;

  const [activeTab, setActiveTab] = useState<'info' | 'lyrics' | 'summary' | 'artwork'>('info');

  // Metadata form states
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [albumArtist, setAlbumArtist] = useState('');
  const [album, setAlbum] = useState('');
  const [composer, setComposer] = useState('');
  const [publisher, setPublisher] = useState('');
  const [lyrics, setLyrics] = useState('');
  const [genre, setGenre] = useState('');
  const [mediaKind, setMediaKind] = useState('Music');
  const [bpm, setBpm] = useState<string>('');
  const [format, setFormat] = useState('');
  const [year, setYear] = useState<string>('');
  const [trackNumber, setTrackNumber] = useState<string>('');
  const [trackTotal, setTrackTotal] = useState<string>('');
  const [discNumber, setDiscNumber] = useState<string>('');
  const [discTotal, setDiscTotal] = useState<string>('');
  const [comments, setComments] = useState('');
  const [customCoverUrl, setCustomCoverUrl] = useState<string>('');
  const [artworkChanged, setArtworkChanged] = useState(false);
  const [artworkRemoved, setArtworkRemoved] = useState(false);

  // Audio summary details
  const [bitrate, setBitrate] = useState<number | undefined>(undefined);
  const [sampleRate, setSampleRate] = useState<number | undefined>(undefined);
  const [sizeBytes, setSizeBytes] = useState<number | undefined>(undefined);
  const [duration, setDuration] = useState<number | undefined>(undefined);

  // ID3 Tag extraction state
  const [isExtractingID3, setIsExtractingID3] = useState(false);
  const [id3Status, setId3Status] = useState<'idle' | 'extracting' | 'success' | 'error'>('idle');
  const [id3TagInfo, setId3TagInfo] = useState<string>('');

  // Track fields that the user has manually typed in this modal session
  const manuallyEditedRef = React.useRef<Set<string>>(new Set());
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<'prev' | 'next' | null>(null);

  // Helper to extract common string/number across multiple tracks
  const getCommonString = useCallback((getter: (t: Track) => string | undefined): string => {
    if (activeTracks.length === 0) return '';
    const first = (getter(activeTracks[0]) || '').trim();
    const allSame = activeTracks.every(t => (getter(t) || '').trim() === first);
    return allSame ? first : '';
  }, [activeTracks]);

  const [filePathInput, setFilePathInput] = useState<string>('');

  const handleBrowseLocation = async () => {
    if (!isTauri()) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        defaultPath: filePathInput || singleTrack?.filePath || undefined,
        filters: [
          {
            name: 'Audio Files',
            extensions: ['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'wma', 'aiff', 'alac', 'mp4'],
          },
        ],
      });
      if (selected && !Array.isArray(selected)) {
        manuallyEditedRef.current.add('filePath');
        setFilePathInput(selected);
        setIsDirty(true);
        // Read real tags & album cover from the newly located file
        try {
          const meta = await readTauriMusicMetadata(selected);
          if (meta) {
            if (meta.title?.trim() && (!title.trim() || title === 'Unknown Title')) setTitle(meta.title.trim());
            if (meta.artist?.trim() && (!artist.trim() || artist === 'Unknown Artist')) setArtist(meta.artist.trim());
            if (meta.albumArtist?.trim() && !albumArtist.trim()) setAlbumArtist(meta.albumArtist.trim());
            if (meta.album?.trim() && (!album.trim() || album === 'Unknown Album')) setAlbum(meta.album.trim());
            if (meta.genre?.trim() && (!genre.trim() || genre === 'Unknown')) setGenre(meta.genre.trim());
            if (meta.year && !year) setYear(String(meta.year));
            if (meta.trackNumber && !trackNumber) setTrackNumber(String(meta.trackNumber));
            if (meta.coverUrl && !customCoverUrl) {
              const resolved = resolveNativeCoverUrlSync(meta.coverUrl) || meta.coverUrl;
              setCustomCoverUrl(resolved);
              setArtworkChanged(true);
              setArtworkRemoved(false);
            }
          }
        } catch (metaErr) {
          console.warn('Could not read metadata from located file:', metaErr);
        }
      }
    } catch (e) {
      console.error('Failed to browse for audio file:', e);
    }
  };

  const getCommonNumber = useCallback((getter: (t: Track) => number | undefined): string => {
    if (activeTracks.length === 0) return '';
    const first = getter(activeTracks[0]);
    const allSame = activeTracks.every(t => getter(t) === first);
    return allSame && first !== undefined ? String(first) : '';
  }, [activeTracks]);

  // Helper to mark a field as manually edited by user
  const handleFieldChange = (fieldName: string, setter: (val: string) => void, val: string) => {
    manuallyEditedRef.current.add(fieldName);
    setIsDirty(true);
    setter(val);
  };

  // Track ID of currently loaded track to prevent race conditions
  const currentTrackIdRef = React.useRef<string | null>(null);

  // Populate form fields instantly from the in-memory Track object (zero I/O).
  // In single track navigation, we MUST overwrite cleanly so previous song tags never bleed over.
  const seedFieldsFromTrack = useCallback((targetTrack: Track, forceOverwrite = true) => {
    if (forceOverwrite) {
      manuallyEditedRef.current.clear();
      setIsDirty(false);
    }

    const ow = forceOverwrite;
    const edited = manuallyEditedRef.current;
    if (!edited.has('title') || ow) setTitle(targetTrack.title || '');
    if (!edited.has('filePath') || ow) setFilePathInput(targetTrack.filePath || '');
    if (!edited.has('artist') || ow) setArtist(targetTrack.artist || '');
    if (!edited.has('albumArtist') || ow) setAlbumArtist(targetTrack.albumArtist || '');
    if (!edited.has('album') || ow) setAlbum(targetTrack.album || '');
    if (!edited.has('composer') || ow) setComposer(targetTrack.composer || '');
    if (!edited.has('publisher') || ow) setPublisher(targetTrack.publisher || '');
    if (!edited.has('lyrics') || ow) {
      setLyrics(targetTrack.lyrics || '');
      if (!targetTrack.lyrics && isTauri() && targetTrack.id) {
        const expectedId = targetTrack.id;
        void dbGetTrackLyrics(expectedId).then((storedLyrics) => {
          if (storedLyrics && !manuallyEditedRef.current.has('lyrics')) {
            setLyrics(prev => prev || storedLyrics);
          }
        });
      }
    }
    if (!edited.has('genre') || ow) setGenre(targetTrack.genre || '');
    if (!edited.has('mediaKind') || ow) setMediaKind(targetTrack.mediaKind || 'Music');
    if (!edited.has('bpm') || ow) setBpm(targetTrack.bpm !== undefined ? String(targetTrack.bpm) : '');
    if (!edited.has('format') || ow) setFormat(targetTrack.format || '');
    if (!edited.has('year') || ow) setYear(targetTrack.year !== undefined ? String(targetTrack.year) : '');
    if (!edited.has('trackNumber') || ow) setTrackNumber(targetTrack.trackNumber !== undefined ? String(targetTrack.trackNumber) : '');
    if (!edited.has('trackTotal') || ow) setTrackTotal(targetTrack.trackTotal !== undefined ? String(targetTrack.trackTotal) : '');
    if (!edited.has('discNumber') || ow) setDiscNumber(targetTrack.discNumber !== undefined ? String(targetTrack.discNumber) : '');
    if (!edited.has('discTotal') || ow) setDiscTotal(targetTrack.discTotal !== undefined ? String(targetTrack.discTotal) : '');
    if (!edited.has('comments') || ow) setComments(targetTrack.comments || '');
    if (!edited.has('coverUrl') || ow) {
      setCustomCoverUrl(targetTrack.coverUrl || '');
      setArtworkChanged(false);
      setArtworkRemoved(false);
    }
    setBitrate(targetTrack.bitrate);
    setSampleRate(targetTrack.sampleRate);
    setSizeBytes(targetTrack.sizeBytes);
    setDuration(targetTrack.duration);
  }, []);

  // Async phase: refine fields with ID3 data read directly from the audio file.
  // Guards against cross-track pollution by verifying track ID before applying tags.
  const refineWithID3 = useCallback(async (targetTrack: Track, forceOverwrite = false) => {
    const trackIdForThisRequest = targetTrack.id;
    setIsExtractingID3(true);
    setId3Status('extracting');
    setId3TagInfo('Verifying tags from file...');

    try {
      const extracted: ExtractedID3Tags = await extractID3TagsFromTrack(targetTrack, { fallbackToTrack: false });
      
      // If user navigated away while ID3 was extracting, DO NOT touch state!
      if (currentTrackIdRef.current !== trackIdForThisRequest) {
        return;
      }

      const ow = forceOverwrite;
      const edited = manuallyEditedRef.current;
      let filledCount = 0;

      if (extracted.title && (!edited.has('title') || ow)) { setTitle(extracted.title); filledCount++; }
      if (extracted.artist && (!edited.has('artist') || ow)) { setArtist(extracted.artist); filledCount++; }
      if (extracted.albumArtist && (!edited.has('albumArtist') || ow)) { setAlbumArtist(extracted.albumArtist); filledCount++; }
      if (extracted.album && (!edited.has('album') || ow)) { setAlbum(extracted.album); filledCount++; }
      if (extracted.composer && (!edited.has('composer') || ow)) { setComposer(extracted.composer); filledCount++; }
      if (extracted.publisher && (!edited.has('publisher') || ow)) { setPublisher(extracted.publisher); filledCount++; }
      const resolvedLyrics = extracted.lyrics || targetTrack.lyrics || '';
      if (resolvedLyrics && (!edited.has('lyrics') || ow)) { setLyrics(resolvedLyrics); filledCount++; }
      if (extracted.genre && (!edited.has('genre') || ow)) { setGenre(extracted.genre); filledCount++; }
      if (extracted.year !== undefined && (!edited.has('year') || ow)) { setYear(String(extracted.year)); filledCount++; }
      if (extracted.trackNumber !== undefined && (!edited.has('trackNumber') || ow)) { setTrackNumber(String(extracted.trackNumber)); filledCount++; }
      if (extracted.trackTotal !== undefined && (!edited.has('trackTotal') || ow)) { setTrackTotal(String(extracted.trackTotal)); filledCount++; }
      if (extracted.discNumber !== undefined && (!edited.has('discNumber') || ow)) { setDiscNumber(String(extracted.discNumber)); filledCount++; }
      if (extracted.discTotal !== undefined && (!edited.has('discTotal') || ow)) { setDiscTotal(String(extracted.discTotal)); filledCount++; }
      if (extracted.bpm !== undefined && (!edited.has('bpm') || ow)) { setBpm(String(extracted.bpm)); filledCount++; }
      if (extracted.mediaKind && (!edited.has('mediaKind') || ow)) setMediaKind(extracted.mediaKind);
      if (extracted.format && (!edited.has('format') || ow)) setFormat(extracted.format);
      if (extracted.comments && (!edited.has('comments') || ow)) { setComments(extracted.comments); filledCount++; }
      if (!edited.has('coverUrl') || ow) {
        setCustomCoverUrl(extracted.coverUrl || '');
        setArtworkChanged(false);
        setArtworkRemoved(false);
        if (extracted.coverUrl) filledCount++;
      }
      if (extracted.bitrate) setBitrate(extracted.bitrate);
      if (extracted.sampleRate) setSampleRate(extracted.sampleRate);
      if (extracted.sizeBytes) setSizeBytes(extracted.sizeBytes);
      if (extracted.duration) setDuration(extracted.duration);

      setId3Status('success');
      setId3TagInfo(`ID3 tags verified (${filledCount} tags)`);
    } catch (err) {
      if (currentTrackIdRef.current === trackIdForThisRequest) {
        console.warn('ID3 tag extraction error in GetInfoModal:', err);
        setId3Status('error');
        setId3TagInfo('Could not read ID3 tags from file');
      }
    } finally {
      if (currentTrackIdRef.current === trackIdForThisRequest) {
        setIsExtractingID3(false);
      }
    }
  }, []);

  useEffect(() => {
    if (isOpen && activeTracks.length > 0) {
      const activeId = activeTracks[0]?.id || null;
      const isDifferentTrack = activeId !== currentTrackIdRef.current;
      currentTrackIdRef.current = activeId;

      if (!isNavigatingRef.current) {
        setActiveTab('info');
      }
      isNavigatingRef.current = false;

      if (isMulti) {
        manuallyEditedRef.current.clear();
        setIsDirty(false);
        setTitle(getCommonString(t => t.title));
        setArtist(getCommonString(t => t.artist));
        setAlbumArtist(getCommonString(t => t.albumArtist));
        setAlbum(getCommonString(t => t.album));
        setComposer(getCommonString(t => t.composer));
        setPublisher(getCommonString(t => t.publisher));
        setLyrics('');
        setGenre(getCommonString(t => t.genre));
        setMediaKind(getCommonString(t => t.mediaKind) || 'Music');
        setBpm(getCommonNumber(t => t.bpm));
        setFormat(getCommonString(t => t.format));
        setYear(getCommonNumber(t => t.year));
        setTrackNumber(getCommonNumber(t => t.trackNumber));
        setTrackTotal(getCommonNumber(t => t.trackTotal));
        setDiscNumber(getCommonNumber(t => t.discNumber));
        setDiscTotal(getCommonNumber(t => t.discTotal));
        setComments(getCommonString(t => t.comments));
        setCustomCoverUrl(getCommonString(t => t.coverUrl));
        setArtworkChanged(false);
        setArtworkRemoved(false);
        setId3Status('idle');
        setId3TagInfo('');
      } else {
        // If loading a new track, ALWAYS force overwrite all form state cleanly
        seedFieldsFromTrack(activeTracks[0], true);
        setId3Status('extracting');
        setId3TagInfo('Verifying tags from file...');
        refineWithID3(activeTracks[0], false);
      }
    } else {
      currentTrackIdRef.current = null;
      setId3Status('idle');
      setId3TagInfo('');
      manuallyEditedRef.current.clear();
      setIsDirty(false);
    }
  }, [isOpen, activeTracks, isMulti, getCommonString, getCommonNumber, seedFieldsFromTrack, refineWithID3]);

  // Navigation initialization: runs when modal opens, the SOURCE track (prop) changes,
  // or navigationTracks changes (e.g. async library restore completing in production).
  useEffect(() => {
    if (!isOpen) {
      setNavIndex(-1);
      setInternalNavTrack(null);
      navInitTrackIdRef.current = null;
      isNavigatingRef.current = false;
      return;
    }
    const trackId = track?.id ?? null;
    const isNewSourceTrack = trackId !== navInitTrackIdRef.current;

    // Only reset the internal nav override when the SOURCE track itself changes.
    // This prevents flickering when the user navigates via prev/next (which updates
    // navIndex + internalNavTrack but keeps the original `track` prop the same).
    if (isNewSourceTrack) {
      navInitTrackIdRef.current = trackId;
      setInternalNavTrack(null);
    }

    // Always recalculate navIndex — even if the source track hasn't changed —
    // because navigationTracks may be populated asynchronously (e.g. IndexedDB
    // restore completing after the modal is already open in production builds).
    if (track && navigationTracks && navigationTracks.length > 1 && !isMulti) {
      const idx = navigationTracks.findIndex(t => t.id === track.id);
      setNavIndex(idx >= 0 ? idx : -1);
    } else {
      setNavIndex(-1);
    }
  }, [isOpen, track, navigationTracks, isMulti]);

  if (!isOpen || activeTracks.length === 0) return null;


  // Shared save logic — does NOT close the modal (used by OK button and nav)
  const performSave = async (): Promise<void> => {
    if (isMulti) {
      const hasTitle = manuallyEditedRef.current.has('title');
      const hasArtist = manuallyEditedRef.current.has('artist');
      const hasAlbumArtist = manuallyEditedRef.current.has('albumArtist');
      const hasAlbum = manuallyEditedRef.current.has('album');
      const hasComposer = manuallyEditedRef.current.has('composer');
      const hasPublisher = manuallyEditedRef.current.has('publisher');
      const hasGenre = manuallyEditedRef.current.has('genre');
      const hasYear = manuallyEditedRef.current.has('year');
      const hasBpm = manuallyEditedRef.current.has('bpm');
      const hasDiscNumber = manuallyEditedRef.current.has('discNumber');
      const hasDiscTotal = manuallyEditedRef.current.has('discTotal');
      const hasTrackTotal = manuallyEditedRef.current.has('trackTotal');
      const hasTrackNumber = manuallyEditedRef.current.has('trackNumber');
      const hasComments = manuallyEditedRef.current.has('comments');
      const hasMediaKind = manuallyEditedRef.current.has('mediaKind');

      const updatedBatch: EditableTrack[] = activeTracks.map(t => ({
        ...t,
        title: hasTitle ? title.trim() : t.title,
        artist: hasArtist ? artist.trim() : t.artist,
        albumArtist: hasAlbumArtist ? albumArtist.trim() : t.albumArtist,
        album: hasAlbum ? album.trim() : t.album,
        composer: hasComposer ? composer.trim() : t.composer,
        publisher: hasPublisher ? publisher.trim() : t.publisher,
        genre: hasGenre ? genre.trim() : t.genre,
        year: hasYear ? (year ? parseInt(year, 10) : undefined) : t.year,
        bpm: hasBpm ? (bpm ? parseInt(bpm, 10) : undefined) : t.bpm,
        discNumber: hasDiscNumber ? (discNumber ? parseInt(discNumber, 10) : undefined) : t.discNumber,
        discTotal: hasDiscTotal ? (discTotal ? parseInt(discTotal, 10) : undefined) : t.discTotal,
        trackTotal: hasTrackTotal ? (trackTotal ? parseInt(trackTotal, 10) : undefined) : t.trackTotal,
        trackNumber: hasTrackNumber ? (trackNumber ? parseInt(trackNumber, 10) : undefined) : t.trackNumber,
        comments: hasComments ? comments.trim() : t.comments,
        mediaKind: hasMediaKind ? (mediaKind || 'Music') : t.mediaKind,
        ...(artworkChanged ? {
          coverUrl: artworkRemoved ? undefined : (customCoverUrl || undefined),
          artworkDataUrl: artworkRemoved ? '' : (customCoverUrl || undefined),
          artworkRemoved: artworkRemoved,
        } : {}),
      }));

      if (onSaveTracks) {
        await onSaveTracks(updatedBatch);
      } else {
        for (const item of updatedBatch) {
          await onSaveTrack(item);
        }
      }
    } else if (singleTrack) {
      const nextFilePath = filePathInput.trim() || singleTrack.filePath;
      let nextAudioUrl = singleTrack.audioUrl;
      if (nextFilePath && nextFilePath !== singleTrack.filePath && isTauri()) {
        try {
          const { convertFileSrc } = await import('@tauri-apps/api/core');
          nextAudioUrl = convertFileSrc(nextFilePath);
        } catch {}
      }
      await onSaveTrack({
        ...singleTrack,
        filePath: nextFilePath,
        audioUrl: nextAudioUrl,
        title: title.trim(),
        artist: artist.trim(),
        albumArtist: albumArtist.trim(),
        album: album.trim(),
        composer: composer.trim(),
        publisher: publisher.trim(),
        lyrics: lyrics,
        genre: genre.trim(),
        mediaKind: mediaKind || 'Music',
        bpm: bpm ? parseInt(bpm, 10) : undefined,
        format: format.trim(),
        year: year ? parseInt(year, 10) : undefined,
        trackNumber: trackNumber ? parseInt(trackNumber, 10) : undefined,
        trackTotal: trackTotal ? parseInt(trackTotal, 10) : undefined,
        discNumber: discNumber ? parseInt(discNumber, 10) : undefined,
        discTotal: discTotal ? parseInt(discTotal, 10) : undefined,
        comments: comments.trim(),
        coverUrl: artworkRemoved ? undefined : (customCoverUrl || undefined),
        artworkDataUrl: artworkChanged ? (artworkRemoved ? '' : customCoverUrl) : undefined,
        artworkRemoved: artworkChanged && artworkRemoved,
        bitrate: bitrate || singleTrack.bitrate,
        sampleRate: sampleRate || singleTrack.sampleRate,
        sizeBytes: sizeBytes || singleTrack.sizeBytes,
        duration: duration || singleTrack.duration,
      });
    }
  };

  // Apply: save current edits, reset dirty state, and keep modal open
  const handleApply = async () => {
    setIsSaving(true);
    try {
      await performSave();
      setIsDirty(false);
      manuallyEditedRef.current.clear();
      setArtworkChanged(false);
    } catch (err) {
      console.error('GetInfoModal apply error:', err);
    } finally {
      setIsSaving(false);
    }
  };

  // OK: save changes (if dirty) and close modal
  const handleSave = async () => {
    setIsSaving(true);
    try {
      if (isDirty) {
        await performSave();
      }
      onClose();
    } catch (err) {
      console.error('GetInfoModal save error:', err);
    } finally {
      setIsSaving(false);
    }
  };

  // Cancel: close modal without saving
  const handleCancel = () => {
    onClose();
  };

  // Navigate directly to direction ('prev' | 'next') without saving
  const navigateTo = (direction: 'prev' | 'next') => {
    if (!navigationTracks || navIndex < 0) return;
    const newIdx = direction === 'prev' ? navIndex - 1 : navIndex + 1;
    if (newIdx < 0 || newIdx >= navigationTracks.length) return;

    isNavigatingRef.current = true;
    setNavIndex(newIdx);
    setInternalNavTrack(navigationTracks[newIdx]);
    setPendingNavigation(null);
  };

  // Navigation button click: if dirty, prompt first; otherwise navigate immediately
  const handleNavigate = (direction: 'prev' | 'next') => {
    if (!navigationTracks || navIndex < 0) return;
    const newIdx = direction === 'prev' ? navIndex - 1 : navIndex + 1;
    if (newIdx < 0 || newIdx >= navigationTracks.length) return;

    if (isDirty) {
      setPendingNavigation(direction);
    } else {
      navigateTo(direction);
    }
  };

  // User confirmed "Apply & Continue" from prompt
  const handlePromptApplyAndNavigate = async () => {
    if (!pendingNavigation) return;
    setIsSaving(true);
    try {
      await performSave();
      setIsDirty(false);
      manuallyEditedRef.current.clear();
      setArtworkChanged(false);
      navigateTo(pendingNavigation);
    } catch (err) {
      console.error('GetInfoModal error applying before navigate:', err);
    } finally {
      setIsSaving(false);
    }
  };

  // User chose "Don't Save" from prompt
  const handlePromptDiscardAndNavigate = () => {
    if (!pendingNavigation) return;
    navigateTo(pendingNavigation);
  };

  // User cancelled navigation prompt
  const handlePromptCancel = () => {
    setPendingNavigation(null);
  };

  const applyArtworkBlob = useCallback(async (blobOrFile: Blob | File) => {
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error || new Error('Could not read artwork'));
        reader.readAsDataURL(blobOrFile);
      });
      setCustomCoverUrl(dataUrl);
      setArtworkChanged(true);
      setArtworkRemoved(false);
      setIsDirty(true);
    } catch (error) {
      console.error('Could not process artwork:', error);
      window.alert('Could not read the image.');
    }
  }, []);

  const applyArtworkUrlOrText = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (trimmed.startsWith('data:image/')) {
      setCustomCoverUrl(trimmed);
      setArtworkChanged(true);
      setArtworkRemoved(false);
      setIsDirty(true);
      return;
    }
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      try {
        const res = await fetch(trimmed);
        if (res.ok) {
          const blob = await res.blob();
          if (blob.type.startsWith('image/')) {
            await applyArtworkBlob(blob);
            return;
          }
        }
      } catch (err) {
        console.warn('Failed to fetch remote image URL for artwork:', err);
      }
      setCustomCoverUrl(trimmed);
      setArtworkChanged(true);
      setArtworkRemoved(false);
      setIsDirty(true);
    }
  }, [applyArtworkBlob]);

  const handleArtworkUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      await applyArtworkBlob(file);
    } finally {
      e.target.value = '';
    }
  };

  const handlePasteEvent = useCallback(async (e: ClipboardEvent | React.ClipboardEvent) => {
    if (activeTab !== 'artwork') return;

    // If an input, textarea, or contenteditable is currently focused, allow normal text paste
    const activeEl = document.activeElement;
    if (
      activeEl &&
      (activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.getAttribute('contenteditable') === 'true')
    ) {
      return;
    }

    const items = e.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            await applyArtworkBlob(file);
            return;
          }
        }
      }
    }

    const text = e.clipboardData?.getData('text/plain');
    if (text) {
      const trimmed = text.trim();
      if (
        trimmed.startsWith('data:image/') ||
        trimmed.startsWith('http://') ||
        trimmed.startsWith('https://')
      ) {
        e.preventDefault();
        await applyArtworkUrlOrText(trimmed);
      }
    }
  }, [activeTab, applyArtworkBlob, applyArtworkUrlOrText]);

  const handlePasteFromClipboardButton = useCallback(async () => {
    try {
      // 1. In Tauri desktop mode, read via native OS clipboard command.
      // This completely bypasses the browser/WebView2 clipboard permission prompt dialog
      // ("Allow ClassiTunes to see text and images copied to the clipboard?")
      // making paste completely seamless and transparent to the user.
      if (isTauri()) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const clipData = await invoke<string | null>('read_clipboard_native');
          if (clipData) {
            const trimmed = clipData.trim();
            if (trimmed.startsWith('data:image/')) {
              setCustomCoverUrl(trimmed);
              setArtworkChanged(true);
              setArtworkRemoved(false);
              setIsDirty(true);
              return;
            }
            if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
              await applyArtworkUrlOrText(trimmed);
              return;
            }
          }
        } catch (nativeErr) {
          console.warn('Native clipboard read error:', nativeErr);
        }

        // In desktop mode, do NOT fall back to navigator.clipboard.read() or readText()
        // because calling those triggers the browser/WebView2 permission popup dialog.
        window.alert(
          `No image found in clipboard. Copy an image, image file, or image URL and press ${
            isMac ? '⌘V' : 'Ctrl+V'
          } to paste.`
        );
        return;
      }

      // Non-Tauri (web browser dev) fallback only
      if (navigator.clipboard?.read) {
        try {
          const clipboardItems = await navigator.clipboard.read();
          for (const item of clipboardItems) {
            const imageType = item.types.find((t) => t.startsWith('image/'));
            if (imageType) {
              const blob = await item.getType(imageType);
              await applyArtworkBlob(blob);
              return;
            }
          }
        } catch {
          // Fallback to text reading if permission or format requires it
        }
      }

      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          const trimmed = text.trim();
          if (
            trimmed.startsWith('data:image/') ||
            trimmed.startsWith('http://') ||
            trimmed.startsWith('https://')
          ) {
            await applyArtworkUrlOrText(trimmed);
            return;
          }
        }
      }

      window.alert(
        `No image found in clipboard. Copy an image or image URL and press ${
          isMac ? '⌘V' : 'Ctrl+V'
        } to paste.`
      );
    } catch (err) {
      console.warn('Clipboard read error:', err);
      window.alert(
        `Could not access clipboard. Please press ${
          isMac ? '⌘V' : 'Ctrl+V'
        } directly on the window to paste.`
      );
    }
  }, [isMac, applyArtworkBlob, applyArtworkUrlOrText]);

  const [isDraggingArtwork, setIsDraggingArtwork] = useState(false);

  const handleArtworkDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDraggingArtwork) setIsDraggingArtwork(true);
  };

  const handleArtworkDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingArtwork(false);
  };

  const handleArtworkDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingArtwork(false);

    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      for (let i = 0; i < files.length; i++) {
        if (files[i].type.startsWith('image/')) {
          await applyArtworkBlob(files[i]);
          return;
        }
      }
    }

    const text = e.dataTransfer.getData('text/plain');
    if (text) {
      const trimmed = text.trim();
      if (
        trimmed.startsWith('data:image/') ||
        trimmed.startsWith('http://') ||
        trimmed.startsWith('https://')
      ) {
        await applyArtworkUrlOrText(trimmed);
      }
    }
  };

  // Artwork context menu & clipboard states
  const [artworkContextMenu, setArtworkContextMenu] = useState<{ x: number; y: number } | null>(null);
  const artworkMenuRef = useRef<HTMLDivElement>(null);
  const artworkFileInputRef = useRef<HTMLInputElement>(null);

  const handleCopyArtwork = useCallback(async () => {
    if (!customCoverUrl) return;
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = customCoverUrl;
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Failed to load image for clipboard copy'));
      });

      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not get 2D canvas context');
      ctx.drawImage(img, 0, 0);

      canvas.toBlob(async (blob) => {
        if (blob && navigator.clipboard?.write) {
          try {
            await navigator.clipboard.write([
              new ClipboardItem({ 'image/png': blob })
            ]);
          } catch (clipErr) {
            console.warn('Clipboard write error:', clipErr);
          }
        }
      }, 'image/png');
    } catch (err) {
      console.warn('Failed to copy artwork to clipboard:', err);
    }
  }, [customCoverUrl]);

  // Window-level paste & copy listeners when Artwork tab is active
  useEffect(() => {
    if (!isOpen || activeTab !== 'artwork') return;

    const onWindowPaste = (e: ClipboardEvent) => {
      handlePasteEvent(e);
    };

    const onWindowCopy = (e: ClipboardEvent) => {
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.getAttribute('contenteditable') === 'true')
      ) {
        return;
      }
      if (customCoverUrl) {
        e.preventDefault();
        handleCopyArtwork();
      }
    };

    window.addEventListener('paste', onWindowPaste);
    window.addEventListener('copy', onWindowCopy);
    return () => {
      window.removeEventListener('paste', onWindowPaste);
      window.removeEventListener('copy', onWindowCopy);
    };
  }, [isOpen, activeTab, handlePasteEvent, handleCopyArtwork, customCoverUrl]);

  // Dismiss context menu on click outside or Escape
  useEffect(() => {
    if (!artworkContextMenu) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (artworkMenuRef.current && !artworkMenuRef.current.contains(e.target as Node)) {
        setArtworkContextMenu(null);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setArtworkContextMenu(null);
      }
    };

    window.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [artworkContextMenu]);

  useEffect(() => {
    if (!isOpen || activeTab !== 'artwork') {
      setArtworkContextMenu(null);
    }
  }, [isOpen, activeTab]);

  const handleArtworkContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setArtworkContextMenu({ x: e.clientX, y: e.clientY });
  };

  const getArtworkMenuPosition = () => {
    if (!artworkContextMenu) return { left: 0, top: 0 };
    const menuWidth = 210;
    const menuHeight = 220;
    let left = artworkContextMenu.x;
    let top = artworkContextMenu.y;
    if (left + menuWidth > window.innerWidth - 10) {
      left = window.innerWidth - menuWidth - 10;
    }
    if (top + menuHeight > window.innerHeight - 10) {
      top = window.innerHeight - menuHeight - 10;
    }
    return { left: Math.max(10, left), top: Math.max(10, top) };
  };

  const handleReExtractArtwork = async () => {
    if (!singleTrack) return;
    setIsExtractingID3(true);
    try {
      const tags = await extractID3TagsFromTrack(singleTrack, { fallbackToTrack: false });
      setCustomCoverUrl(tags.coverUrl || '');
      setArtworkChanged(false);
      setArtworkRemoved(false);
      setIsDirty(true);
    } catch (e) {
      console.warn('Failed to extract artwork:', e);
    } finally {
      setIsExtractingID3(false);
    }
  };


  const formatFileSize = (bytes?: number) => {
    if (!bytes) return 'Unknown size';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatDuration = (seconds?: number) => {
    if (!seconds) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 animate-in fade-in duration-150 select-none text-xs">
      {/* Modal Window Container */}
      <div
        className={`w-full max-w-xl max-h-[90vh] rounded-xl shadow-2xl border overflow-hidden flex flex-col transition-colors ${
          isLight
            ? 'bg-[#f6f6f6] border-gray-300 text-gray-800 shadow-[0_20px_50px_rgba(0,0,0,0.25)]'
            : 'bg-[#1c1c1c] border-[#333] text-gray-200 shadow-[0_20px_60px_rgba(0,0,0,0.7)]'
        }`}
      >
        {/* Header Bar */}
        <div
          className={`px-4 py-2.5 border-b ${centerTitle ? 'grid grid-cols-[1fr_auto_1fr]' : 'flex justify-between'} items-center transition-colors ${
            isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#242424] border-[#333]'
          }`}
        >
          {centerTitle && (
            <div className="flex items-center justify-start">
              {isMac && (
                <button
                  type="button"
                  onClick={onClose}
                  className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer shrink-0 transition-opacity"
                  title="Close"
                >
                  <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
                </button>
              )}
            </div>
          )}
          <div className={`flex items-center gap-2 min-w-0 ${centerTitle ? 'justify-center' : ''}`}>
            <Tag className="w-4 h-4 text-indigo-500 shrink-0" />
            <span
              className={`text-xs font-bold font-sans truncate max-w-[320px] ${
                isLight ? 'text-gray-900' : 'text-gray-100'
              }`}
            >
              {isMulti
                ? album
                  ? `Album: ${album} (${activeTracks.length} items)`
                  : `Multiple Item Information (${activeTracks.length} items)`
                : `${title || activeTracks[0]?.title} — Get Info`}
            </span>
          </div>

          {/* Window Close Button */}
          <div className="flex items-center justify-end gap-2 shrink-0">
            {!isMac && (
              <button
                onClick={onClose}
                className={`p-1 rounded transition-colors ${
                  isLight ? 'text-gray-500 hover:text-gray-900 hover:bg-gray-200' : 'text-gray-400 hover:text-white hover:bg-[#333]'
                }`}
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Tab Switcher */}
        <div
          className={`flex items-center justify-center gap-1.5 px-4 py-2 border-b transition-colors ${
            isLight ? 'bg-[#f0f0f0] border-gray-300' : 'bg-[#181818] border-[#2b2b2b]'
          }`}
        >
          <button
            onClick={() => setActiveTab('info')}
            className={`px-4 py-1 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-all ${
              activeTab === 'info'
                ? isLight
                  ? 'bg-white text-indigo-700 border border-gray-300 shadow-sm font-bold'
                  : 'bg-[#2a2a2a] text-white border border-[#444] shadow-sm font-bold'
                : isLight
                ? 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/60'
                : 'text-gray-400 hover:text-gray-200 hover:bg-[#222]'
            }`}
          >
            <Info className="w-3.5 h-3.5 text-indigo-500" />
            <span>Info</span>
          </button>

          {!isMulti && (
            <button
              onClick={() => setActiveTab('lyrics')}
              className={`px-4 py-1 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-all ${
                activeTab === 'lyrics'
                  ? isLight
                    ? 'bg-white text-indigo-700 border border-gray-300 shadow-sm font-bold'
                    : 'bg-[#2a2a2a] text-white border border-[#444] shadow-sm font-bold'
                  : isLight
                  ? 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/60'
                  : 'text-gray-400 hover:text-gray-200 hover:bg-[#222]'
              }`}
            >
              <Music className="w-3.5 h-3.5 text-indigo-500" />
              <span>Lyrics</span>
            </button>
          )}

          {!isMulti && (
            <button
              onClick={() => setActiveTab('summary')}
              className={`px-4 py-1 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-all ${
                activeTab === 'summary'
                  ? isLight
                    ? 'bg-white text-indigo-700 border border-gray-300 shadow-sm font-bold'
                    : 'bg-[#2a2a2a] text-white border border-[#444] shadow-sm font-bold'
                  : isLight
                  ? 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/60'
                  : 'text-gray-400 hover:text-gray-200 hover:bg-[#222]'
              }`}
            >
              <FileText className="w-3.5 h-3.5 text-indigo-500" />
              <span>Summary</span>
            </button>
          )}

          <button
            onClick={() => setActiveTab('artwork')}
            className={`px-4 py-1 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-all ${
              activeTab === 'artwork'
                ? isLight
                  ? 'bg-white text-indigo-700 border border-gray-300 shadow-sm font-bold'
                  : 'bg-[#2a2a2a] text-white border border-[#444] shadow-sm font-bold'
                : isLight
                ? 'text-gray-600 hover:text-gray-900 hover:bg-gray-200/60'
                : 'text-gray-400 hover:text-gray-200 hover:bg-[#222]'
            }`}
          >
            <ImageIcon className="w-3.5 h-3.5 text-indigo-500" />
            <span>Artwork</span>
          </button>
        </div>

        {/* Tab Contents Area */}
        <div
          className={`p-5 min-h-[340px] max-h-[58vh] overflow-y-auto custom-scrollbar flex-1 transition-colors ${
            isLight ? 'bg-[#ffffff] text-gray-800' : 'bg-[#121212] text-gray-200'
          }`}
        >
          {/* TAB 1: INFO (METADATA EDITOR) */}
          {activeTab === 'info' && (
            <div className="space-y-3 max-w-lg mx-auto">
              {/* Song Name / Title */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Name:</label>
                <input
                  type="text"
                  value={title}
                  placeholder={isMulti ? (title ? "Song Title" : "(Mixed)") : "Song Title"}
                  onChange={(e) => handleFieldChange('title', setTitle, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isLight
                      ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                      : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>

              {/* Artist */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Artist:</label>
                <input
                  type="text"
                  value={artist}
                  placeholder={isMulti ? (artist ? "Artist / Performer" : "(Mixed)") : "Artist / Performer"}
                  onChange={(e) => handleFieldChange('artist', setArtist, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isLight
                      ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                      : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>

              {/* Album Artist */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Album Artist:</label>
                <input
                  type="text"
                  value={albumArtist}
                  placeholder={isMulti ? (albumArtist ? "Album Artist" : "(Mixed)") : "Album Artist (Optional)"}
                  onChange={(e) => handleFieldChange('albumArtist', setAlbumArtist, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isLight
                      ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                      : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>

              {/* Album */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Album:</label>
                <input
                  type="text"
                  value={album}
                  placeholder={isMulti ? (album ? "Album Name" : "(Mixed)") : "Album Name"}
                  onChange={(e) => handleFieldChange('album', setAlbum, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isLight
                      ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                      : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>

              {/* Composer */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Composer:</label>
                <input
                  type="text"
                  value={composer}
                  placeholder="Composer (Optional)"
                  onChange={(e) => handleFieldChange('composer', setComposer, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isLight
                      ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                      : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>

              {/* Publisher */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Publisher:</label>
                <input
                  type="text"
                  value={publisher}
                  placeholder="Publisher (Optional)"
                  onChange={(e) => handleFieldChange('publisher', setPublisher, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isLight ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500' : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>

              {/* Genre */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Genre:</label>
                <input
                  type="text"
                  value={genre}
                  placeholder="e.g. Rock, Pop, Classical, Soundtrack"
                  onChange={(e) => handleFieldChange('genre', setGenre, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isLight
                      ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                      : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>

              {/* Media Kind & Format */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Media Kind:</label>
                <div className="col-span-3 grid grid-cols-2 gap-2 items-center">
                  <select
                    value={mediaKind}
                    onChange={(e) => handleFieldChange('mediaKind', setMediaKind, e.target.value)}
                    className={`px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                      isLight
                        ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                        : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                    }`}
                  >
                    <option value="Music">Music</option>
                    <option value="Podcast">Podcast</option>
                    <option value="Audiobook">Audiobook</option>
                    <option value="Voice Memo">Voice Memo</option>
                  </select>

                  <div
                    title="Audio format is determined by the song's file type and cannot be manually edited."
                    className={`px-3 py-1.5 rounded-md border text-xs flex items-center justify-between cursor-default transition-all ${
                      isLight
                        ? 'bg-gray-100 border-gray-200 text-gray-700'
                        : 'bg-[#181818] border-[#2c2c2c] text-gray-300'
                    }`}
                  >
                    <span className="truncate font-medium">{format || singleTrack?.format || 'MPEG audio'}</span>
                    <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded uppercase tracking-wider ${
                      isLight ? 'bg-gray-200/80 text-gray-600' : 'bg-[#262626] text-gray-400'
                    }`}>
                      File Type
                    </span>
                  </div>
                </div>
              </div>

              {/* Year & BPM */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Year & BPM:</label>
                <div className="col-span-3 grid grid-cols-2 gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] opacity-70 w-9">Year:</span>
                    <input
                      type="number"
                      placeholder="e.g. 2024"
                      value={year}
                      onChange={(e) => handleFieldChange('year', setYear, e.target.value)}
                      className={`w-full px-2.5 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                        isLight
                          ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                          : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                      }`}
                    />
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] opacity-70 w-9">BPM:</span>
                    <input
                      type="number"
                      placeholder="e.g. 128"
                      value={bpm}
                      onChange={(e) => handleFieldChange('bpm', setBpm, e.target.value)}
                      className={`w-full px-2.5 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                        isLight
                          ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                          : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                      }`}
                    />
                  </div>
                </div>
              </div>

              {/* Track Number & Disc Number */}
              <div className="grid grid-cols-4 items-center gap-2.5">
                <label className={`text-right font-bold ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Track / Disc:</label>
                <div className="col-span-3 grid grid-cols-2 gap-2">
                  {/* Track # of # */}
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] opacity-70 w-9">Track:</span>
                    <input
                      type="number"
                      placeholder="1"
                      value={trackNumber}
                      onChange={(e) => handleFieldChange('trackNumber', setTrackNumber, e.target.value)}
                      className={`w-14 px-2 py-1.5 rounded-md border text-xs text-center transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                        isLight
                          ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                          : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                      }`}
                    />
                    <span className="text-[11px] opacity-60">of</span>
                    <input
                      type="number"
                      placeholder="12"
                      value={trackTotal}
                      onChange={(e) => handleFieldChange('trackTotal', setTrackTotal, e.target.value)}
                      className={`w-14 px-2 py-1.5 rounded-md border text-xs text-center transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                        isLight
                          ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                          : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                      }`}
                    />
                  </div>

                  {/* Disc # of # */}
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] opacity-70 w-9">Disc:</span>
                    <input
                      type="number"
                      placeholder="1"
                      value={discNumber}
                      onChange={(e) => handleFieldChange('discNumber', setDiscNumber, e.target.value)}
                      className={`w-14 px-2 py-1.5 rounded-md border text-xs text-center transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                        isLight
                          ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                          : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                      }`}
                    />
                    <span className="text-[11px] opacity-60">of</span>
                    <input
                      type="number"
                      placeholder="1"
                      value={discTotal}
                      onChange={(e) => handleFieldChange('discTotal', setDiscTotal, e.target.value)}
                      className={`w-14 px-2 py-1.5 rounded-md border text-xs text-center transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                        isLight
                          ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                          : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                      }`}
                    />
                  </div>
                </div>
              </div>

              {/* Comments */}
              <div className="grid grid-cols-4 items-start gap-2.5 pt-1">
                <label className={`text-right font-bold pt-1.5 ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>Comments:</label>
                <textarea
                  rows={2}
                  value={comments}
                  placeholder="ID3 Comments or notes"
                  onChange={(e) => handleFieldChange('comments', setComments, e.target.value)}
                  className={`col-span-3 px-3 py-1.5 rounded-md border text-xs transition-all focus:outline-none focus:ring-1 focus:ring-indigo-500 resize-none ${
                    isLight
                      ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500'
                      : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                  }`}
                />
              </div>
            </div>
          )}

          {/* TAB 2: LYRICS */}
          {activeTab === 'lyrics' && (
            <div className="space-y-3 max-w-2xl mx-auto">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className={`font-bold text-sm ${isLight ? 'text-gray-900' : 'text-white'}`}>Lyrics</h3>
                  <p className={`text-[11px] ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>Lyrics will be embedded in the music file when you save.</p>
                </div>
              </div>
              <textarea
                autoFocus
                rows={16}
                value={lyrics}
                onChange={(e) => handleFieldChange('lyrics', setLyrics, e.target.value)}
                placeholder="Enter lyrics here..."
                spellCheck={false}
                className={`w-full min-h-[300px] px-3 py-2 rounded-md border text-sm leading-6 resize-y focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                  isLight ? 'bg-white border-gray-300 text-gray-900 focus:border-indigo-500' : 'bg-[#1f1f1f] border-[#333] text-gray-100 focus:border-indigo-500'
                }`}
              />
            </div>
          )}

          {/* TAB 3: SUMMARY */}
          {activeTab === 'summary' && (
            <div className="space-y-4 max-w-lg mx-auto font-sans">
              {/* Header Preview */}
              <div
                className={`flex items-center gap-4 pb-3.5 border-b ${
                  isLight ? 'border-gray-200' : 'border-white/10'
                }`}
              >
                {(customCoverUrl || singleTrack?.coverUrl) ? (
                  <img
                    src={customCoverUrl || singleTrack?.coverUrl}
                    alt={title || singleTrack?.title}
                    className="w-16 h-16 rounded-md object-cover shadow border border-white/10 bg-black/50 shrink-0"
                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                  />
                ) : (
                  <div className={`w-16 h-16 rounded-md shadow border border-white/10 flex items-center justify-center shrink-0 ${
                    isLight ? 'bg-gray-200' : 'bg-black/50'
                  }`}>
                    <Disc className={`w-7 h-7 ${isLight ? 'text-gray-400' : 'text-gray-600'}`} />
                  </div>
                )}
                <div className="min-w-0">
                  <h3 className={`font-bold text-sm truncate ${isLight ? 'text-gray-900' : 'text-white'}`}>
                    {title || singleTrack?.title}
                  </h3>
                  <p className={`truncate text-xs ${isLight ? 'text-gray-600' : 'text-gray-300'}`}>
                    {artist || singleTrack?.artist} — {album || singleTrack?.album}
                  </p>
                  {composer && (
                    <p className={`truncate text-[11px] ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                      Composer: {composer}
                    </p>
                  )}
                </div>
              </div>

              {/* Technical Audio Metadata Grid */}
              <div className="grid grid-cols-2 gap-y-3 gap-x-4 pt-1 text-xs">
                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Kind / Format</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>{format || singleTrack?.format || 'MPEG audio file'}</span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Bit Rate</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>{(bitrate || singleTrack?.bitrate) ? `${bitrate || singleTrack?.bitrate} kbps` : 'Unknown'}</span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Sample Rate</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>
                    {(sampleRate || singleTrack?.sampleRate) ? `${((sampleRate || singleTrack?.sampleRate!) / 1000).toFixed(1)} kHz` : 'Unknown'}
                  </span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Size</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>{formatFileSize(sizeBytes || singleTrack?.sizeBytes)}</span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Duration</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>{formatDuration(duration || singleTrack?.duration)}</span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Track / Disc</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>
                    {trackNumber ? `${trackNumber}${trackTotal ? ` of ${trackTotal}` : ''}` : 'N/A'}
                    {discNumber ? ` (Disc ${discNumber}${discTotal ? ` of ${discTotal}` : ''})` : ''}
                  </span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Tempo (BPM)</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>{bpm ? `${bpm} BPM` : 'Not set'}</span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Plays</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>{singleTrack?.playCount || 0} times</span>
                </div>

                <div>
                  <span className={`font-bold block ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Date Added</span>
                  <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>
                    {singleTrack?.dateAdded ? new Date(singleTrack.dateAdded).toLocaleDateString() : 'Today'}
                  </span>
                </div>

                {singleTrack && (
                  <div className="col-span-2 pt-2 border-t border-white/5">
                    <div className="flex items-center justify-between gap-2 mb-0.5">
                      <span className={`font-bold ${isLight ? 'text-gray-900' : 'text-gray-100'}`}>Location</span>
                      {isTauri() && (
                        <button
                          type="button"
                          onClick={handleBrowseLocation}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer ${
                            isLight
                              ? 'bg-white border-gray-300 text-gray-700 hover:bg-gray-100'
                              : 'bg-[#252525] border-[#3a3a3a] text-gray-200 hover:bg-[#333]'
                          }`}
                          title="Locate or change audio file"
                        >
                          <FolderOpen className="w-3 h-3" />
                          <span>Browse...</span>
                        </button>
                      )}
                    </div>
                    <span className={`break-all font-mono text-[10px] ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                      {filePathInput || singleTrack.filePath || 'No file path'}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}


          {/* TAB 3: ARTWORK */}
          {activeTab === 'artwork' && (
            <div
              className="flex flex-col items-center justify-center gap-4 py-3 max-w-sm mx-auto"
              onPaste={handlePasteEvent}
              onContextMenu={handleArtworkContextMenu}
            >
              <div
                onDragOver={handleArtworkDragOver}
                onDragLeave={handleArtworkDragLeave}
                onDrop={handleArtworkDrop}
                onContextMenu={handleArtworkContextMenu}
                className={`relative group w-48 h-48 rounded-lg border-2 shadow-xl overflow-hidden flex items-center justify-center transition-all cursor-context-menu ${
                  isDraggingArtwork
                    ? 'border-indigo-500 ring-4 ring-indigo-500/30 scale-105 bg-indigo-950/40'
                    : isLight
                    ? 'border-gray-300 bg-gray-50'
                    : 'border-[#3d3d3d] bg-black/60'
                }`}
                title="Right-click for options"
              >
                {customCoverUrl ? (
                  <img
                    src={customCoverUrl}
                    alt={title || singleTrack?.title}
                    className="w-full h-full object-cover"
                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                    onLoad={(e) => { (e.target as HTMLImageElement).style.display = ''; }}
                  />
                ) : (
                  <div className="flex flex-col items-center justify-center text-gray-500 gap-2 p-4 text-center">
                    <Disc className="w-12 h-12" />
                    <span className="text-[11px] font-medium">No Artwork</span>
                    <span className={`text-[10px] ${isLight ? 'text-gray-400' : 'text-gray-500'}`}>
                      Right-click, paste ({isMac ? '⌘V' : 'Ctrl+V'}), or drag image here
                    </span>
                  </div>
                )}

                {/* Drag over overlay */}
                {isDraggingArtwork && (
                  <div className="absolute inset-0 bg-indigo-600/70 backdrop-blur-xs flex flex-col items-center justify-center text-white gap-2 font-bold text-xs pointer-events-none">
                    <ImageIcon className="w-8 h-8 animate-bounce" />
                    <span>Drop image to apply</span>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap justify-center pt-2">
                <button
                  type="button"
                  onClick={handlePasteFromClipboardButton}
                  className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors border shadow-sm flex items-center gap-1.5 ${
                    isLight
                      ? 'bg-indigo-600 hover:bg-indigo-700 text-white border-indigo-700'
                      : 'bg-indigo-600 hover:bg-indigo-500 text-white border-indigo-500'
                  }`}
                  title={`Paste image from clipboard (${isMac ? '⌘V' : 'Ctrl+V'})`}
                >
                  <ClipboardPaste className="w-3.5 h-3.5" />
                  <span>Paste Artwork</span>
                </button>

                <label
                  className={`px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer transition-colors border shadow-sm ${
                    isLight
                      ? 'bg-gray-100 border-gray-300 text-gray-700 hover:bg-gray-200'
                      : 'bg-[#262626] border-[#3d3d3d] text-gray-200 hover:bg-[#333]'
                  }`}
                >
                  Choose File...
                  <input
                    ref={artworkFileInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleArtworkUpload}
                    className="hidden"
                  />
                </label>

                <button
                  onClick={handleReExtractArtwork}
                  disabled={isExtractingID3}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors border shadow-sm ${
                    isLight
                      ? 'bg-gray-100 border-gray-300 text-gray-700 hover:bg-gray-200'
                      : 'bg-[#262626] border-[#3d3d3d] text-gray-200 hover:bg-[#333]'
                  }`}
                  title="Re-extract embedded artwork from audio file ID3 tag"
                >
                  {isExtractingID3 ? 'Extracting...' : 'Extract from ID3'}
                </button>

                {customCoverUrl && (
                  <button
                    onClick={() => { setCustomCoverUrl(''); setArtworkChanged(true); setArtworkRemoved(true); setIsDirty(true); }}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors border shadow-sm ${
                      isLight
                        ? 'bg-red-50 border-red-200 text-red-700 hover:bg-red-100'
                        : 'bg-red-950/40 border-red-900/50 text-red-300 hover:bg-red-900/40'
                    }`}
                  >
                    Remove
                  </button>
                )}
              </div>
              <p className={`text-[11px] text-center ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                Right-click or press <kbd className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-black/10 dark:bg-white/10 border border-current">{isMac ? '⌘V' : 'Ctrl+V'}</kbd> to paste, drag & drop, or choose a file.
              </p>
            </div>
          )}
        </div>

        {/* Footer Buttons */}
        <div
          className={`p-3 border-t flex items-center justify-between transition-colors ${
            isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#161616] border-[#333]'
          }`}
        >
          <div className="flex items-center gap-2">
            {/* Prev / Next navigation — only shown for single-track mode with a navigation context */}
            {!isMulti && navIndex >= 0 && navigationTracks && navigationTracks.length > 1 && (
              <div className="flex items-center gap-0.5 mr-1">
                <button
                  type="button"
                  onClick={() => handleNavigate('prev')}
                  disabled={navIndex <= 0}
                  className={`p-1.5 rounded-md transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                    isLight ? 'hover:bg-gray-300 text-gray-700' : 'hover:bg-[#333] text-gray-300'
                  }`}
                  title={navIndex > 0 ? `Previous: ${navigationTracks[navIndex - 1]?.title}` : 'No previous track'}
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className={`text-[10px] font-mono tabular-nums px-1 ${isLight ? 'text-gray-500' : 'text-gray-500'}`}>
                  {navIndex + 1}/{navigationTracks.length}
                </span>
                <button
                  type="button"
                  onClick={() => handleNavigate('next')}
                  disabled={navIndex >= navigationTracks.length - 1}
                  className={`p-1.5 rounded-md transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                    isLight ? 'hover:bg-gray-300 text-gray-700' : 'hover:bg-[#333] text-gray-300'
                  }`}
                  title={navIndex < navigationTracks.length - 1 ? `Next: ${navigationTracks[navIndex + 1]?.title}` : 'No next track'}
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => { if (singleTrack) { seedFieldsFromTrack(singleTrack, true); refineWithID3(singleTrack, true); } }}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 ${
                isLight
                  ? 'bg-gray-200 hover:bg-gray-300 text-gray-700'
                  : 'bg-[#262626] hover:bg-[#333] text-gray-300'
              }`}
              title="Reset fields and re-fetch from ID3"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Reset to ID3 Tags</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCancel}
              className={`px-4 py-1.5 rounded-md text-xs font-medium transition-colors border shadow-sm ${
                isLight
                  ? 'bg-white border-gray-300 text-gray-700 hover:bg-gray-100'
                  : 'bg-[#262626] border-[#3d3d3d] text-gray-300 hover:bg-[#333]'
              }`}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApply}
              disabled={!isDirty || isSaving}
              className={`px-4 py-1.5 rounded-md text-xs font-medium transition-colors border shadow-sm ${
                !isDirty || isSaving
                  ? isLight
                    ? 'bg-gray-100 border-gray-200 text-gray-400 cursor-not-allowed'
                    : 'bg-[#202020] border-[#333] text-gray-600 cursor-not-allowed'
                  : isLight
                  ? 'bg-indigo-50 border-indigo-300 text-indigo-700 hover:bg-indigo-100'
                  : 'bg-indigo-950/60 border-indigo-700 text-indigo-300 hover:bg-indigo-900/60'
              }`}
              title={isDirty ? 'Save changes without closing' : 'No changes to apply'}
            >
              {isSaving && !pendingNavigation ? 'Applying...' : 'Apply'}
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              className="px-5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md text-xs font-bold shadow-md transition-colors flex items-center gap-1.5 disabled:opacity-50"
            >
              OK
            </button>
          </div>
        </div>
      </div>

      {/* Unsaved Changes Confirmation Prompt for Navigation */}
      {pendingNavigation && (
        <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4 animate-in fade-in duration-100">
          <div
            className={`w-full max-w-sm rounded-xl border shadow-2xl p-5 ${
              isLight ? 'bg-white border-gray-300 text-gray-900' : 'bg-[#222] border-[#3d3d3d] text-gray-100'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-full bg-amber-500/10 text-amber-500 shrink-0">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <h4 className="text-sm font-semibold mb-1">Unsaved Changes</h4>
                <p className={`text-xs leading-5 ${isLight ? 'text-gray-600' : 'text-gray-400'}`}>
                  You have unsaved changes to this song. Do you want to apply them before navigating to the {pendingNavigation === 'prev' ? 'previous' : 'next'} song?
                </p>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={handlePromptCancel}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors ${
                  isLight ? 'border-gray-300 hover:bg-gray-100 text-gray-700' : 'border-[#444] hover:bg-[#2c2c2c] text-gray-300'
                }`}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handlePromptDiscardAndNavigate}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors ${
                  isLight ? 'border-red-200 text-red-600 hover:bg-red-50' : 'border-red-900/50 text-red-400 hover:bg-red-950/40'
                }`}
              >
                Don't Save
              </button>
              <button
                type="button"
                onClick={handlePromptApplyAndNavigate}
                disabled={isSaving}
                className="px-3.5 py-1.5 rounded-md text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
              >
                {isSaving ? 'Applying...' : 'Apply & Continue'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Artwork Right-Click Context Menu */}
      {artworkContextMenu && (
        <div
          ref={artworkMenuRef}
          style={{ left: `${getArtworkMenuPosition().left}px`, top: `${getArtworkMenuPosition().top}px` }}
          className={`fixed z-[70] w-52 rounded-lg shadow-2xl border py-1 text-xs select-none animate-in fade-in zoom-in-95 duration-100 ${
            isLight
              ? 'bg-white/95 backdrop-blur-md border-gray-300 text-gray-800 shadow-[0_10px_25px_rgba(0,0,0,0.15)]'
              : 'bg-[#1e1e1e]/95 backdrop-blur-md border-[#3a3a3a] text-gray-200 shadow-[0_10px_30px_rgba(0,0,0,0.6)]'
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className={`px-3 py-1 mb-1 border-b text-[10px] ${
            isLight ? 'border-gray-200 text-gray-500' : 'border-white/10 text-gray-400'
          }`}>
            <span className="font-bold uppercase tracking-wider block text-[9px] opacity-70">Album Artwork</span>
          </div>

          {/* Paste Artwork */}
          <button
            type="button"
            onClick={() => {
              setArtworkContextMenu(null);
              handlePasteFromClipboardButton();
            }}
            className={`w-full px-3 py-1.5 flex items-center justify-between transition-colors ${
              isLight ? 'hover:bg-indigo-600 hover:text-white' : 'hover:bg-indigo-600 hover:text-white'
            }`}
          >
            <div className="flex items-center gap-2">
              <ClipboardPaste className="w-3.5 h-3.5" />
              <span className="font-medium">Paste Artwork</span>
            </div>
            <span className="text-[10px] opacity-60 font-mono">{isMac ? '⌘V' : 'Ctrl+V'}</span>
          </button>

          {/* Copy Artwork (shown if artwork is present) */}
          {customCoverUrl && (
            <button
              type="button"
              onClick={() => {
                setArtworkContextMenu(null);
                handleCopyArtwork();
              }}
              className={`w-full px-3 py-1.5 flex items-center justify-between transition-colors ${
                isLight ? 'hover:bg-indigo-600 hover:text-white' : 'hover:bg-indigo-600 hover:text-white'
              }`}
            >
              <div className="flex items-center gap-2">
                <Copy className="w-3.5 h-3.5" />
                <span className="font-medium">Copy Artwork</span>
              </div>
              <span className="text-[10px] opacity-60 font-mono">{isMac ? '⌘C' : 'Ctrl+C'}</span>
            </button>
          )}

          <div className={`my-1 border-t ${isLight ? 'border-gray-200' : 'border-white/10'}`} />

          {/* Choose File... */}
          <button
            type="button"
            onClick={() => {
              setArtworkContextMenu(null);
              artworkFileInputRef.current?.click();
            }}
            className={`w-full px-3 py-1.5 flex items-center gap-2 transition-colors ${
              isLight ? 'hover:bg-indigo-600 hover:text-white' : 'hover:bg-indigo-600 hover:text-white'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            <span className="font-medium">Choose File...</span>
          </button>

          {/* Re-extract from ID3 (single track) */}
          {singleTrack && (
            <button
              type="button"
              disabled={isExtractingID3}
              onClick={() => {
                setArtworkContextMenu(null);
                handleReExtractArtwork();
              }}
              className={`w-full px-3 py-1.5 flex items-center gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                isLight ? 'hover:bg-indigo-600 hover:text-white' : 'hover:bg-indigo-600 hover:text-white'
              }`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isExtractingID3 ? 'animate-spin' : ''}`} />
              <span className="font-medium">{isExtractingID3 ? 'Extracting...' : 'Extract from ID3'}</span>
            </button>
          )}

          {/* Remove Artwork (if artwork is present) */}
          {customCoverUrl && (
            <>
              <div className={`my-1 border-t ${isLight ? 'border-gray-200' : 'border-white/10'}`} />
              <button
                type="button"
                onClick={() => {
                  setArtworkContextMenu(null);
                  setCustomCoverUrl('');
                  setArtworkChanged(true);
                  setArtworkRemoved(true);
                  setIsDirty(true);
                }}
                className={`w-full px-3 py-1.5 flex items-center gap-2 transition-colors ${
                  isLight ? 'text-red-600 hover:bg-red-600 hover:text-white' : 'text-red-400 hover:bg-red-600 hover:text-white'
                }`}
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span className="font-medium">Remove Artwork</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
