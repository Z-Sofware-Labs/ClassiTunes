import { Track } from '../types';
import { isTauri } from './tauriWindow';

export function generatePlaylistM3u(tracks: Track[]): string {
  const lines: string[] = ['#EXTM3U'];
  for (const track of tracks) {
    const path = track.filePath?.trim();
    if (!path) continue;
    const duration = Math.round(track.duration || -1);
    const artist = (track.artist || '').trim();
    const title = (track.title || 'Unknown Title').trim();
    const label = artist ? `${artist} - ${title}` : title;
    lines.push(`#EXTINF:${duration},${label}`);
    lines.push(path);
  }
  return lines.join('\r\n') + '\r\n';
}

export async function exportPlaylistToM3u(
  playlistName: string,
  tracks: Track[]
): Promise<{ success: boolean; cancelled?: boolean; filePath?: string; count?: number; error?: string }> {
  try {
    const exportableTracks = tracks.filter(t => Boolean(t.filePath && t.filePath.trim()));
    if (exportableTracks.length === 0) {
      return { success: false, error: 'No local audio files found in this playlist to export.' };
    }

    const m3uContent = generatePlaylistM3u(exportableTracks);
    const sanitizedName = (playlistName || 'Playlist').replace(/[<>:"/\\|?*]/g, '_').trim() || 'Playlist';
    const fileName = `${sanitizedName}.m3u8`;

    if (isTauri()) {
      const { writeTextFile } = await import('@tauri-apps/plugin-fs');
      let targetFilePath: string | null = null;

      try {
        const { save } = await import('@tauri-apps/plugin-dialog');
        targetFilePath = await save({
          defaultPath: fileName,
          filters: [
            { name: 'M3U8 Playlist (UTF-8)', extensions: ['m3u8'] },
            { name: 'M3U Playlist', extensions: ['m3u'] },
          ],
        });
        if (!targetFilePath) {
          return { success: false, cancelled: true };
        }
      } catch {
        const { desktopDir, join } = await import('@tauri-apps/api/path');
        const desktopPath = await desktopDir();
        targetFilePath = await join(desktopPath, fileName);
      }

      await writeTextFile(targetFilePath, m3uContent);
      return { success: true, filePath: targetFilePath, count: exportableTracks.length };
    } else {
      const blob = new Blob([m3uContent], { type: 'audio/x-mpegurl;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', fileName);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      return { success: true, filePath: fileName, count: exportableTracks.length };
    }
  } catch (err: any) {
    console.error('Failed to export M3U playlist:', err);
    return { success: false, error: err?.message || String(err) };
  }
}

export interface M3uEntry {
  path: string;
  title?: string;
  artist?: string;
  duration?: number;
}

function resolveM3uEntryPath(rawPath: string, baseDir?: string): string {
  let p = rawPath.trim();
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\//i, '');
    try {
      p = decodeURIComponent(p);
    } catch {}
    // Windows file:///C:/... becomes /C:/... -> strip leading slash
    if (/^\/[A-Za-z]:[\\/]/.test(p)) {
      p = p.slice(1);
    }
  }

  const isAbsolute = /^([A-Za-z]:[\\/]|\/|\\\\)/.test(p);
  if (!isAbsolute && baseDir) {
    const sep = baseDir.includes('\\') ? '\\' : '/';
    const baseParts = baseDir.replace(/[\\/]+$/, '').split(/[/\\]/).filter(Boolean);
    const relParts = p.split(/[/\\]/).filter(Boolean);
    const combined = [...baseParts];
    for (const seg of relParts) {
      if (seg === '.') continue;
      if (seg === '..') {
        if (combined.length > (baseDir.match(/^[A-Za-z]:/) ? 1 : 0)) {
          combined.pop();
        }
      } else {
        combined.push(seg);
      }
    }
    p = baseDir.startsWith('/') ? '/' + combined.join('/') : combined.join(sep);
  }
  return p;
}

export function parseM3uEntries(content: string, baseDir?: string): M3uEntry[] {
  const entries: M3uEntry[] = [];
  let pendingMeta: { title?: string; artist?: string; duration?: number } | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const rest = line.slice('#EXTINF:'.length);
      const commaIdx = rest.indexOf(',');
      const durStr = commaIdx !== -1 ? rest.slice(0, commaIdx).trim() : rest.trim();
      const label = commaIdx !== -1 ? rest.slice(commaIdx + 1).trim() : '';
      const dur = parseFloat(durStr);
      let artist: string | undefined;
      let title: string | undefined;
      if (label) {
        const dashIdx = label.indexOf(' - ');
        if (dashIdx !== -1) {
          artist = label.slice(0, dashIdx).trim() || undefined;
          title = label.slice(dashIdx + 3).trim() || undefined;
        } else {
          title = label;
        }
      }
      pendingMeta = {
        duration: Number.isFinite(dur) && dur > 0 ? dur : undefined,
        artist,
        title,
      };
      continue;
    }
    if (line.startsWith('#')) continue;
    entries.push({
      path: resolveM3uEntryPath(line, baseDir),
      title: pendingMeta?.title,
      artist: pendingMeta?.artist,
      duration: pendingMeta?.duration,
    });
    pendingMeta = null;
  }
  return entries;
}

export function parseM3uPaths(content: string, baseDir?: string): string[] {
  return parseM3uEntries(content, baseDir).map(e => e.path);
}

export async function pickAndReadM3uFile(): Promise<{ name: string; entries: M3uEntry[] } | null> {
  if (isTauri()) {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const { readTextFile } = await import('@tauri-apps/plugin-fs');
    const selected = await open({
      multiple: false,
      filters: [{ name: 'M3U Playlist', extensions: ['m3u8', 'm3u'] }],
    });
    if (!selected || Array.isArray(selected)) return null;
    const content = await readTextFile(selected);
    const lastSep = Math.max(selected.lastIndexOf('/'), selected.lastIndexOf('\\'));
    const baseDir = lastSep > 0 ? selected.slice(0, lastSep) : undefined;
    const fileName = selected.split(/[/\\]/).pop() || 'Imported Playlist';
    const name = fileName.replace(/\.(m3u8|m3u)$/i, '').trim() || 'Imported Playlist';
    return { name, entries: parseM3uEntries(content, baseDir) };
  }

  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.m3u,.m3u8';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      const content = await file.text();
      const name = file.name.replace(/\.(m3u8|m3u)$/i, '').trim() || 'Imported Playlist';
      resolve({ name, entries: parseM3uEntries(content) });
    };
    input.click();
  });
}
