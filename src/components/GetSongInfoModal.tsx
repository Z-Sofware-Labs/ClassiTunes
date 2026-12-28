import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  AlertCircle,
  Loader2,
  Music,
  Search,
  Square,
  X,
} from 'lucide-react';
import { Track } from '../types';
import { platformInfo } from '../utils/platform';
import {
  SongMetadataMatch,
  lookupSongMetadata,
  resolveNativeCoverUrlSync,
} from '../utils/tauriWindow';

interface GetSongInfoModalProps {
  tracks: Track[];
  theme: 'dark' | 'light';
  onClose: () => void;
  onApply: (
    updatedTracks: Array<Track & { artworkDataUrl?: string; artworkRemoved?: boolean }>
  ) => Promise<void>;
}

type LookupSource = 'both' | 'musicbrainz' | 'itunes';

interface SongRowState {
  track: Track;
  status: 'idle' | 'searching' | 'matched' | 'not_found' | 'error';
  match: SongMetadataMatch | null;
  error?: string;
  selected: boolean;
}

const isMissingValue = (v?: string | null): boolean => {
  if (!v) return true;
  const t = v.trim().toLowerCase();
  return (
    t.length === 0 ||
    t === 'unknown' ||
    t === 'unknown artist' ||
    t === 'unknown album' ||
    t === 'unknown genre' ||
    t === 'other'
  );
};

export const GetSongInfoModal: React.FC<GetSongInfoModalProps> = ({
  tracks,
  theme,
  onClose,
  onApply,
}) => {
  const isLight = theme === 'light';
  const isMac = platformInfo.isMacOS;
  const [source, setSource] = useState<LookupSource>('both');
  const [onlyFillMissing, setOnlyFillMissing] = useState<boolean>(false);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [progressIdx, setProgressIdx] = useState<number>(0);
  const abortRef = useRef<boolean>(false);

  const [rows, setRows] = useState<SongRowState[]>(() =>
    tracks.map((track) => ({
      track,
      status: 'idle',
      match: null,
      selected: true,
    }))
  );

  // Cleanup abort flag if modal unmounts mid-search
  useEffect(() => {
    return () => {
      abortRef.current = true;
    };
  }, []);

  const runLookup = async (selectedSource: LookupSource) => {
    if (isSearching || tracks.length === 0) return;
    abortRef.current = false;
    setIsSearching(true);
    setProgressIdx(0);
    setRows((prev) =>
      prev.map((r) => ({
        ...r,
        status: 'idle',
        match: null,
        error: undefined,
      }))
    );

    for (let i = 0; i < tracks.length; i++) {
      if (abortRef.current) break;
      const trk = tracks[i];
      setProgressIdx(i + 1);
      setRows((prev) =>
        prev.map((r, idx) => (idx === i ? { ...r, status: 'searching' } : r))
      );

      try {
        // Strip file extension if title looks like a raw filename
        const cleanTitle = (trk.title || '').replace(/\.(mp3|m4a|flac|wav|ogg|aac|wma|aiff?)$/i, '').trim();
        const match = await lookupSongMetadata(
          cleanTitle,
          trk.artist,
          trk.album,
          selectedSource
        );
        if (abortRef.current) break;
        setRows((prev) =>
          prev.map((r, idx) =>
            idx === i
              ? {
                  ...r,
                  status: match ? 'matched' : 'not_found',
                  match,
                  selected: Boolean(match),
                }
              : r
          )
        );
      } catch (err: any) {
        if (abortRef.current) break;
        setRows((prev) =>
          prev.map((r, idx) =>
            idx === i
              ? {
                  ...r,
                  status: 'error',
                  error: typeof err === 'string' ? err : err?.message || 'Lookup failed',
                  selected: false,
                }
              : r
          )
        );
      }

      // Gentle throttle between tracks when querying MusicBrainz (1 req/sec rate limit)
      if (!abortRef.current && i < tracks.length - 1 && selectedSource !== 'itunes') {
        await new Promise((res) => setTimeout(res, 900));
      }
    }

    setIsSearching(false);
  };

  const handleStop = () => {
    abortRef.current = true;
    setIsSearching(false);
  };

  const matchedSelectedCount = rows.filter((r) => r.status === 'matched' && r.match && r.selected).length;
  const matchedTotalCount = rows.filter((r) => r.status === 'matched' && r.match).length;

  const handleApply = async () => {
    const toApply = rows.filter((r) => r.status === 'matched' && r.match && r.selected);
    if (toApply.length === 0 || isApplying) return;
    setIsApplying(true);
    try {
      const updatedTracks: Array<Track & { artworkDataUrl?: string; artworkRemoved?: boolean }> =
        toApply.map(({ track, match }) => {
          const m = match!;
          const nextTitle =
            onlyFillMissing && !isMissingValue(track.title) ? track.title : m.title || track.title;
          const nextArtist =
            onlyFillMissing && !isMissingValue(track.artist) ? track.artist : m.artist || track.artist;
          const nextAlbum =
            onlyFillMissing && !isMissingValue(track.album) ? track.album : m.album || track.album;
          const nextAlbumArtist =
            onlyFillMissing && !isMissingValue(track.albumArtist)
              ? track.albumArtist
              : m.albumArtist || nextArtist || track.albumArtist;
          const nextGenre =
            onlyFillMissing && !isMissingValue(track.genre)
              ? track.genre
              : m.genre || track.genre;
          const nextYear =
            onlyFillMissing && track.year && track.year > 0
              ? track.year
              : m.year ?? track.year;
          const nextTrackNum =
            onlyFillMissing && track.trackNumber && track.trackNumber > 0
              ? track.trackNumber
              : m.trackNumber ?? track.trackNumber;
          const nextTrackTotal =
            onlyFillMissing && track.trackTotal && track.trackTotal > 0
              ? track.trackTotal
              : m.trackTotal ?? track.trackTotal;
          const nextDiscNum =
            onlyFillMissing && track.discNumber && track.discNumber > 0
              ? track.discNumber
              : m.discNumber ?? track.discNumber;

          const hasExistingCover = Boolean(track.coverUrl && track.coverUrl.trim().length > 0);
          const nextCover =
            onlyFillMissing && hasExistingCover
              ? track.coverUrl
              : m.coverUrl || track.coverUrl;

          return {
            ...track,
            title: nextTitle,
            artist: nextArtist,
            album: nextAlbum,
            albumArtist: nextAlbumArtist,
            genre: nextGenre,
            year: nextYear,
            trackNumber: nextTrackNum,
            trackTotal: nextTrackTotal,
            discNumber: nextDiscNum,
            coverUrl: nextCover,
            artworkDataUrl: !onlyFillMissing || !hasExistingCover ? m.coverUrl || undefined : undefined,
          };
        });

      await onApply(updatedTracks);
      onClose();
    } finally {
      setIsApplying(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[95] bg-black/65 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isApplying) {
          handleStop();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Get Song Info"
        className={`w-full max-w-[560px] max-h-[82vh] rounded-xl shadow-2xl border overflow-hidden flex flex-col text-xs ${
          isLight
            ? 'bg-[#f6f6f6] border-gray-300 text-gray-800'
            : 'bg-[#1c1c1e] border-[#333] text-gray-200'
        }`}
      >
        {/* Header */}
        <div
          className={`px-4 py-2.5 border-b flex items-center justify-between shrink-0 ${
            isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#242428] border-[#333]'
          }`}
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            {isMac && (
              <button
                type="button"
                disabled={isApplying}
                onClick={() => {
                  handleStop();
                  onClose();
                }}
                className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer mr-1 shrink-0 transition-opacity disabled:opacity-40"
                title="Close"
              >
                <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
              </button>
            )}
            <Music className={`w-4 h-4 ${isLight ? 'text-blue-600' : 'text-cyan-400'}`} />
            <span>Get Song Info</span>
            <span
              className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                isLight ? 'bg-gray-200 text-gray-600' : 'bg-white/10 text-gray-300'
              }`}
            >
              {tracks.length} {tracks.length === 1 ? 'song' : 'songs'}
            </span>
          </div>
          {!isMac && (
            <button
              type="button"
              disabled={isApplying}
              onClick={() => {
                handleStop();
                onClose();
              }}
              className={`p-1 rounded transition-colors ${
                isLight ? 'hover:bg-black/10 text-gray-500' : 'hover:bg-white/10 text-gray-400'
              }`}
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Lookup Controls */}
        <div className="p-4 pb-2.5 space-y-2.5 shrink-0">
          <div
            className={`p-2.5 rounded-lg border space-y-2 ${
              isLight ? 'bg-white border-gray-300' : 'bg-[#151518] border-[#303036]'
            }`}
          >
            <div className="flex items-center gap-1.5">
              <label className="font-semibold text-[11px] shrink-0">Lookup</label>
              <select
                value={source}
                disabled={isSearching || isApplying}
                onChange={(e) => setSource(e.target.value as LookupSource)}
                className={`flex-1 min-w-0 px-2 py-1.5 rounded-md border outline-none text-[11px] font-medium disabled:opacity-50 ${
                  isLight
                    ? 'bg-gray-50 border-gray-300 focus:border-blue-500 text-gray-800'
                    : 'bg-[#101012] border-[#3a3a40] focus:border-cyan-500 text-gray-200'
                }`}
              >
                <option value="both">Both (MusicBrainz + Apple iTunes)</option>
                <option value="musicbrainz">MusicBrainz</option>
                <option value="itunes">Apple iTunes</option>
              </select>
              {isSearching ? (
                <button
                  type="button"
                  onClick={handleStop}
                  title="Stop searching"
                  className="p-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white flex items-center justify-center shrink-0 cursor-pointer transition-colors"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={isApplying}
                  onClick={() => void runLookup(source)}
                  title="Search selected songs"
                  className={`p-1.5 rounded-md text-white flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 transition-colors ${
                    isLight ? 'bg-blue-600 hover:bg-blue-700' : 'bg-cyan-600 hover:bg-cyan-500'
                  }`}
                >
                  <Search className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px]">
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={onlyFillMissing}
                  onChange={(e) => setOnlyFillMissing(e.target.checked)}
                  className="accent-blue-600 cursor-pointer"
                />
                <span className={isLight ? 'text-gray-600' : 'text-gray-400'}>
                  Only fill missing fields (keep existing tags &amp; artwork)
                </span>
              </label>

              {isSearching ? (
                <span className={`inline-flex items-center gap-1 font-mono text-[10px] ${isLight ? 'text-blue-600' : 'text-cyan-400'}`}>
                  <Loader2 className="w-3 h-3 animate-spin" />
                  {progressIdx}/{tracks.length}
                </span>
              ) : (
                <span className={`text-[10px] ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                  {matchedTotalCount} of {tracks.length} matched
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Results List */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-3 space-y-1.5">
          {rows.map((row, idx) => {
            const coverSrc = row.match?.coverUrl
              ? resolveNativeCoverUrlSync(row.match.coverUrl) || row.match.coverUrl
              : row.track.coverUrl
              ? resolveNativeCoverUrlSync(row.track.coverUrl) || row.track.coverUrl
              : null;

            return (
              <div
                key={row.track.id}
                className={`p-2 rounded-lg border flex items-center gap-2.5 ${
                  isLight ? 'bg-white border-gray-200' : 'bg-[#151518] border-[#2c2c32]'
                }`}
              >
                <input
                  type="checkbox"
                  checked={row.selected && row.status === 'matched'}
                  disabled={row.status !== 'matched' || isApplying}
                  onChange={() =>
                    setRows((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, selected: !r.selected } : r))
                    )
                  }
                  className="accent-blue-600 cursor-pointer shrink-0 disabled:opacity-30"
                />

                <div
                  className={`w-9 h-9 rounded overflow-hidden shrink-0 flex items-center justify-center border ${
                    isLight ? 'bg-gray-100 border-gray-200' : 'bg-[#222226] border-[#333]'
                  }`}
                >
                  {coverSrc ? (
                    <img src={coverSrc} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <Music className="w-4 h-4 opacity-40" />
                  )}
                </div>

                <div className="flex-1 min-w-0">
                  <div className="font-semibold truncate text-[11px]">
                    {row.match ? row.match.title : row.track.title}
                  </div>
                  <div className={`text-[10px] truncate ${isLight ? 'text-gray-500' : 'text-gray-400'}`}>
                    {row.match ? (
                      <>
                        {row.match.artist}
                        {row.match.album ? ` — ${row.match.album}` : ''}
                        {row.match.genre ? ` · ${row.match.genre}` : ''}
                        {row.match.year ? ` · ${row.match.year}` : ''}
                      </>
                    ) : (
                      <>
                        {row.track.artist || 'Unknown Artist'}
                        {row.track.album ? ` — ${row.track.album}` : ''}
                      </>
                    )}
                  </div>
                </div>

                <div className="shrink-0 text-right">
                  {row.status === 'searching' ? (
                    <span className={`inline-flex items-center gap-1 text-[10px] ${isLight ? 'text-blue-600' : 'text-cyan-400'}`}>
                      <Loader2 className="w-3 h-3 animate-spin" />
                      Searching…
                    </span>
                  ) : row.status === 'matched' && row.match ? (
                    <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-500">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {row.match.source}
                    </span>
                  ) : row.status === 'not_found' ? (
                    <span className={`text-[10px] ${isLight ? 'text-gray-400' : 'text-gray-500'}`}>
                      No match
                    </span>
                  ) : row.status === 'error' ? (
                    <span
                      title={row.error}
                      className="inline-flex items-center gap-1 text-[10px] text-amber-500"
                    >
                      <AlertCircle className="w-3 h-3" />
                      Error
                    </span>
                  ) : (
                    <span className={`text-[10px] ${isLight ? 'text-gray-400' : 'text-gray-500'}`}>
                      Pending
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div
          className={`px-4 py-2.5 border-t flex items-center justify-end gap-2 shrink-0 ${
            isLight ? 'bg-[#ebebeb] border-gray-300' : 'bg-[#242428] border-[#333]'
          }`}
        >
          <button
            type="button"
            disabled={isApplying}
            onClick={() => {
              handleStop();
              onClose();
            }}
            className={`px-3 py-1.5 rounded-md border text-xs font-medium cursor-pointer disabled:opacity-40 ${
              isLight
                ? 'bg-white hover:bg-gray-100 border-gray-300 text-gray-700'
                : 'bg-[#2a2a2e] hover:bg-[#34343a] border-[#444] text-gray-200'
            }`}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isSearching || isApplying || matchedSelectedCount === 0}
            onClick={() => void handleApply()}
            className={`px-4 py-1.5 rounded-md text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-40 ${
              isLight ? 'bg-blue-600 hover:bg-blue-700' : 'bg-cyan-600 hover:bg-cyan-500'
            }`}
          >
            {isApplying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>
              {isApplying ? 'Saving…' : `Apply (${matchedSelectedCount})`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
