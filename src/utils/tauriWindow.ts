export async function setPlaybackSleepInhibit(inhibit: boolean): Promise<boolean> {
  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<boolean>('set_playback_sleep_inhibit', { inhibit });
    } catch (e) {
      console.warn('set_playback_sleep_inhibit error:', e);
    }
  }
  return false;
}
import { platformInfo, isWindowsTauri } from './platform';

export async function tauriMinimize(): Promise<boolean> {
  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      if ((window as any).__TAURI__?.window?.getCurrentWindow) {
        await (window as any).__TAURI__.window.getCurrentWindow().minimize();
        return true;
      }
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().minimize();
      return true;
    } catch (e) {
      console.warn('Tauri minimize notice:', e);
    }
  }


  return false;
}

export async function tauriIsMaximized(): Promise<boolean> {
  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      let winObj: any = null;
      if ((window as any).__TAURI__?.window?.getCurrentWindow) {
        winObj = (window as any).__TAURI__.window.getCurrentWindow();
      } else {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        winObj = getCurrentWindow();
      }
      if (winObj && typeof winObj.isMaximized === 'function') {
        return await winObj.isMaximized();
      }
    } catch {}
  }

  return typeof document !== 'undefined' && !!document.fullscreenElement;
}

export async function tauriOnWindowMaximizedChange(callback: (isMaximized: boolean) => void): Promise<() => void> {
  let unlistenTauri: (() => void) | null = null;

  const checkAndNotify = async () => {
    const maximized = await tauriIsMaximized();
    callback(maximized);
  };

  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      let winObj: any = null;
      if ((window as any).__TAURI__?.window?.getCurrentWindow) {
        winObj = (window as any).__TAURI__.window.getCurrentWindow();
      } else {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        winObj = getCurrentWindow();
      }
      if (winObj && typeof winObj.onResized === 'function') {
        unlistenTauri = await winObj.onResized(() => {
          void checkAndNotify();
        });
      }
    } catch {}
  }

  const onResizeOrFullscreen = () => {
    void checkAndNotify();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onResizeOrFullscreen);
    document.addEventListener('fullscreenchange', onResizeOrFullscreen);
  }

  void checkAndNotify();

  return () => {
    if (unlistenTauri) unlistenTauri();
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', onResizeOrFullscreen);
      document.removeEventListener('fullscreenchange', onResizeOrFullscreen);
    }
  };
}

export async function tauriMaximize(): Promise<boolean> {
  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      let winObj: any = null;
      if ((window as any).__TAURI__?.window?.getCurrentWindow) {
        winObj = (window as any).__TAURI__.window.getCurrentWindow();
      } else {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        winObj = getCurrentWindow();
      }

      if (winObj) {
        if (platformInfo.isMacOS && typeof winObj.toggleMaximize === 'function') {
          await winObj.toggleMaximize();
          return true;
        }
        const isMax = typeof winObj.isMaximized === 'function' ? await winObj.isMaximized() : false;
        if (isMax) {
          await winObj.unmaximize();
        } else {
          await winObj.maximize();
        }
        return true;
      }
    } catch (e) {
      console.warn('Tauri maximize notice:', e);
    }
  }


  return false;
}

export async function tauriClose(): Promise<boolean> {
  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      if ((window as any).__TAURI__?.window?.getCurrentWindow) {
        await (window as any).__TAURI__.window.getCurrentWindow().close();
        return true;
      }
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().close();
      return true;
    } catch (e) {
      console.warn('Tauri close notice:', e);
    }
  }


  return false;
}

export async function tauriSetAlwaysOnTop(onTop: boolean): Promise<boolean> {
  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      if ((window as any).__TAURI__?.window?.getCurrentWindow) {
        await (window as any).__TAURI__.window.getCurrentWindow().setAlwaysOnTop(onTop);
        return true;
      }
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().setAlwaysOnTop(onTop);
      return true;
    } catch (e) {
      console.warn('Tauri alwaysOnTop notice:', e);
    }
  }


  return false;
}

// Restore & save window position and size for Tauri runtime
// Mini Player window state guard (isolated so Mini Player can be easily rolled back)
let miniPlayerWindowActive = false;
let savedPreMiniBounds: { x?: number; y?: number; width: number; height: number; isMaximized: boolean } | null = null;

async function getTauriCurrentWindow(): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  if (!((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    return null;
  }
  try {
    if ((window as any).__TAURI__?.window?.getCurrentWindow) {
      return (window as any).__TAURI__.window.getCurrentWindow();
    }
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    return getCurrentWindow();
  } catch {
    return null;
  }
}

function isValidWindowCoord(x: number, y: number): boolean {
  return Number.isFinite(x) && Number.isFinite(y) && x > -10000 && y > -10000 && x < 50000 && y < 50000;
}

async function getWindowPosition(winObj: any): Promise<{ x: number; y: number } | null> {
  try {
    if (typeof winObj.outerPosition === 'function') {
      const p = await winObj.outerPosition();
      if (p && typeof p.x === 'number' && typeof p.y === 'number') return p;
    }
  } catch {}
  try {
    if (typeof winObj.innerPosition === 'function') {
      const p = await winObj.innerPosition();
      if (p && typeof p.x === 'number' && typeof p.y === 'number') return p;
    }
  } catch {}
  return null;
}

async function clampPositionToMonitors(
  winObj: any,
  x: number,
  y: number,
  width: number,
  height: number,
): Promise<{ x: number; y: number } | null> {
  try {
    let monitors: any[] = [];
    if (typeof winObj.availableMonitors === 'function') {
      const list = await winObj.availableMonitors();
      if (Array.isArray(list)) monitors = list;
    }
    if (monitors.length === 0 && typeof winObj.primaryMonitor === 'function') {
      const primary = await winObj.primaryMonitor();
      if (primary) monitors = [primary];
    }

    if (!isValidWindowCoord(x, y)) {
      if (monitors[0]) {
        const m = monitors[0];
        const mx = m.position?.x ?? 0;
        const my = m.position?.y ?? 0;
        const mw = m.size?.width ?? 1280;
        const mh = m.size?.height ?? 800;
        return {
          x: mx + Math.max(0, Math.floor((mw - width) / 2)),
          y: my + Math.max(0, Math.floor((mh - height) / 2)),
        };
      }
      return null;
    }

    if (monitors.length === 0) {
      return { x, y };
    }

    const isVisibleOnAny = monitors.some((m: any) => {
      const mx = m.position?.x ?? 0;
      const my = m.position?.y ?? 0;
      const mw = m.size?.width ?? 0;
      const mh = m.size?.height ?? 0;
      // Ensure at least 80px horizontally and 40px vertically of the window is on-screen
      return x + width > mx + 80 && x < mx + mw - 80 && y + height > my + 40 && y < my + mh - 40;
    });

    if (isVisibleOnAny) {
      return { x, y };
    }

    const primary = monitors[0];
    const mx = primary.position?.x ?? 0;
    const my = primary.position?.y ?? 0;
    const mw = primary.size?.width ?? 1280;
    const mh = primary.size?.height ?? 800;
    return {
      x: mx + Math.max(0, Math.floor((mw - width) / 2)),
      y: my + Math.max(0, Math.floor((mh - height) / 2)),
    };
  } catch {
    return isValidWindowCoord(x, y) ? { x, y } : null;
  }
}

export async function enterMiniPlayerWindow(
  alwaysOnTop = true,
  onSwapUi?: () => void,
): Promise<void> {
  miniPlayerWindowActive = true;
  const winObj = await getTauriCurrentWindow();
  if (!winObj) {
    onSwapUi?.();
    return;
  }
  let didHide = false;
  try {
    const dpi = await import('@tauri-apps/api/dpi');
    const [isMax, isMin, size, pos] = await Promise.all([
      typeof winObj.isMaximized === 'function' ? winObj.isMaximized() : Promise.resolve(false),
      typeof winObj.isMinimized === 'function' ? winObj.isMinimized() : Promise.resolve(false),
      typeof winObj.innerSize === 'function' ? winObj.innerSize() : Promise.resolve(null),
      getWindowPosition(winObj),
    ]);

    if (!isMin && size && size.width >= 600 && size.height >= 400) {
      savedPreMiniBounds = {
        x: pos && isValidWindowCoord(pos.x, pos.y) ? pos.x : undefined,
        y: pos && isValidWindowCoord(pos.x, pos.y) ? pos.y : undefined,
        width: size.width,
        height: size.height,
        isMaximized: isMax,
      };
    } else if (!savedPreMiniBounds) {
      savedPreMiniBounds = { width: 1000, height: 600, isMaximized: isMax };
    }

    if (typeof winObj.hide === 'function') {
      try {
        await winObj.hide();
        didHide = true;
      } catch {}
    }

    onSwapUi?.();

    if (isMax && typeof winObj.unmaximize === 'function') {
      await winObj.unmaximize();
    }
    if (platformInfo.isLinux && typeof winObj.setDecorations === 'function') {
      await winObj.setDecorations(false);
    }
    if (typeof winObj.setMinSize === 'function') {
      await winObj.setMinSize(new dpi.LogicalSize(340, 76));
    }
    if (typeof winObj.setSize === 'function') {
      await winObj.setSize(new dpi.LogicalSize(360, 84));
    }
    // Restore saved Mini Player position (clamped safely to an active monitor on all OSes)
    try {
      const savedMini = localStorage.getItem('classitunes_miniplayer_pos');
      if (savedMini && typeof winObj.setPosition === 'function') {
        const { x, y } = JSON.parse(savedMini);
        if (typeof x === 'number' && typeof y === 'number') {
          const safe = await clampPositionToMonitors(winObj, x, y, 360, 84);
          if (safe) {
            await winObj.setPosition(new dpi.PhysicalPosition(safe.x, safe.y));
          }
        }
      } else if (typeof winObj.setPosition === 'function' && pos) {
        const safe = await clampPositionToMonitors(winObj, pos.x, pos.y, 360, 84);
        if (safe && (safe.x !== pos.x || safe.y !== pos.y)) {
          await winObj.setPosition(new dpi.PhysicalPosition(safe.x, safe.y));
        }
      }
    } catch {}
    if (typeof winObj.setResizable === 'function') {
      await winObj.setResizable(false);
    }
    if (typeof winObj.setAlwaysOnTop === 'function') {
      await winObj.setAlwaysOnTop(alwaysOnTop);
    }
  } catch (e) {
    console.warn('enterMiniPlayerWindow notice:', e);
  } finally {
    if (didHide && typeof winObj.show === 'function') {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      try {
        await winObj.show();
        if (typeof winObj.setFocus === 'function') await winObj.setFocus();
      } catch {}
    }
  }
}

export async function exitMiniPlayerWindow(onSwapUi?: () => void): Promise<void> {
  const winObj = await getTauriCurrentWindow();
  if (!winObj) {
    onSwapUi?.();
    miniPlayerWindowActive = false;
    return;
  }
  let didHide = false;
  try {
    // Save the Mini Player's latest valid (non-minimized) position before expanding back
    try {
      const [isMin, miniPos] = await Promise.all([
        typeof winObj.isMinimized === 'function' ? winObj.isMinimized() : Promise.resolve(false),
        getWindowPosition(winObj),
      ]);
      if (!isMin && miniPos && isValidWindowCoord(miniPos.x, miniPos.y)) {
        localStorage.setItem('classitunes_miniplayer_pos', JSON.stringify({ x: miniPos.x, y: miniPos.y }));
      }
    } catch {}

    if (typeof winObj.hide === 'function') {
      try {
        await winObj.hide();
        didHide = true;
      } catch {}
    }

    onSwapUi?.();

    const dpi = await import('@tauri-apps/api/dpi');
    if (typeof winObj.setAlwaysOnTop === 'function') {
      await winObj.setAlwaysOnTop(false);
    }
    if (typeof winObj.setResizable === 'function') {
      await winObj.setResizable(true);
    }
    if (platformInfo.isLinux && typeof winObj.setDecorations === 'function') {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const hasGlobal = await invoke<boolean>('has_native_global_menu');
        if (hasGlobal) {
          await winObj.setDecorations(true);
        }
      } catch {}
    }
    if (typeof winObj.setMinSize === 'function') {
      await winObj.setMinSize(new dpi.LogicalSize(800, 560));
    }

    const bounds = savedPreMiniBounds;
    if (bounds) {
      if (typeof winObj.setSize === 'function') {
        await winObj.setSize(new dpi.PhysicalSize(bounds.width, bounds.height));
      }
      if (bounds.x !== undefined && bounds.y !== undefined && typeof winObj.setPosition === 'function') {
        const safe = await clampPositionToMonitors(winObj, bounds.x, bounds.y, bounds.width, bounds.height);
        if (safe) {
          await winObj.setPosition(new dpi.PhysicalPosition(safe.x, safe.y));
        }
      }
      if (bounds.isMaximized && typeof winObj.maximize === 'function') {
        await winObj.maximize();
      }
    } else if (typeof winObj.setSize === 'function') {
      await winObj.setSize(new dpi.LogicalSize(1000, 600));
    }
  } catch (e) {
    console.warn('exitMiniPlayerWindow notice:', e);
  } finally {
    miniPlayerWindowActive = false;
    if (didHide && typeof winObj.show === 'function') {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      try {
        await winObj.show();
        if (typeof winObj.setFocus === 'function') await winObj.setFocus();
      } catch {}
    }
  }
}

export async function setMiniPlayerAlwaysOnTop(alwaysOnTop: boolean): Promise<void> {
  const winObj = await getTauriCurrentWindow();
  if (!winObj || typeof winObj.setAlwaysOnTop !== 'function') return;
  try {
    await winObj.setAlwaysOnTop(alwaysOnTop);
  } catch (e) {
    console.warn('setMiniPlayerAlwaysOnTop notice:', e);
  }
}

export async function tauriStartDragging(): Promise<void> {
  const winObj = await getTauriCurrentWindow();
  if (!winObj || typeof winObj.startDragging !== 'function') return;
  try {
    await winObj.startDragging();
  } catch {
    // Ignore on non-Tauri or unsupported platforms
  }
}

export async function setupWindowStatePersistence(): Promise<void> {
  if (typeof window === 'undefined') return;

  if ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__) {
    try {
      let winObj: any = null;
      if ((window as any).__TAURI__?.window?.getCurrentWindow) {
        winObj = (window as any).__TAURI__.window.getCurrentWindow();
      } else {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        winObj = getCurrentWindow();
      }

      if (winObj) {
        // Restore saved bounds before showing the window so there is no visible jump
        try {
          const saved = localStorage.getItem('classitunes_window_bounds');
          if (saved) {
            const { x, y, width, height, isMaximized } = JSON.parse(saved);
            const dpi = await import('@tauri-apps/api/dpi');

            if (width && height && width >= 700 && height >= 480 && typeof winObj.setSize === 'function') {
              await winObj.setSize(new dpi.PhysicalSize(width, height));
            }

            if (x !== undefined && y !== undefined && typeof winObj.setPosition === 'function') {
              // Cross-platform multi-monitor & DPI safety: clamp off-screen or bogus coordinates
              const safe = await clampPositionToMonitors(winObj, x, y, width || 1000, height || 600);
              if (safe) {
                await winObj.setPosition(new dpi.PhysicalPosition(safe.x, safe.y));
              }
            }

            if (isMaximized && typeof winObj.maximize === 'function') {
              await winObj.maximize();
            }
          }
        } catch (err) {
          // Ignore malformed bounds
        } finally {
          if (typeof winObj.show === 'function') {
            try {
              await winObj.show();
            } catch {}
          }
        }

        // Debounced save listener
        let timer: any = null;
        const saveState = async () => {
          clearTimeout(timer);
          timer = setTimeout(async () => {
            try {
              const isMin = typeof winObj.isMinimized === 'function' ? await winObj.isMinimized() : false;
              if (isMin) return;
              const pos = await getWindowPosition(winObj);
              if (!pos || !isValidWindowCoord(pos.x, pos.y)) return;
              if (miniPlayerWindowActive) {
                localStorage.setItem('classitunes_miniplayer_pos', JSON.stringify({ x: pos.x, y: pos.y }));
                return;
              }
              const isMax = typeof winObj.isMaximized === 'function' ? await winObj.isMaximized() : false;
              const size = typeof winObj.innerSize === 'function' ? await winObj.innerSize() : null;
              if (size && size.width >= 700 && size.height >= 480) {
                localStorage.setItem(
                  'classitunes_window_bounds',
                  JSON.stringify({
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    isMaximized: isMax,
                  })
                );
              }
            } catch (e) {}
          }, 300);
        };

        if (typeof winObj.onResized === 'function') winObj.onResized(saveState);
        if (typeof winObj.onMoved === 'function') winObj.onMoved(saveState);
      }
    } catch (e) {
      console.warn('Tauri window persistence notice:', e);
    }
  }
}

export async function openFileLocation(filePath: string): Promise<boolean> {
  if (!filePath) return false;
  const cleanPath = filePath.startsWith('dev_') ? filePath.slice(4) : filePath;

  if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const ok = await invoke<boolean>('reveal_file_in_explorer', { filePath: cleanPath });
      if (ok) return true;
    } catch (err) {
      console.warn('Native reveal_file_in_explorer fallback notice:', err);
    }

    if (!/^mtp:[/\\]/i.test(cleanPath)) {
      try {
        const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
        await revealItemInDir(cleanPath);
        return true;
      } catch (e) {
        console.error('Tauri revealItemInDir failed:', e);
      }
    }
  }

  return false;
}

let webLogs: string[] = [
  `[${new Date().toISOString()}] ClassiTunes diagnostic logs initialized.`,
  `[${new Date().toISOString()}] Running in browser preview / demo mode.`
];

export function getWebLogs(): string[] {
  return webLogs;
}

try {
  if (typeof window !== 'undefined') {
    const saved = localStorage.getItem('classitunes_logs');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        webLogs = parsed;
      }
    }
  }
} catch (e) {}

let isDirEnsured = false;

export async function logToFile(message: string): Promise<void> {
  if (typeof window === 'undefined') return;
  const timestamp = new Date().toISOString();
  const logLine = `[${timestamp}] ${message}`;
  
  // Always log to console as well so running from terminal in Linux/macOS/Windows always shows logs
  console.log(`[ClassiTunes] ${logLine}`);

  if (!isTauri()) {
    webLogs.push(logLine);
    if (webLogs.length > 2000) webLogs.shift();
    try {
      localStorage.setItem('classitunes_logs', JSON.stringify(webLogs));
    } catch (e) {}
    return;
  }

  if (platformInfo.isMacOS && isTauri()) {
    macLogQueue.push(`${logLine}\n`);
    scheduleMacLogFlush();
    return;
  }

  try {
    const { writeTextFile, mkdir, BaseDirectory } = await import('@tauri-apps/plugin-fs');
    if (!isDirEnsured) {
      try {
        await mkdir('', { baseDir: BaseDirectory.AppLocalData, recursive: true });
        isDirEnsured = true;
      } catch (mkdirErr) {
        // May already exist or will fail on write
      }
    }

    const logMessage = `${logLine}\n`;

    await writeTextFile('app_log.txt', logMessage, {
      baseDir: BaseDirectory.AppLocalData,
      append: true,
    });
  } catch (err) {
    console.error("Failed to write log to file:", err);
  }
}

// ── macOS Buffered Log Writer ────────────────────────────────────────────────
const macLogQueue: string[] = [];
let macLogFlushTimer: any = null;

async function flushMacLogs(): Promise<void> {
  if (macLogQueue.length === 0) return;
  const chunk = macLogQueue.splice(0, macLogQueue.length).join('');
  try {
    const { writeTextFile, mkdir, BaseDirectory } = await import('@tauri-apps/plugin-fs');
    if (!isDirEnsured) {
      try {
        await mkdir('', { baseDir: BaseDirectory.AppLocalData, recursive: true });
        isDirEnsured = true;
      } catch {}
    }
    await writeTextFile('app_log.txt', chunk, {
      baseDir: BaseDirectory.AppLocalData,
      append: true,
    });
  } catch (err) {
    console.error("Failed to flush macOS buffered logs:", err);
  }
}

function scheduleMacLogFlush(): void {
  if (macLogQueue.length >= 25) {
    clearTimeout(macLogFlushTimer);
    macLogFlushTimer = null;
    void flushMacLogs();
    return;
  }
  if (!macLogFlushTimer) {
    macLogFlushTimer = setTimeout(() => {
      macLogFlushTimer = null;
      void flushMacLogs();
    }, 400);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    if (macLogQueue.length > 0) {
      void flushMacLogs();
    }
  });
}

export async function openLogDirectory(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  
  if (!isTauri()) {
    try {
      const blob = new Blob([webLogs.join('\n')], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'app_log.txt';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      return true;
    } catch (e) {
      console.error('Failed to download log in web mode:', e);
      return false;
    }
  }

  try {
    await logToFile('User requested to open the log directory.');
    const pathModule = await import('@tauri-apps/api/path');
    const { openPath, revealItemInDir } = await import('@tauri-apps/plugin-opener');
    const { writeTextFile, exists, BaseDirectory } = await import('@tauri-apps/plugin-fs');
    
    const dataDir = await pathModule.appLocalDataDir();
    const logPath = await pathModule.join(dataDir, 'app_log.txt');

    try {
      const logExists = await exists('app_log.txt', { baseDir: BaseDirectory.AppLocalData });
      if (!logExists) {
        await writeTextFile('app_log.txt', '[ClassiTunes] Diagnostics log initialized.\n', {
          baseDir: BaseDirectory.AppLocalData,
        });
      }
    } catch (dirErr) {
      console.warn('Error ensuring log file exists:', dirErr);
    }

    try {
      await openPath(dataDir);
    } catch (openErr) {
      console.warn('openPath failed, falling back to revealItemInDir:', openErr);
      try {
        await revealItemInDir(logPath);
      } catch (revealErr) {
        await revealItemInDir(dataDir);
      }
    }
    return true;
  } catch (e: any) {
    console.error('Failed to open log directory:', e);
    await logToFile(`Failed to open log directory: ${e?.message || e}`);
    return false;
  }
}

export async function openLogFile(): Promise<boolean> {
  return openLogDirectory();
}

export async function revealLogFile(): Promise<boolean> {
  if (typeof window === 'undefined') return false;

  if (!isTauri()) {
    alert("In browser preview, logs are saved in localStorage. Clicking OK will download your log file.");
    return openLogFile();
  }

  try {
    await logToFile('User requested to reveal the log file location.');
    const { appLocalDataDir, join } = await import('@tauri-apps/api/path');
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
    const dataDir = await appLocalDataDir();
    const logPath = await join(dataDir, 'app_log.txt');
    await revealItemInDir(logPath);
    return true;
  } catch (e: any) {
    console.error('Failed to reveal log file:', e);
    await logToFile(`Failed to reveal log file: ${e?.message || e}`);
    return false;
  }
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && !!((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__);
}

export async function pickTauriFiles(): Promise<string[] | null> {
  try {
    await logToFile('Opening Tauri file picker...');
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      multiple: true,
      // Enable hidden files (those starting with a dot) to be selectable on Linux/macOS
      allowHidden: true,
      filters: [{
        name: 'Audio Files',
        extensions: ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'wma', 'aiff', 'alac']
      }]
    });
    if (selected === null) {
      await logToFile('Tauri file picker cancelled by user.');
      return null;
    }
    const paths = Array.isArray(selected) ? selected : [selected];
    await logToFile(`Tauri file picker selected ${paths.length} file(s).`);
    return paths;
  } catch (e: any) {
    const errMsg = e instanceof Error ? e.message : String(e);
    await logToFile(`Tauri pickTauriFiles failed: ${errMsg}`);
    console.error('Tauri pickTauriFiles failed:', e);
    return null;
  }
}

export async function pickTauriDirectory(): Promise<string | null> {
  try {
    await logToFile('Opening Tauri directory picker...');
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false
    });
    if (selected === null) {
      await logToFile('Tauri directory picker cancelled by user.');
      return null;
    }
    const path = Array.isArray(selected) ? selected[0] : selected;
    await logToFile(`Tauri directory picker selected: ${path}`);
    return path;
  } catch (e: any) {
    const errMsg = e instanceof Error ? e.message : String(e);
    await logToFile(`Tauri pickTauriDirectory failed: ${errMsg}`);
    console.error('Tauri pickTauriDirectory failed:', e);
    return null;
  }
}

export async function scanTauriDirectory(
  dirPath: string, 
  onProgress?: (count: number, currentFolder?: string) => void
): Promise<string[]> {
  try {
    await logToFile(`--- Starting directory scan at: ${dirPath} ---`);

    // On Windows/Tauri, use the native Rust directory scanner with reparse-point protection
    // and throttled progress events to eliminate recursive JavaScript IPC overhead.
    if (isWindowsTauri) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const { listen } = await import('@tauri-apps/api/event');

        const eventName = `scan-progress-win-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        let unlisten: (() => void) | null = null;

        if (onProgress) {
          unlisten = await listen<{ count: number; currentFolder: string }>(eventName, (event) => {
            onProgress(event.payload.count, event.payload.currentFolder);
          });
        }

        try {
          const nativeResults = await invoke<string[]>('scan_windows_music_directory', {
            dirPath,
            progressEvent: onProgress ? eventName : null,
          });
          await logToFile(`--- Native Windows directory scan complete. Scanned ${nativeResults.length} audio file(s) ---`);
          return nativeResults;
        } finally {
          if (unlisten) {
            unlisten();
          }
        }
      } catch (nativeErr) {
        console.warn('Native Windows directory scan failed, falling back to standard traversal:', nativeErr);
        await logToFile(`Native Windows directory scan failed, falling back to standard traversal: ${nativeErr}`);
      }
    }

    // On Linux/Tauri, use the native kernel-level recursive scan with throttled progress events
    // to bypass thousands of asynchronous IPC round-trips through WebKitGTK.
    if (platformInfo.isLinux && platformInfo.isTauri) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const { listen } = await import('@tauri-apps/api/event');

        const eventName = `scan-progress-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        let unlisten: (() => void) | null = null;

        if (onProgress) {
          unlisten = await listen<{ count: number; currentFolder: string }>(eventName, (event) => {
            onProgress(event.payload.count, event.payload.currentFolder);
          });
        }

        try {
          const nativeResults = await invoke<string[]>('scan_directory_native', {
            dirPath,
            progressEvent: onProgress ? eventName : null,
          });
          await logToFile(`--- Native Linux directory scan complete. Scanned ${nativeResults.length} audio file(s) ---`);
          return nativeResults;
        } finally {
          if (unlisten) {
            unlisten();
          }
        }
      } catch (nativeErr) {
        console.warn('Native Linux directory scan failed, falling back to standard traversal:', nativeErr);
        await logToFile(`Native directory scan failed, falling back to standard traversal: ${nativeErr}`);
      }
    }

    const { readDir } = await import('@tauri-apps/plugin-fs');
    const audioPaths: string[] = [];
    const audioExtensions = ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'wma', 'aiff', 'alac'];
    // Robust cross-platform path separator detection (Tauri API or platform inspection)
    let sep = '/';
    try {
      if (typeof window !== 'undefined' && ((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__)) {
        const { sep: tauriSep } = await import('@tauri-apps/api/path');
        if (typeof tauriSep === 'function') {
          sep = await tauriSep();
        }

      } else if (typeof navigator !== 'undefined' && navigator.userAgent.toLowerCase().includes('win')) {
        sep = '\\';
      }
    } catch {
      const isWin = typeof navigator !== 'undefined' && (navigator.userAgent.toLowerCase().includes('win') || (navigator as any).userAgentData?.platform?.toLowerCase?.().includes('win'));
      sep = isWin ? '\\' : '/';
    }

    const rootFolderName = dirPath.split(/[/\\]/).filter(Boolean).pop() || dirPath;
    if (onProgress) {
      onProgress(0, rootFolderName);
    }

    const ignoredFolderNames = [
      // Dependency / Build / Dev folders
      'node_modules',
      '.git',
      '.cache',
      '.npm',
      '.vscode',
      '.cargo',
      '.idea',
      '.settings',
      '.gradle',
      'dist',
      'build',
      'out',
      'target',
      'vendor',
      'bower_components',
      'bin',
      'obj',

      // System / OS folders (Windows & Unix system directories)
      'appdata',
      'application data',
      'system32',
      'windows',
      'temp',
      'tmp',
      'program files',
      'program files (x86)',
      'programdata',
      'msocache',
      'recovery',
      'system volume information',
      '$recycle.bin',
      'recycle.bin',
      'system',
      'private',
      'usr',
      'sbin',
      'etc',
      'var',
      'dev',
      'cores',
      'opt',

      // Cloud / Online-only Storage (can cause long hangs or empty on-demand files)
      'onedrive',
      'dropbox',
      'google drive',
      'googledrive',
      'icloud',
      'icloud drive',
      'iclouddrive',
      'box',
      'creative cloud',
      'creativecloud',
      'nextcloud',
      'owncloud',
      'skydrive'
    ];

    // Do not await logToFile() for every directory/file here. Serial disk I/O
    // can make large-library scans appear frozen and delay UI progress.
    let lastProgressTime = 0;

    async function traverse(currentPath: string) {
      try {
        const folderName = currentPath.split(/[/\\]/).filter(Boolean).pop() || currentPath;
        const now = Date.now();
        if (onProgress && (now - lastProgressTime > 60)) {
          lastProgressTime = now;
          onProgress(audioPaths.length, folderName);
        }

        const entries = await readDir(currentPath);
        for (const entry of entries) {
          const fullPath = currentPath.endsWith(sep) ? `${currentPath}${entry.name}` : `${currentPath}${sep}${entry.name}`;
          if (entry.isDirectory) {
            const nameLower = entry.name.toLowerCase();
            const shouldIgnore = 
              entry.name.startsWith('.') || 
              ignoredFolderNames.includes(nameLower);
            
            if (shouldIgnore) {
              continue;
            }

            try {
              await traverse(fullPath);
            } catch (innerErr: any) {
              console.warn(`Skipping subdirectory due to read error: ${fullPath}`, innerErr);
            }
          } else if (entry.isFile) {
            const ext = entry.name.split('.').pop()?.toLowerCase();
            if (ext && audioExtensions.includes(ext)) {
              audioPaths.push(fullPath);
              const nowFile = Date.now();
              if (onProgress && (nowFile - lastProgressTime > 40)) {
                lastProgressTime = nowFile;
                onProgress(audioPaths.length, folderName);
              }
            }
          }
        }
      } catch (err: any) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await logToFile(`Failed to read directory: ${currentPath} - ${errMsg}`);
        console.warn(`Failed to read directory: ${currentPath}`, err);
      }
    }

    await traverse(dirPath);
    await logToFile(`--- Directory scan complete. Scanned ${audioPaths.length} audio file(s) ---`);
    if (onProgress) onProgress(audioPaths.length, rootFolderName);
    return audioPaths;
  } catch (e: any) {
    const errMsg = e instanceof Error ? e.message : String(e);
    await logToFile(`Tauri scanTauriDirectory failed overall: ${errMsg}`);
    console.error('Tauri scanTauriDirectory failed:', e);

    // On macOS, detect Permission Denied (EACCES/EPERM/operation not permitted) and inform user
    if (platformInfo.isMacOS) {
      const isPermDenied = /permission|operation not permitted|denied|eacces|eperm/i.test(errMsg);
      if (isPermDenied && typeof window !== 'undefined') {
        alert(
          'ClassiTunes does not currently have permission to access this folder.\n\n' +
          'Please select the folder again or grant ClassiTunes permission in:\n' +
          'System Settings → Privacy & Security → Files and Folders.'
        );
      }
    }

    return [];
  }
}

export async function convertPathsToFiles(paths: string[]): Promise<File[]> {
  try {
    await logToFile(`Converting ${paths.length} file path(s) into File objects...`);
    const { convertFileSrc } = await import('@tauri-apps/api/core');
    const files: File[] = [];

    for (const path of paths) {
      try {
        const assetUrl = convertFileSrc(path);
        const res = await fetch(assetUrl);
        const blob = await res.blob();
        const filename = path.split(/[/\\]/).pop() || 'imported_song.mp3';
        const file = new File([blob], filename, { type: blob.type || 'audio/mpeg' });
        
        Object.defineProperty(file, 'path', {
          value: path,
          writable: true,
          configurable: true,
          enumerable: true
        });

        files.push(file);
      } catch (err: any) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await logToFile(`Failed to convert path to File: ${path} - ${errMsg}`);
        console.error('Failed to convert path to File:', path, err);
      }
    }
    await logToFile(`Converted ${files.length} of ${paths.length} file path(s) successfully.`);
    return files;
  } catch (e: any) {
    const errMsg = e instanceof Error ? e.message : String(e);
    await logToFile(`convertPathsToFiles failed overall: ${errMsg}`);
    console.error('convertPathsToFiles failed:', e);
    return [];
  }
}

export interface BatchFileStat {
  path: string;
  exists: boolean;
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  mtimeMs?: number | null;
}

export async function statMusicFilesWindows(paths: string[]): Promise<BatchFileStat[]> {
  if (paths.length === 0) return [];
  if (isWindowsTauri) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<BatchFileStat[]>('stat_music_files_windows', { paths });
    } catch (e) {
      console.warn('Native stat_music_files_windows failed, falling back to batchStatFiles:', e);
    }
  }
  return batchStatFiles(paths);
}

export async function batchStatFiles(paths: string[]): Promise<BatchFileStat[]> {
  if (paths.length === 0) return [];
  const isTauri = typeof window !== 'undefined' && !!((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI_METADATA__);
  if (isTauri) {
    if (isWindowsTauri) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<BatchFileStat[]>('stat_music_files_windows', { paths });
      } catch (e) {
        console.warn('stat_music_files_windows failed, falling back to batch_stat_files:', e);
      }
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<BatchFileStat[]>('batch_stat_files', { paths });
    } catch (e) {
      console.warn('Native batch_stat_files failed, falling back to plugin-fs stat:', e);
    }
  }

  // Graceful fallback for non-Tauri or command failure
  try {
    const { stat } = await import('@tauri-apps/plugin-fs');
    const results: BatchFileStat[] = [];
    for (const p of paths) {
      try {
        const s = await stat(p);
        results.push({
          path: p,
          exists: true,
          isFile: s.isFile,
          isDirectory: s.isDirectory,
          size: s.size,
          mtimeMs: s.mtime ? new Date(s.mtime).getTime() : null,
        });
      } catch {
        results.push({
          path: p,
          exists: false,
          isFile: false,
          isDirectory: false,
          size: 0,
          mtimeMs: null as number | null,
        });
      }
    }
    return results;
  } catch (err) {
    console.error('Failed to stat files in fallback:', err);
    return paths.map(p => ({
      path: p,
      exists: false,
      isFile: false,
      isDirectory: false,
      size: 0,
      mtimeMs: null as number | null,
    }));
  }
}

export async function processDroppedPaths(
  paths: string[],
  onProgress?: (count: number, currentFolder?: string) => void
): Promise<string[]> {
  try {
    const allFilePaths: string[] = [];
    const audioExtensions = ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'wma', 'aiff', 'alac'];

    const statResults = await batchStatFiles(paths);

    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      const info = statResults[i];

      if (info && info.isDirectory) {
        const scannedPaths = await scanTauriDirectory(path, (count, folder) => {
          if (onProgress) {
            onProgress(allFilePaths.length + count, folder);
          }
        });
        allFilePaths.push(...scannedPaths);
      } else if (info && info.isFile) {
        const ext = path.split('.').pop()?.toLowerCase();
        if (ext && audioExtensions.includes(ext)) {
          allFilePaths.push(path);
          if (onProgress) {
            onProgress(allFilePaths.length);
          }
        }
      } else {
        // Fallback: if stat failed or could not determine, check audio extension
        const ext = path.split('.').pop()?.toLowerCase();
        if (ext && audioExtensions.includes(ext)) {
          allFilePaths.push(path);
          if (onProgress) {
            onProgress(allFilePaths.length);
          }
        }
      }
    }

    return allFilePaths;
  } catch (e) {
    console.error('processDroppedPaths failed:', e);
    return [];
  }
}

export async function openExternalUrl(url: string): Promise<boolean> {
  if (typeof window === 'undefined') return false;

  if (isTauri()) {
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener');
      await openUrl(url);
      return true;
    } catch (e) {
      console.warn('Tauri openUrl notice:', e);
    }
  }

  window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}



/**
 * Copy a Tauri-imported audio file into Artist/Album and name it <Title> - <Artist>.
 * The source file is never moved or deleted.
 */
export async function organizeTauriMusicFile(
  sourcePath: string, libraryRoot: string, artist: string, album: string, title: string, extensionOrFilename: string
): Promise<string> {
  if (!sourcePath || !libraryRoot) throw new Error('A source file and default music path are required.');
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<string>('organize_music_file', { sourcePath, libraryRoot, artist, album, title, extensionOrFilename });
}

export async function relocateTauriMusicFile(
  sourcePath: string,
  libraryRoot: string,
  artist: string,
  album: string,
  title: string,
): Promise<string> {
  if (!sourcePath || !libraryRoot || !isTauri()) return sourcePath;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<string>('relocate_organized_music_file', {
    sourcePath,
    libraryRoot,
    artist,
    album,
    title,
  });
}

export async function deleteTauriFile(filePath: string): Promise<boolean> {
  if (!filePath || !isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const deleted = await invoke<number>('delete_files_batch', { filePaths: [filePath] });
    return deleted > 0;
  } catch (error) {
    console.warn('Trash delete failed, falling back to direct remove:', error);
    try {
      const { remove } = await import('@tauri-apps/plugin-fs');
      await remove(filePath);
      return true;
    } catch (fallbackErr) {
      console.error('Could not delete physical music file:', fallbackErr);
      return false;
    }
  }
}

export async function deleteTauriFilesBatch(filePaths: string[]): Promise<number> {
  if (!filePaths || filePaths.length === 0 || !isTauri()) return 0;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<number>('delete_files_batch', { filePaths });
  } catch (error) {
    console.error('deleteTauriFilesBatch failed, falling back to serial remove:', error);
    let count = 0;
    for (const fp of filePaths) {
      if (await deleteTauriFile(fp)) count++;
    }
    return count;
  }
}

export async function writeTauriMusicMetadata(filePath: string, tags: Record<string, unknown>): Promise<boolean> {
  if (!filePath || !isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return !!(await invoke('write_music_metadata', { filePath, tags }));
  } catch (error) {
    console.error('Could not write music metadata:', error);
    throw error;
  }
}

export async function readTauriMusicMetadata(filePath: string): Promise<any | null> {
  if (!filePath || !isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke('read_music_metadata', { filePath });
  } catch (error) {
    console.warn(`Native metadata reading failed for ${filePath}:`, error);
    return null;
  }
}

export async function readTauriMusicMetadataBatch(filePaths: string[]): Promise<Record<string, any>> {
  if (!filePaths || filePaths.length === 0 || !isTauri()) return {};
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const results = await invoke<Array<{ path: string; metadata: any | null }>>('read_music_metadata_batch', { filePaths });
    const map: Record<string, any> = {};
    if (Array.isArray(results)) {
      for (const item of results) {
        if (item.metadata) {
          map[item.path] = item.metadata;
        }
      }
    }
    return map;
  } catch (error) {
    console.warn('Native batch metadata reading failed:', error);
    return {};
  }
}

// Backwards-compatible alias for callers that only handle ID3 files.
export const writeTauriId3Tags = writeTauriMusicMetadata;

/**
 * Synchronously convert a local filesystem path returned by Rust (e.g. cached artwork path) into a Tauri asset:// URL.
 * Leaves existing data:, blob:, http:, https:, and asset: URLs untouched.
 */
export function resolveNativeCoverUrlSync(coverUrl?: string | null): string | undefined {
  if (!coverUrl) return undefined;
  const trimmed = coverUrl.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('http:') ||
    trimmed.startsWith('https:') ||
    trimmed.startsWith('asset:') ||
    trimmed.startsWith('file:') ||
    (trimmed.startsWith('/') && !isTauri())
  ) {
    return trimmed;
  }
  if (isTauri()) {
    try {
      const fn = (window as any).__TAURI_INTERNALS__?.convertFileSrc || (window as any).__TAURI__?.core?.convertFileSrc;
      if (typeof fn === 'function') {
        return fn(trimmed);
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Convert a local filesystem path returned by Rust (e.g. cached artwork path) into a Tauri asset:// URL.
 * Leaves existing data:, blob:, http:, https:, and asset: URLs untouched.
 */
export async function resolveNativeCoverUrl(coverUrl?: string | null): Promise<string | undefined> {
  if (!coverUrl) return undefined;
  const syncResolved = resolveNativeCoverUrlSync(coverUrl);
  if (
    syncResolved &&
    (syncResolved.startsWith('data:') ||
      syncResolved.startsWith('blob:') ||
      syncResolved.startsWith('http:') ||
      syncResolved.startsWith('https:') ||
      syncResolved.startsWith('asset:') ||
      syncResolved.startsWith('file:') ||
      (syncResolved.startsWith('/') && !isTauri()))
  ) {
    return syncResolved;
  }
  const trimmed = coverUrl.trim();
  if (isTauri()) {
    try {
      const { convertFileSrc } = await import('@tauri-apps/api/core');
      return convertFileSrc(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export async function dbGetAllTracks(): Promise<any[] | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<any[]>('db_get_all_tracks');
  } catch (e) {
    console.warn('db_get_all_tracks failed:', e);
    return null;
  }
}

export async function dbGetTrackLyrics(trackId: string): Promise<string | null> {
  if (!isTauri() || !trackId) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string | null>('db_get_track_lyrics', { trackId });
  } catch (e) {
    console.warn('db_get_track_lyrics failed:', e);
    return null;
  }
}

export async function dbSaveTracksBatch(tracks: any[]): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_save_tracks_batch', { tracks });
  } catch (e) {
    console.warn('db_save_tracks_batch failed:', e);
    return false;
  }
}

export async function dbUpsertTracksBatch(tracks: any[]): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_upsert_tracks_batch', { tracks });
  } catch (e) {
    console.warn('db_upsert_tracks_batch failed:', e);
    return false;
  }
}

export async function dbUpdateTrackPlayback(
  trackId: string,
  playCount: number,
  lastPlayed?: string | null
): Promise<boolean> {
  if (!isTauri() || !trackId) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_update_track_playback', {
      trackId,
      playCount,
      lastPlayed: lastPlayed ?? null,
    });
  } catch (e) {
    console.warn('db_update_track_playback failed:', e);
    return false;
  }
}

export async function dbUpdateTrackRating(trackId: string, rating: number): Promise<boolean> {
  if (!isTauri() || !trackId) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_update_track_rating', { trackId, rating });
  } catch (e) {
    console.warn('db_update_track_rating failed:', e);
    return false;
  }
}

export async function dbUpdateTrackCover(trackId: string, coverUrl: string): Promise<boolean> {
  if (!isTauri() || !trackId || !coverUrl) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_update_track_cover', { trackId, coverUrl });
  } catch (e) {
    console.warn('db_update_track_cover failed:', e);
    return false;
  }
}

export async function dbUpdateTrackDuration(trackId: string, duration: number): Promise<boolean> {
  if (!isTauri() || !trackId || duration <= 0) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_update_track_duration', { trackId, duration });
  } catch (e) {
    console.warn('db_update_track_duration failed:', e);
    return false;
  }
}

export async function dbUpdateTracksDurationBatch(updates: Array<[string, number]>): Promise<number> {
  if (!isTauri() || !updates || updates.length === 0) return 0;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<number>('db_update_tracks_duration_batch', { updates });
  } catch (e) {
    console.warn('db_update_tracks_duration_batch failed:', e);
    return 0;
  }
}

export async function dbCompactJournal(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_compact_journal');
  } catch (e) {
    console.warn('db_compact_journal failed:', e);
    return false;
  }
}

export async function dbDeleteTracks(trackIds: string[]): Promise<boolean> {
  if (!isTauri() || trackIds.length === 0) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_delete_tracks', { trackIds });
  } catch (e) {
    console.warn('db_delete_tracks failed:', e);
    return false;
  }
}

export async function dbClearAll(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('db_clear_all');
  } catch (e) {
    console.warn('db_clear_all failed:', e);
    return false;
  }
}

export async function updateTaskbarThumbnailToolbar(isPlaying: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('update_taskbar_thumbnail_toolbar', { isPlaying });
  } catch (e) {
    // Silently ignore if not supported or not Windows
  }
}

export type DeviceCategory = 'ipod' | 'iphone' | 'android' | 'mp3Player' | 'usbDevice';

export interface Mp3Device {
  id: string;
  name: string;
  mountPoint: string;
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  filesystem: string;
  category: DeviceCategory;
  isIpod: boolean;
  isAudioPlayer: boolean;
  modelDescription?: string;
}

export interface DeviceTrackItem {
  fileName: string;
  relativePath: string;
  fullPath: string;
  sizeBytes: number;
  format: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
  trackNumber?: number;
  durationSecs?: number;
  coverUrl?: string;
  bitrate?: number;
  sampleRate?: number;
}

export interface SyncTrackItem {
  id: string;
  filePath: string;
  title?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  genre?: string;
  trackNumber?: number;
  year?: number;
  coverUrl?: string;
  lyrics?: string;
  comments?: string;
  duration?: number;
  bitrate?: number;
}

export interface DeviceSyncPayload {
  mountPoint: string;
  tracks: SyncTrackItem[];
  namingTemplate?: string;
  syncPlaylists: boolean;
  playlistName?: string;
  playlists?: Array<{ name: string; trackIdentities: string[] }>;
  transcodeEnabled?: boolean;
  transcodeFormat?: string;
  transcodeBitrate?: number;
  transcodeDownmixMono?: boolean;
  transcodeDownsample44k?: boolean;
  scaleArtwork500?: boolean;
  mirrorSync?: boolean;
  iosAppBundleId?: string;
}

export interface IosUsbmuxdStatus {
  available: boolean;
  platform: string;
  warning?: string | null;
}

export interface IosMusicAppInfo {
  bundleId: string;
  name: string;
}

export interface DeviceSyncResult {
  tracksSynced: number;
  tracksSkipped: number;
  tracksUpdated?: number;
  tracksDeleted?: number;
  totalBytesTransferred: number;
  errors: string[];
}

export interface SyncProgressEvent {
  currentIndex: number;
  totalTracks: number;
  currentTitle: string;
  bytesCopied: number;
  totalBytes: number;
  isComplete: boolean;
  syncedTrack?: DeviceTrackItem | null;
}

export async function listConnectedDevices(): Promise<Mp3Device[]> {
  if (!isTauri()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<Mp3Device[]>('list_connected_devices');
  } catch (e) {
    console.warn('list_connected_devices failed:', e);
    return [];
  }
}

export async function checkIosUsbmuxdStatus(): Promise<IosUsbmuxdStatus> {
  if (!isTauri()) return { available: false, platform: 'web', warning: null };
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<IosUsbmuxdStatus>('check_ios_usbmuxd_status');
  } catch (e) {
    return { available: false, platform: 'unknown', warning: String(e) };
  }
}

export async function listIosMusicApps(mountPoint: string): Promise<IosMusicAppInfo[]> {
  if (!isTauri()) return [];
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<IosMusicAppInfo[]>('list_ios_music_apps', { mountPoint });
}

export async function listIosAppContents(mountPoint: string, bundleId: string): Promise<DeviceTrackItem[]> {
  if (!isTauri()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<DeviceTrackItem[]>('list_ios_app_contents', { mountPoint, bundleId });
  } catch (e) {
    console.warn('list_ios_app_contents failed:', e);
    return [];
  }
}

export async function installFfmpeg(): Promise<{ success: boolean; message: string }> {
  if (!isTauri()) return { success: false, message: 'Only available in the desktop app.' };
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const msg = await invoke<string>('install_ffmpeg');
    return { success: true, message: msg };
  } catch (e: any) {
    return { success: false, message: typeof e === 'string' ? e : (e?.message || String(e)) };
  }
}

export async function convertWmaToM4a(filePath: string): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('convert_wma_to_m4a', { filePath });
  } catch (e) {
    console.error('Failed to convert WMA to M4A:', e);
    return null;
  }
}

export async function syncTracksToDevice(payload: DeviceSyncPayload): Promise<DeviceSyncResult | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<DeviceSyncResult>('sync_tracks_to_device', { payload });
  } catch (e) {
    console.error('sync_tracks_to_device failed:', e);
    throw e;
  }
}

export async function cancelDeviceSync(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('cancel_device_sync');
  } catch (e) {
    console.error('cancel_device_sync failed:', e);
    return false;
  }
}

export async function ejectDevice(mountPoint: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('eject_device', { mountPoint });
  } catch (e) {
    console.error('eject_device failed:', e);
    return false;
  }
}

export async function listDeviceContents(mountPoint: string): Promise<DeviceTrackItem[]> {
  if (!isTauri()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<DeviceTrackItem[]>('list_device_contents', { mountPoint });
  } catch (e) {
    console.error('list_device_contents failed:', e);
    return [];
  }
}

export async function deleteDeviceFile(filePath: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('delete_device_file', { filePath });
  } catch (e) {
    console.error('delete_device_file failed:', e);
    return false;
  }
}

// ============================================================================
// Audio CD Playback & Ripping IPC Wrappers
// ============================================================================

export interface AudioCdTrack {
  trackNumber: number;
  startSector: number;
  endSector: number;
  durationSecs: number;
  title: string;
  artist: string;
  aiffPath?: string | null;
}

export interface AudioCdDrive {
  id: string;
  drivePath: string;
  label: string;
  discId: string;
  toc?: string;
  totalDurationSecs: number;
  tracks: AudioCdTrack[];
}

export interface CdLookupTrack {
  trackNumber: number;
  title: string;
  artist: string;
}

export interface CdLookupRelease {
  mbid: string;
  title: string;
  artist: string;
  year?: number | null;
  genre?: string | null;
  coverUrl?: string | null;
  tracks: CdLookupTrack[];
}

export interface ItunesAlbumResult {
  collectionId: number;
  title: string;
  artist: string;
  year?: number | null;
  genre?: string | null;
  trackCount: number;
  artworkUrl?: string | null;
}

export interface CdRipTrackInput {
  trackNumber: number;
  startSector: number;
  endSector: number;
  title: string;
  artist: string;
  aiffPath?: string | null;
}

export interface CdRipPayload {
  drivePath: string;
  discId: string;
  album: string;
  albumArtist: string;
  year?: number | null;
  genre?: string | null;
  coverUrl?: string | null;
  destDir: string;
  format: 'WAV' | 'FLAC' | 'MP3' | 'AAC' | 'OGG';
  bitrateKbps: number;
  ejectAfter: boolean;
  cdTotalTracks?: number;
  tracks: CdRipTrackInput[];
}

export interface CdRipProgressEvent {
  currentIndex: number;
  totalTracks: number;
  trackNumber: number;
  trackTitle: string;
  trackPercent: number;
  phase: 'reading' | 'encoding' | 'tagging' | 'complete' | string;
  isComplete: boolean;
  rippedFilePath?: string | null;
}

export interface CdRipResult {
  rippedFiles: string[];
  errors: string[];
  cancelled: boolean;
}

export async function listAudioCds(): Promise<AudioCdDrive[]> {
  if (!isTauri()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<AudioCdDrive[]>('list_audio_cds');
  } catch (e) {
    console.warn('list_audio_cds failed:', e);
    return [];
  }
}

export async function ejectAudioCd(drivePath: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('eject_audio_cd', { drivePath });
  } catch (e) {
    console.error('eject_audio_cd failed:', e);
    throw e;
  }
}

export async function cancelCdRip(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('cancel_cd_rip');
  } catch (e) {
    console.warn('cancel_cd_rip failed:', e);
    return false;
  }
}

export async function prepareCdTrackForPlayback(
  drivePath: string,
  discId: string,
  trackNumber: number,
  startSector: number,
  endSector: number,
  aiffPath?: string | null,
): Promise<string> {
  if (!isTauri()) throw new Error('Audio CD playback is only available in the desktop app.');
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<string>('prepare_cd_track_for_playback', {
    drivePath,
    discId,
    trackNumber,
    startSector,
    endSector,
    aiffPath: aiffPath ?? null,
  });
}

export async function lookupCdMetadata(
  discId: string,
  toc?: string,
  enrichItunes: boolean = true
): Promise<CdLookupRelease[]> {
  if (!isTauri()) return [];
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<CdLookupRelease[]>('lookup_cd_metadata', {
    discId,
    toc: toc ?? null,
    enrichItunes,
  });
}

export interface SongMetadataMatch {
  source: string;
  title: string;
  artist: string;
  album: string;
  albumArtist?: string | null;
  genre?: string | null;
  year?: number | null;
  trackNumber?: number | null;
  trackTotal?: number | null;
  discNumber?: number | null;
  coverUrl?: string | null;
}

export async function lookupSongMetadata(
  title: string,
  artist: string | undefined,
  album: string | undefined,
  source: 'both' | 'musicbrainz' | 'itunes' = 'both'
): Promise<SongMetadataMatch | null> {
  if (!isTauri()) return null;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<SongMetadataMatch | null>('lookup_song_metadata', {
    title,
    artist: artist ?? null,
    album: album ?? null,
    source,
  });
}

export async function searchItunesAlbums(query: string, trackCount?: number): Promise<ItunesAlbumResult[]> {
  if (!isTauri()) return [];
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<ItunesAlbumResult[]>('search_itunes_albums', {
    query,
    trackCount: trackCount ?? null,
  });
}

export async function fetchItunesAlbumTracks(collectionId: number): Promise<CdLookupRelease> {
  if (!isTauri()) throw new Error('iTunes lookup is only available in the desktop app.');
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<CdLookupRelease>('fetch_itunes_album_tracks', { collectionId });
}

export async function cacheCdCoverImage(imageSource: string): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('cache_cd_cover_image', { imageSource });
  } catch (e) {
    console.warn('cache_cd_cover_image failed:', e);
    return null;
  }
}

export async function ripAudioCd(payload: CdRipPayload): Promise<CdRipResult> {
  if (!isTauri()) throw new Error('Audio CD ripping is only available in the desktop app.');
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<CdRipResult>('rip_audio_cd', { payload });
}

// ============================================================================
// Audio CD & MP3 CD Burning IPC Wrappers
// ============================================================================

export interface CdBurnerDrive {
  id: string;
  devicePath: string;
  name: string;
  mediaPresent: boolean;
  mediaWritable: boolean;
  mediaType: string;
  freeMb: number;
  maxAudioMinutes: number;
}

export interface CdBurnTrackInput {
  filePath: string;
  title: string;
  artist: string;
  durationSecs: number;
}

export interface CdBurnPayload {
  burnerId: string;
  devicePath: string;
  discFormat: 'AUDIO_CD' | 'MP3_CD';
  discTitle: string;
  writeSpeed: number;
  gapSeconds: number;
  ejectAfter: boolean;
  tracks: CdBurnTrackInput[];
}

export interface CdBurnProgressEvent {
  phase: 'preparing' | 'burning' | 'finalizing' | 'complete' | 'error' | string;
  currentIndex: number;
  totalTracks: number;
  currentTitle: string;
  percent: number;
  message: string;
  isComplete: boolean;
}

export interface CdBurnResult {
  success: boolean;
  cancelled: boolean;
  burnedTracks: number;
  error?: string | null;
}

export async function listCdBurners(): Promise<CdBurnerDrive[]> {
  if (!isTauri()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<CdBurnerDrive[]>('list_cd_burners');
  } catch (e) {
    console.warn('list_cd_burners failed:', e);
    return [];
  }
}

export async function cancelCdBurn(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('cancel_cd_burn');
  } catch {
    return false;
  }
}

export async function burnPlaylistToCd(payload: CdBurnPayload): Promise<CdBurnResult> {
  if (!isTauri()) throw new Error('CD burning is only available in the desktop app.');
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<CdBurnResult>('burn_playlist_to_cd', { payload });
}




