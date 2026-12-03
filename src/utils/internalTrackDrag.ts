export type InternalTrackDropTarget = { kind: 'playlist' | 'device'; id: string };
export type InternalTrackDragEvent = { phase: 'over' | 'drop'; trackIds: string[]; target: InternalTrackDropTarget | null };
export const INTERNAL_TRACK_DRAG_EVENT = 'classitunes:internal-track-drag';

let activeCleanup: (() => void) | null = null;

export function isInternalTrackDropClick(): boolean {
  return Date.now() <= ((window as any).__internalTrackDropClickUntil || 0);
}

export function startInternalTrackPointerDrag(event: PointerEvent, trackIds: string[]): void {
  if (event.button !== 0 || trackIds.length === 0) return;

  const isWindowsTauri = /win/i.test(navigator.platform)
    && !!((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__);

  if (!isWindowsTauri) return;

  let unlisten: (() => void) | null = null;
  let preview: HTMLDivElement | null = null;
  let highlighted: HTMLElement | null = null;
  let highlightedCursor = '';
  let finished = false;
  let lastValid: boolean | null = null;

  (window as any).__activeDraggedTrackIds = trackIds;

  const findTarget = (target: InternalTrackDropTarget): HTMLElement | null =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-track-drop-kind][data-track-drop-id]'))
      .find(el => el.dataset.trackDropKind === target.kind && el.dataset.trackDropId === target.id) || null;

  const getTarget = (x: number, y: number): InternalTrackDropTarget | null => {
    const exact = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-track-drop-kind][data-track-drop-id]');
    const kind = exact?.dataset.trackDropKind;
    const id = exact?.dataset.trackDropId;
    return (kind === 'playlist' || kind === 'device') && id ? { kind, id } : null;
  };

  const updateHighlight = (target: InternalTrackDropTarget | null) => {
    const next = target ? findTarget(target) : null;
    if (next === highlighted) return;
    if (highlighted) {
      highlighted.classList.remove('bg-blue-600', 'text-white', 'ring-2', 'ring-blue-400', 'scale-[1.02]');
      highlighted.style.cursor = highlightedCursor;
    }
    highlighted = next;
    if (highlighted) {
      highlightedCursor = highlighted.style.cursor;
      highlighted.classList.add('bg-blue-600', 'text-white', 'ring-2', 'ring-blue-400', 'scale-[1.02]');
      highlighted.style.cursor = 'copy';
    }
  };

  const cleanup = () => {
    finished = true;
    if (unlisten) unlisten();
    if (preview?.parentNode) preview.parentNode.removeChild(preview);
    updateHighlight(null);
    (window as any).__activeDraggedTrackIds = null;
    import('@tauri-apps/api/core').then(({ invoke }) => invoke('cancel_windows_track_drag').catch(() => {})).catch(() => {});
  };

  const setup = async () => {
    const [{ listen }, { invoke }] = await Promise.all([
      import('@tauri-apps/api/event'),
      import('@tauri-apps/api/core'),
    ]);

    unlisten = await listen<{
      phase: 'start' | 'move' | 'end';
      trackIds: string[];
      clientX: number;
      clientY: number;
    }>('native-track-drag', ({ payload }) => {
      if (finished) return;
      const target = getTarget(payload.clientX, payload.clientY);

      if (payload.phase === 'start' || payload.phase === 'move') {
        (window as any).__activeDraggedTrackIds = trackIds;
        if (!preview) {
          preview = document.createElement('div');
          preview.textContent = trackIds.length === 1 ? '1 Song' : `${trackIds.length} Songs`;
          Object.assign(preview.style, {
            position: 'fixed', zIndex: '2147483647', pointerEvents: 'none',
            padding: '5px 9px', borderRadius: '6px', background: 'rgba(37,99,235,.96)',
            color: '#fff', fontSize: '12px', fontWeight: '700', lineHeight: '16px',
            boxShadow: '0 4px 14px rgba(0,0,0,.35)', whiteSpace: 'nowrap'
          });
          document.body.appendChild(preview);
        }
        preview.style.left = `${Math.min(payload.clientX + 14, window.innerWidth - 140)}px`;
        preview.style.top = `${Math.min(payload.clientY + 14, window.innerHeight - 32)}px`;
        updateHighlight(target);

        const valid = !!target;
        if (lastValid !== valid) {
          lastValid = valid;
          void invoke('set_windows_track_drag_cursor', { valid });
        }

        window.dispatchEvent(new CustomEvent<InternalTrackDragEvent>(INTERNAL_TRACK_DRAG_EVENT, {
          detail: { phase: 'over', trackIds, target }
        }));
      } else if (payload.phase === 'end') {
        if (target) {
          (window as any).__internalTrackDropClickUntil = Date.now() + 250;
          window.dispatchEvent(new CustomEvent<InternalTrackDragEvent>(INTERNAL_TRACK_DRAG_EVENT, {
            detail: { phase: 'drop', trackIds, target }
          }));
        }
        cleanup();
      }
    });

    await invoke('start_windows_track_drag', { trackIds });
  };

  void setup();
  activeCleanup?.();
  activeCleanup = cleanup;
}
