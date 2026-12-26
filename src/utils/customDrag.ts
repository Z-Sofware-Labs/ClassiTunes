// Centralized pointer/mouse-based internal drag-and-drop manager.
// Completely replaces HTML5/browser dragging for internal tracks, albums, and playlists
// so Tauri's native file drop stays exclusively for external OS files (File Explorer / Finder).

export const CUSTOM_DROP_PLAYLIST_EVENT = 'classiplayer-drop-tracks-playlist';
export const CUSTOM_DROP_DEVICE_EVENT = 'classiplayer-drop-tracks-device';
export const AUTO_EXPAND_FOLDER_EVENT = 'classiplayer-auto-expand-folder';

const CURSOR_CLASSES = [
  'is-dragging-tracks',
  'is-dragging-tracks-copy',
  'is-dragging-tracks-no-drop',
] as const;

const TARGET_HIGHLIGHT_CLASSES = [
  'ring-2',
  'ring-blue-400',
  'bg-blue-600',
  'text-white',
] as const;

let activeCancelFn: (() => void) | null = null;
let internalDragActive = false;

export function isInternalDragActive(): boolean {
  return internalDragActive || Boolean((window as any).__activeDraggedTrackIds);
}

export function resetDragCursor(): void {
  if (typeof document === 'undefined') return;
  document.body.classList.remove(...CURSOR_CLASSES);
  if (
    document.body.style.cursor === 'copy' ||
    document.body.style.cursor === 'grabbing' ||
    document.body.style.cursor === 'not-allowed' ||
    document.body.style.cursor === 'move'
  ) {
    document.body.style.cursor = '';
  }
}

function setDragCursorMode(mode: 'grabbing' | 'copy' | 'no-drop' | null): void {
  if (typeof document === 'undefined') return;
  document.body.classList.remove(...CURSOR_CLASSES);
  if (mode === 'grabbing') {
    document.body.classList.add('is-dragging-tracks');
  } else if (mode === 'copy') {
    document.body.classList.add('is-dragging-tracks-copy');
  } else if (mode === 'no-drop') {
    document.body.classList.add('is-dragging-tracks-no-drop');
  }
}

function suppressNextClick(): void {
  const blockClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    window.removeEventListener('click', blockClick, true);
  };
  window.addEventListener('click', blockClick, true);
  window.setTimeout(() => {
    window.removeEventListener('click', blockClick, true);
  }, 120);
}

function createDragGhost(label: string, x: number, y: number): HTMLDivElement {
  const ghost = document.createElement('div');
  ghost.style.position = 'fixed';
  ghost.style.left = `${x + 14}px`;
  ghost.style.top = `${y + 14}px`;
  ghost.style.padding = '5px 11px';
  ghost.style.background = '#2563eb';
  ghost.style.color = '#ffffff';
  ghost.style.borderRadius = '6px';
  ghost.style.fontSize = '12px';
  ghost.style.fontWeight = '600';
  ghost.style.maxWidth = '240px';
  ghost.style.whiteSpace = 'nowrap';
  ghost.style.overflow = 'hidden';
  ghost.style.textOverflow = 'ellipsis';
  ghost.style.boxShadow = '0 6px 18px rgba(0,0,0,0.42)';
  ghost.style.pointerEvents = 'none';
  ghost.style.userSelect = 'none';
  ghost.style.zIndex = '999999';
  ghost.textContent = label;
  document.body.appendChild(ghost);
  return ghost;
}

export interface TrackDragIntentOptions {
  trackIds: string[];
  label: string;
  startX: number;
  startY: number;
  threshold?: number;
  onDragStart?: () => void;
}

/**
 * Starts tracking a potential track/album drag from a mouse/pointer-down event.
 * Does NOT touch the cursor or DOM until pointer moves past `threshold` pixels.
 * Always cleans up and resets the cursor on release, cancel, Escape, or window blur.
 */
export function beginTrackDragIntent(options: TrackDragIntentOptions): void {
  const { trackIds, label, startX, startY, threshold = 5, onDragStart } = options;
  if (!trackIds || trackIds.length === 0) return;

  // Ensure any stale prior drag is cleanly terminated first
  if (activeCancelFn) {
    activeCancelFn();
  }

  let activated = false;
  let finished = false;
  let ghost: HTMLDivElement | null = null;
  let currentTargetEl: HTMLElement | null = null;
  let hoveredCollapsedFolderId: string | null = null;
  let folderExpandTimer: number | null = null;

  const clearFolderExpandTimer = () => {
    if (folderExpandTimer !== null) {
      window.clearTimeout(folderExpandTimer);
      folderExpandTimer = null;
    }
    hoveredCollapsedFolderId = null;
  };

  const clearTargetHighlight = () => {
    if (currentTargetEl) {
      currentTargetEl.classList.remove(...TARGET_HIGHLIGHT_CLASSES);
      currentTargetEl = null;
    }
  };

  const cleanup = (didDrop: boolean) => {
    if (finished) return;
    finished = true;

    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('mouseup', onUp, true);
    window.removeEventListener('blur', onCancel);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('keydown', onKeyDown, true);

    if (ghost && ghost.parentNode) {
      ghost.parentNode.removeChild(ghost);
    }
    ghost = null;

    clearFolderExpandTimer();
    clearTargetHighlight();
    resetDragCursor();

    if (activated) {
      suppressNextClick();
      internalDragActive = false;
      // Clear window flag on next tick so any concurrent Tauri event check sees it cleanly
      if (didDrop) {
        window.setTimeout(() => {
          (window as any).__activeDraggedTrackIds = null;
        }, 60);
      } else {
        (window as any).__activeDraggedTrackIds = null;
      }
    }

    if (activeCancelFn === onCancel) {
      activeCancelFn = null;
    }
  };

  const findDropTarget = (x: number, y: number): {
    playlistEl: HTMLElement | null;
    deviceEl: HTMLElement | null;
    isSmartPlaylist: boolean;
  } => {
    const elUnder = document.elementFromPoint(x, y) as HTMLElement | null;
    const playlistEl = (elUnder?.closest('[data-playlist-id]') as HTMLElement | null) || null;
    const deviceEl = (elUnder?.closest('[data-device-id]') as HTMLElement | null) || null;
    const isSmartPlaylist = playlistEl?.getAttribute('data-smart-playlist') === 'true';
    return { playlistEl, deviceEl, isSmartPlaylist };
  };

  const activate = (x: number, y: number) => {
    activated = true;
    internalDragActive = true;
    (window as any).__activeDraggedTrackIds = trackIds;
    onDragStart?.();
    ghost = createDragGhost(label, x, y);
    setDragCursorMode('grabbing');
  };

  const onMove = (e: PointerEvent) => {
    if (finished) return;

    // Safety net: if mouse button was released outside the window, buttons will be 0
    if (e.buttons === 0) {
      cleanup(false);
      return;
    }

    if (!activated) {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.hypot(dx, dy) <= threshold) return;
      activate(e.clientX, e.clientY);
    }

    if (ghost) {
      ghost.style.left = `${e.clientX + 14}px`;
      ghost.style.top = `${e.clientY + 14}px`;
    }

    const { playlistEl, deviceEl, isSmartPlaylist } = findDropTarget(e.clientX, e.clientY);
    const validTarget = deviceEl || (playlistEl && !isSmartPlaylist ? playlistEl : null);

    if (validTarget !== currentTargetEl) {
      clearTargetHighlight();
      currentTargetEl = validTarget;
      if (currentTargetEl) {
        currentTargetEl.classList.add(...TARGET_HIGHLIGHT_CLASSES);
      }
    }

    // Auto-expand collapsed playlist folders after hovering for 550ms
    const isCollapsedFolder =
      playlistEl &&
      !isSmartPlaylist &&
      playlistEl.getAttribute('data-is-folder') === 'true' &&
      playlistEl.getAttribute('data-folder-collapsed') === 'true';
    const collapsedId = isCollapsedFolder ? playlistEl.getAttribute('data-playlist-id') : null;
    if (collapsedId !== hoveredCollapsedFolderId) {
      clearFolderExpandTimer();
      if (collapsedId) {
        hoveredCollapsedFolderId = collapsedId;
        folderExpandTimer = window.setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent(AUTO_EXPAND_FOLDER_EVENT, {
              detail: { folderId: collapsedId },
            })
          );
          folderExpandTimer = null;
          hoveredCollapsedFolderId = null;
        }, 550);
      }
    }

    if (validTarget) {
      setDragCursorMode('copy');
    } else if (playlistEl && isSmartPlaylist) {
      setDragCursorMode('no-drop');
    } else {
      setDragCursorMode('grabbing');
    }
  };

  const onUp = (e: MouseEvent | PointerEvent) => {
    if (finished) return;
    if (!activated) {
      cleanup(false);
      return;
    }

    const { playlistEl, deviceEl, isSmartPlaylist } = findDropTarget(e.clientX, e.clientY);
    cleanup(true);

    if (deviceEl) {
      const deviceId = deviceEl.getAttribute('data-device-id');
      if (deviceId) {
        window.dispatchEvent(
          new CustomEvent(CUSTOM_DROP_DEVICE_EVENT, {
            detail: { trackIds, deviceId },
          })
        );
      }
    } else if (playlistEl && !isSmartPlaylist) {
      const playlistId = playlistEl.getAttribute('data-playlist-id');
      if (playlistId) {
        window.dispatchEvent(
          new CustomEvent(CUSTOM_DROP_PLAYLIST_EVENT, {
            detail: { trackIds, playlistId },
          })
        );
      }
    }
  };

  const onCancel = () => {
    cleanup(false);
  };

  const onVisibilityChange = () => {
    if (document.hidden) {
      cleanup(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      cleanup(false);
    }
  };

  activeCancelFn = onCancel;

  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onCancel, true);
  window.addEventListener('mouseup', onUp, true);
  window.addEventListener('blur', onCancel);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('keydown', onKeyDown, true);
}

export interface PlaylistDragIntentOptions {
  playlistId: string;
  label: string;
  startX: number;
  startY: number;
  threshold?: number;
  onDragStart?: () => void;
  onHoverTarget?: (target: {
    type: 'playlist' | 'device' | null;
    id: string | null;
    position: 'before' | 'after' | 'into' | null;
  }) => void;
  onDropPlaylist?: (targetPlaylistId: string, position: 'before' | 'after' | 'into') => void;
  onDropDevice?: (deviceId: string) => void;
  onEnd?: () => void;
}

/**
 * Starts tracking a potential sidebar playlist/folder drag using pointer events
 * (for reordering playlists, nesting into folders, or dropping a playlist onto a device).
 */
export function beginPlaylistDragIntent(options: PlaylistDragIntentOptions): void {
  const {
    playlistId,
    label,
    startX,
    startY,
    threshold = 5,
    onDragStart,
    onHoverTarget,
    onDropPlaylist,
    onDropDevice,
    onEnd,
  } = options;

  if (activeCancelFn) {
    activeCancelFn();
  }

  let activated = false;
  let finished = false;
  let ghost: HTMLDivElement | null = null;
  let lastTarget: {
    type: 'playlist' | 'device' | null;
    id: string | null;
    position: 'before' | 'after' | 'into' | null;
  } = { type: null, id: null, position: null };

  const emitHover = (next: typeof lastTarget) => {
    if (
      next.type !== lastTarget.type ||
      next.id !== lastTarget.id ||
      next.position !== lastTarget.position
    ) {
      lastTarget = next;
      onHoverTarget?.(next);
    }
  };

  const cleanup = () => {
    if (finished) return;
    finished = true;

    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('mouseup', onUp, true);
    window.removeEventListener('blur', onCancel);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('keydown', onKeyDown, true);

    if (ghost && ghost.parentNode) {
      ghost.parentNode.removeChild(ghost);
    }
    ghost = null;

    resetDragCursor();

    if (activated) {
      suppressNextClick();
      internalDragActive = false;
      (window as any).__activeDraggedTrackIds = null;
      emitHover({ type: null, id: null, position: null });
      onEnd?.();
    }

    if (activeCancelFn === onCancel) {
      activeCancelFn = null;
    }
  };

  const hitTest = (x: number, y: number): typeof lastTarget => {
    const elUnder = document.elementFromPoint(x, y) as HTMLElement | null;
    const deviceEl = elUnder?.closest('[data-device-id]') as HTMLElement | null;
    if (deviceEl) {
      const devId = deviceEl.getAttribute('data-device-id');
      if (devId) {
        return { type: 'device', id: devId, position: 'into' };
      }
    }

    const playlistEl = elUnder?.closest('[data-playlist-id]') as HTMLElement | null;
    if (playlistEl) {
      const targetId = playlistEl.getAttribute('data-playlist-id');
      if (targetId && targetId !== playlistId) {
        const isFolder = playlistEl.getAttribute('data-is-folder') === 'true';
        const rect = playlistEl.getBoundingClientRect();
        const relY = y - rect.top;
        const height = rect.height || 1;
        let position: 'before' | 'after' | 'into';
        if (isFolder && relY > height * 0.25 && relY < height * 0.75) {
          position = 'into';
        } else if (relY < height / 2) {
          position = 'before';
        } else {
          position = 'after';
        }
        return { type: 'playlist', id: targetId, position };
      }
    }

    return { type: null, id: null, position: null };
  };

  const onMove = (e: PointerEvent) => {
    if (finished) return;
    if (e.buttons === 0) {
      cleanup();
      return;
    }

    if (!activated) {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.hypot(dx, dy) <= threshold) return;
      activated = true;
      internalDragActive = true;
      onDragStart?.();
      ghost = createDragGhost(label, e.clientX, e.clientY);
      setDragCursorMode('grabbing');
    }

    if (ghost) {
      ghost.style.left = `${e.clientX + 14}px`;
      ghost.style.top = `${e.clientY + 14}px`;
    }

    const hit = hitTest(e.clientX, e.clientY);
    emitHover(hit);

    if (hit.type === 'device') {
      setDragCursorMode('copy');
    } else {
      setDragCursorMode('grabbing');
    }
  };

  const onUp = (e: MouseEvent | PointerEvent) => {
    if (finished) return;
    if (!activated) {
      cleanup();
      return;
    }

    const hit = hitTest(e.clientX, e.clientY);
    cleanup();

    if (hit.type === 'device' && hit.id) {
      onDropDevice?.(hit.id);
    } else if (hit.type === 'playlist' && hit.id && hit.position) {
      onDropPlaylist?.(hit.id, hit.position);
    }
  };

  const onCancel = () => {
    cleanup();
  };

  const onVisibilityChange = () => {
    if (document.hidden) {
      cleanup();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      cleanup();
    }
  };

  activeCancelFn = onCancel;

  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onCancel, true);
  window.addEventListener('mouseup', onUp, true);
  window.addEventListener('blur', onCancel);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('keydown', onKeyDown, true);
}
