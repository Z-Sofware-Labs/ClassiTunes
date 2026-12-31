import React, { useState, useEffect, useRef } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { AlbumSortField, ThemePreference, ViewMode } from '../types';
import { platformInfo } from '../utils/platform';

export interface MenuBarProps {
  theme: 'dark' | 'light';
  /** When embedded inside the dark titlebar strip (iTunes 6 single-plane style) */
  embedded?: boolean;
  // File
  onNewPlaylist: () => void;
  onNewSmartPlaylist: () => void;
  onNewPlaylistFolder: () => void;
  onAddFiles: () => void;
  onAddFolder: () => void;
  onImportPlaylistM3u: () => void;
  canExportPlaylistM3u: boolean;
  onExportPlaylistM3u: () => void;
  canExportCsv: boolean;
  onExportCsv: () => void;
  canRefreshLibrary: boolean;
  onRefreshLibrary: () => void;
  onResetLibrary: () => void;
  canRevealSelectedTrack: boolean;
  onRevealSelectedTrack: () => void;
  canLookupCdInfo?: boolean;
  onLookupCdInfo?: () => void;
  canBurnPlaylist?: boolean;
  onBurnPlaylist?: () => void;
  canEjectDevice: boolean;
  onEjectDevice: () => void;
  onExitApp: () => void;
  // Edit
  hasSelection: boolean;
  onGetInfo: () => void;
  canGetSongInfo?: boolean;
  onGetSongInfo?: () => void;
  onSelectAll: () => void;
  onSelectNone: () => void;
  onDeleteSelected: () => void;
  canToggleCheckAll: boolean;
  onToggleCheckAll: () => void;
  onOpenOptions: () => void;
  // View
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  canCustomizeColumns?: boolean;
  onCustomizeColumns?: () => void;
  isAlbumGrouped: boolean;
  onToggleAlbumGrouped: (grouped: boolean) => void;
  albumSortField: AlbumSortField;
  onAlbumSortChange: (field: AlbumSortField) => void;
  duplicateViewMode: 'off' | 'duplicates' | 'exact';
  onDuplicateViewModeChange: (mode: 'off' | 'duplicates' | 'exact') => void;
  themePreference: ThemePreference;
  onThemePreferenceChange: (pref: ThemePreference) => void;
  // Controls
  isPlaying: boolean;
  onTogglePlay: () => void;
  onStopPlayback: () => void;
  onPrevTrack: () => void;
  onNextTrack: () => void;
  volume: number;
  onVolumeUp: () => void;
  onVolumeDown: () => void;
  onToggleMute: () => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  isShuffle: boolean;
  onToggleShuffle: () => void;
  repeatMode: 'off' | 'all' | 'one';
  onSetRepeatMode: (mode: 'off' | 'all' | 'one') => void;
  audioNormalization: boolean;
  onToggleAudioNormalization: () => void;
  audioGainEnabled: boolean;
  onToggleAudioGain: () => void;
  // Window
  onMinimize: () => void;
  onMaximize: () => void;
  onToggleMiniPlayer: () => void;
  onOpenEQ: () => void;
  onOpenVisualizer: () => void;
  // Help
  onCheckForUpdates: () => void;
  onOpenLogDirectory: () => void;
  onOpenAbout: () => void;
}

type MenuItemDef =
  | { type: 'separator' }
  | {
      type: 'action';
      label: string;
      shortcut?: string;
      checked?: boolean;
      disabled?: boolean;
      danger?: boolean;
      onClick: () => void;
    }
  | {
      type: 'submenu';
      label: string;
      disabled?: boolean;
      items: MenuItemDef[];
    };

type MenuKey = 'file' | 'edit' | 'view' | 'controls' | 'window' | 'help';

const MenuBarComponent: React.FC<MenuBarProps> = (props) => {
  const { theme, embedded = false } = props;
  const isLight = theme === 'light';
  const mod = platformInfo.isMacOS ? '⌘' : 'Ctrl+';

  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null);
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
        setOpenSubmenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
        setOpenSubmenu(null);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenu]);

  const closeAll = () => {
    setOpenMenu(null);
    setOpenSubmenu(null);
  };

  const runAction = (fn: () => void, disabled?: boolean) => {
    if (disabled) return;
    closeAll();
    fn();
  };

  const menus: Array<{ key: MenuKey; label: string; items: MenuItemDef[] }> = [
    {
      key: 'file',
      label: 'File',
      items: [
        { type: 'action', label: 'New Playlist', shortcut: `${mod}N`, onClick: props.onNewPlaylist },
        { type: 'action', label: 'New Smart Playlist…', onClick: props.onNewSmartPlaylist },
        { type: 'action', label: 'New Playlist Folder', onClick: props.onNewPlaylistFolder },
        { type: 'separator' },
        { type: 'action', label: 'Add Files to Library…', onClick: props.onAddFiles },
        { type: 'action', label: 'Add Folder to Library…', onClick: props.onAddFolder },
        { type: 'separator' },
        { type: 'action', label: 'Import Playlist… (.m3u8)', onClick: props.onImportPlaylistM3u },
        {
          type: 'action',
          label: 'Export Playlist… (.m3u8)',
          disabled: !props.canExportPlaylistM3u,
          onClick: props.onExportPlaylistM3u,
        },
        {
          type: 'action',
          label: 'Export View as CSV…',
          disabled: !props.canExportCsv,
          onClick: props.onExportCsv,
        },
        { type: 'separator' },
        {
          type: 'action',
          label: 'Refresh Library Folder',
          disabled: !props.canRefreshLibrary,
          onClick: props.onRefreshLibrary,
        },
        { type: 'action', label: 'Reset Library…', danger: true, onClick: props.onResetLibrary },
        { type: 'separator' },
        {
          type: 'action',
          label: platformInfo.isMacOS
            ? 'Reveal in Finder'
            : platformInfo.isLinux
              ? 'Show in File Manager'
              : 'Show in File Explorer',
          disabled: !props.canRevealSelectedTrack,
          onClick: props.onRevealSelectedTrack,
        },
        {
          type: 'action',
          label: 'Burn Playlist to Disc…',
          disabled: !props.canBurnPlaylist,
          onClick: () => props.onBurnPlaylist?.(),
        },
        {
          type: 'action',
          label: 'Get CD Track Names',
          disabled: !props.canLookupCdInfo,
          onClick: () => props.onLookupCdInfo?.(),
        },
        {
          type: 'action',
          label: 'Eject Connected Device',
          disabled: !props.canEjectDevice,
          onClick: props.onEjectDevice,
        },
        { type: 'separator' },
        { type: 'action', label: platformInfo.isMacOS ? 'Quit ClassiTunes' : 'Exit', onClick: props.onExitApp },
      ],
    },
    {
      key: 'edit',
      label: 'Edit',
      items: [
        {
          type: 'action',
          label: 'Get Info',
          shortcut: `${mod}I`,
          disabled: !props.hasSelection,
          onClick: props.onGetInfo,
        },
        {
          type: 'action',
          label: 'Get Song Info…',
          disabled: !props.canGetSongInfo,
          onClick: () => props.onGetSongInfo?.(),
        },
        { type: 'separator' },
        { type: 'action', label: 'Select All', shortcut: `${mod}A`, onClick: props.onSelectAll },
        { type: 'action', label: 'Select None', disabled: !props.hasSelection, onClick: props.onSelectNone },
        {
          type: 'action',
          label: 'Remove / Delete Selected',
          shortcut: 'Del',
          disabled: !props.hasSelection,
          danger: true,
          onClick: props.onDeleteSelected,
        },
        { type: 'separator' },
        {
          type: 'action',
          label: 'Toggle Check All',
          disabled: !props.canToggleCheckAll,
          onClick: props.onToggleCheckAll,
        },
        { type: 'separator' },
        {
          type: 'action',
          label: platformInfo.isMacOS ? 'Preferences…' : 'Options…',
          shortcut: `${mod},`,
          onClick: props.onOpenOptions,
        },
      ],
    },
    {
      key: 'view',
      label: 'View',
      items: [
        {
          type: 'action',
          label: 'As Songs (List View)',
          checked: props.viewMode === 'list',
          onClick: () => props.onViewModeChange('list'),
        },
        {
          type: 'action',
          label: 'As Albums (Grid View)',
          checked: props.viewMode === 'grid',
          onClick: () => props.onViewModeChange('grid'),
        },
        {
          type: 'action',
          label: 'Customize Columns…',
          disabled: props.canCustomizeColumns === false,
          onClick: () => props.onCustomizeColumns?.(),
        },
        { type: 'separator' },
        {
          type: 'action',
          label: 'Switch to Mini Player',
          shortcut: `${mod}Shift+M`,
          onClick: props.onToggleMiniPlayer,
        },
        { type: 'separator' },
        {
          type: 'action',
          label: 'Show Duplicate Items',
          checked: props.duplicateViewMode === 'duplicates',
          onClick: () =>
            props.onDuplicateViewModeChange(
              props.duplicateViewMode === 'duplicates' ? 'off' : 'duplicates'
            ),
        },
        {
          type: 'action',
          label: 'Show Exact Duplicate Items',
          checked: props.duplicateViewMode === 'exact',
          onClick: () =>
            props.onDuplicateViewModeChange(
              props.duplicateViewMode === 'exact' ? 'off' : 'exact'
            ),
        },
        { type: 'separator' },
        {
          type: 'action',
          label: 'Group Albums',
          checked: props.isAlbumGrouped,
          disabled: props.viewMode !== 'grid',
          onClick: () => props.onToggleAlbumGrouped(!props.isAlbumGrouped),
        },
        {
          type: 'submenu',
          label: 'Sort Albums By',
          disabled: props.viewMode !== 'grid',
          items: [
            {
              type: 'action',
              label: 'Album Title',
              checked: props.albumSortField === 'album',
              onClick: () => props.onAlbumSortChange('album'),
            },
            {
              type: 'action',
              label: 'Artist',
              checked: props.albumSortField === 'artist',
              onClick: () => props.onAlbumSortChange('artist'),
            },
            {
              type: 'action',
              label: 'Year',
              checked: props.albumSortField === 'year',
              onClick: () => props.onAlbumSortChange('year'),
            },
            {
              type: 'action',
              label: 'Genre',
              checked: props.albumSortField === 'genre',
              onClick: () => props.onAlbumSortChange('genre'),
            },
          ],
        },
        { type: 'separator' },
        {
          type: 'submenu',
          label: 'Appearance',
          items: [
            {
              type: 'action',
              label: 'Dark',
              checked: props.themePreference === 'dark',
              onClick: () => props.onThemePreferenceChange('dark'),
            },
            {
              type: 'action',
              label: 'Light',
              checked: props.themePreference === 'light',
              onClick: () => props.onThemePreferenceChange('light'),
            },
            {
              type: 'action',
              label: 'System Default',
              checked: props.themePreference === 'system',
              onClick: () => props.onThemePreferenceChange('system'),
            },
          ],
        },
      ],
    },
    {
      key: 'controls',
      label: 'Controls',
      items: [
        { type: 'action', label: props.isPlaying ? 'Pause' : 'Play', shortcut: 'Space', onClick: props.onTogglePlay },
        { type: 'action', label: 'Stop', onClick: props.onStopPlayback },
        { type: 'action', label: 'Previous Track', onClick: props.onPrevTrack },
        { type: 'action', label: 'Next Track', onClick: props.onNextTrack },
        { type: 'separator' },
        { type: 'action', label: 'Volume Up', onClick: props.onVolumeUp },
        { type: 'action', label: 'Volume Down', onClick: props.onVolumeDown },
        { type: 'action', label: props.volume === 0 ? 'Unmute' : 'Mute', checked: props.volume === 0, onClick: props.onToggleMute },
        {
          type: 'submenu',
          label: 'Playback Speed',
          items: [0.5, 0.75, 1.0, 1.25, 1.5, 2.0].map((rate) => ({
            type: 'action' as const,
            label: rate === 1.0 ? '1.00x (Normal)' : `${rate.toFixed(2)}x`,
            checked: Math.abs(props.playbackRate - rate) < 0.02,
            onClick: () => props.onPlaybackRateChange(rate),
          })),
        },
        { type: 'separator' },
        { type: 'action', label: 'Shuffle', checked: props.isShuffle, onClick: props.onToggleShuffle },
        {
          type: 'submenu',
          label: 'Repeat',
          items: [
            { type: 'action', label: 'Off', checked: props.repeatMode === 'off', onClick: () => props.onSetRepeatMode('off') },
            { type: 'action', label: 'Repeat All', checked: props.repeatMode === 'all', onClick: () => props.onSetRepeatMode('all') },
            { type: 'action', label: 'Repeat One', checked: props.repeatMode === 'one', onClick: () => props.onSetRepeatMode('one') },
          ],
        },
        { type: 'separator' },
        {
          type: 'action',
          label: 'Audio Normalization',
          checked: props.audioNormalization,
          onClick: props.onToggleAudioNormalization,
        },
        {
          type: 'action',
          label: 'Audio Gain',
          checked: props.audioGainEnabled,
          onClick: props.onToggleAudioGain,
        },
      ],
    },
    {
      key: 'window',
      label: 'Window',
      items: [
        { type: 'action', label: 'Minimize', onClick: props.onMinimize },
        { type: 'action', label: 'Maximize / Zoom', onClick: props.onMaximize },
        { type: 'separator' },
        {
          type: 'action',
          label: 'Switch to Mini Player',
          shortcut: `${mod}Shift+M`,
          onClick: props.onToggleMiniPlayer,
        },
        { type: 'separator' },
        { type: 'action', label: '10-Band Equalizer', onClick: props.onOpenEQ },
        { type: 'action', label: 'Fullscreen Visualizer', onClick: props.onOpenVisualizer },
      ],
    },
    {
      key: 'help',
      label: 'Help',
      items: [
        { type: 'action', label: 'Check for Updates…', onClick: props.onCheckForUpdates },
        { type: 'action', label: 'Open Log Directory', onClick: props.onOpenLogDirectory },
        { type: 'separator' },
        { type: 'action', label: 'About ClassiTunes', onClick: props.onOpenAbout },
      ],
    },
  ];

  const renderMenuItems = (items: MenuItemDef[], parentKey: string) =>
    items.map((item, idx) => {
      if (item.type === 'separator') {
        return (
          <div
            key={`${parentKey}-sep-${idx}`}
            className={`my-1 border-t ${isLight ? 'border-gray-200' : 'border-white/10'}`}
          />
        );
      }

      if (item.type === 'submenu') {
        const subKey = `${parentKey}-sub-${item.label}`;
        const isSubOpen = openSubmenu === subKey && !item.disabled;
        return (
          <div
            key={subKey}
            className="relative"
            onMouseEnter={() => {
              if (!item.disabled) setOpenSubmenu(subKey);
            }}
          >
            <button
              type="button"
              disabled={item.disabled}
              className={`w-full px-2.5 py-1 text-left text-[11px] flex items-center justify-between gap-4 ${
                item.disabled
                  ? isLight
                    ? 'text-gray-400 cursor-default'
                    : 'text-gray-500 cursor-default'
                  : isSubOpen
                    ? isLight
                      ? 'bg-blue-600 text-white'
                      : 'bg-blue-600/80 text-white'
                    : isLight
                      ? 'text-gray-800 hover:bg-blue-600 hover:text-white cursor-pointer'
                      : 'text-gray-200 hover:bg-blue-600/80 hover:text-white cursor-pointer'
              }`}
            >
              <span className="flex items-center gap-2">
                <span className="w-3 inline-flex items-center justify-center" />
                <span>{item.label}</span>
              </span>
              <ChevronRight className="w-3 h-3 opacity-75 shrink-0" />
            </button>

            {isSubOpen && (
              <div
                className={`absolute left-full top-0 ml-0.5 min-w-[170px] py-1 rounded-md border shadow-md font-normal z-[70] ${
                  isLight
                    ? 'bg-white border-gray-300 text-gray-800'
                    : 'bg-[#222428] border-[#3c3f46] text-gray-100'
                }`}
              >
                {renderMenuItems(item.items, subKey)}
              </div>
            )}
          </div>
        );
      }

      return (
        <button
          key={`${parentKey}-act-${item.label}`}
          type="button"
          disabled={item.disabled}
          onMouseEnter={() => {
            if (openSubmenu !== null) setOpenSubmenu(null);
          }}
          onMouseDown={(e) => {
            if (e.button !== 0 || item.disabled) return;
            e.preventDefault();
            runAction(item.onClick, item.disabled);
          }}
          className={`w-full px-2.5 py-1 text-left text-[11px] flex items-center justify-between gap-6 ${
            item.disabled
              ? isLight
                ? 'text-gray-400 cursor-default'
                : 'text-gray-500 cursor-default'
              : item.danger
                ? isLight
                  ? 'text-red-600 hover:bg-red-600 hover:text-white cursor-pointer'
                  : 'text-red-400 hover:bg-red-600 hover:text-white cursor-pointer'
                : isLight
                  ? 'text-gray-800 hover:bg-blue-600 hover:text-white cursor-pointer'
                  : 'text-gray-200 hover:bg-blue-600/80 hover:text-white cursor-pointer'
          }`}
        >
          <span className="flex items-center gap-2">
            <span className="w-3 inline-flex items-center justify-center shrink-0">
              {item.checked && <Check className="w-3 h-3" />}
            </span>
            <span className="whitespace-nowrap">{item.label}</span>
          </span>
          {item.shortcut && (
            <span className="text-[10px] opacity-65 font-mono shrink-0">{item.shortcut}</span>
          )}
        </button>
      );
    });

  return (
    <div
      ref={barRef}
      style={embedded ? ({ WebkitAppRegion: 'no-drag' } as React.CSSProperties) : undefined}
      className={
        embedded
          ? 'flex items-center gap-0.5 text-[11px] select-none relative z-[60]'
          : `h-6 px-2 flex items-center gap-0.5 text-[11px] select-none border-b shrink-0 relative z-[60] ${
              isLight
                ? 'bg-gradient-to-b from-[#eceef1] to-[#dfe2e6] border-gray-300 text-gray-800'
                : 'bg-gradient-to-b from-[#25272b] to-[#1e2024] border-white/10 text-gray-200'
            }`
      }
    >
      {menus.map((menu) => {
        const isOpen = openMenu === menu.key;
        return (
          <div key={menu.key} className="relative">
            <button
              type="button"
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                setOpenMenu(isOpen ? null : menu.key);
                setOpenSubmenu(null);
              }}
              onMouseEnter={() => {
                if (openMenu && openMenu !== menu.key) {
                  setOpenMenu(menu.key);
                  setOpenSubmenu(null);
                }
              }}
              className={`px-2 py-0.5 rounded-[3px] font-medium cursor-pointer ${
                isOpen
                  ? isLight && !embedded
                    ? 'bg-blue-600 text-white'
                    : 'bg-blue-600/85 text-white'
                  : embedded
                    ? 'hover:bg-white/15 text-gray-200'
                    : isLight
                      ? 'hover:bg-black/10 text-gray-800'
                      : 'hover:bg-white/10 text-gray-200'
              }`}
            >
              {menu.label}
            </button>

            {isOpen && (
              <div
                className={`absolute left-0 top-full mt-0.5 min-w-[215px] py-1 rounded-md border shadow-md font-normal z-[65] ${
                  isLight
                    ? 'bg-white border-gray-300 text-gray-800'
                    : 'bg-[#222428] border-[#3c3f46] text-gray-100'
                }`}
              >
                {renderMenuItems(menu.items, menu.key)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

export const MenuBar = React.memo(MenuBarComponent);
