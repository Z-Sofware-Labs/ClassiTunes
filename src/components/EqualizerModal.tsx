import React, { useState } from 'react';
import { X } from 'lucide-react';
import { platformInfo } from '../utils/platform';
import { EqualizerBands, EQPreset } from '../types';
import { EQ_PRESETS, audioEngine } from '../services/audioEngine';

const LS_EQ_STATE = 'classitunes_eq_state';

export interface SavedEqState {
  isEnabled: boolean;
  selectedPreset: EQPreset;
  bands: EqualizerBands;
}

export function loadSavedEqState(): SavedEqState {
  try {
    const raw = localStorage.getItem(LS_EQ_STATE);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const preset: EQPreset =
          typeof parsed.selectedPreset === 'string' && parsed.selectedPreset in EQ_PRESETS
            ? (parsed.selectedPreset as EQPreset)
            : 'Flat';
        const base = EQ_PRESETS[preset] || EQ_PRESETS['Flat'];
        const b = parsed.bands && typeof parsed.bands === 'object' ? parsed.bands : {};
        const bands: EqualizerBands = {
          b32: typeof b.b32 === 'number' ? b.b32 : base.b32,
          b64: typeof b.b64 === 'number' ? b.b64 : base.b64,
          b125: typeof b.b125 === 'number' ? b.b125 : base.b125,
          b250: typeof b.b250 === 'number' ? b.b250 : base.b250,
          b500: typeof b.b500 === 'number' ? b.b500 : base.b500,
          b1k: typeof b.b1k === 'number' ? b.b1k : base.b1k,
          b2k: typeof b.b2k === 'number' ? b.b2k : base.b2k,
          b4k: typeof b.b4k === 'number' ? b.b4k : base.b4k,
          b8k: typeof b.b8k === 'number' ? b.b8k : base.b8k,
          b16k: typeof b.b16k === 'number' ? b.b16k : base.b16k,
        };
        return {
          isEnabled: Boolean(parsed.isEnabled),
          selectedPreset: preset,
          bands,
        };
      }
    }
  } catch {}
  return {
    isEnabled: false,
    selectedPreset: 'Flat',
    bands: { ...EQ_PRESETS['Flat'] },
  };
}

function saveEqState(state: SavedEqState): void {
  try {
    localStorage.setItem(LS_EQ_STATE, JSON.stringify(state));
  } catch {}
}

interface EqualizerModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const EqualizerModal: React.FC<EqualizerModalProps> = ({ isOpen, onClose }) => {
  const initialEq = loadSavedEqState();
  const [isEnabled, setIsEnabled] = useState<boolean>(initialEq.isEnabled);
  const [selectedPreset, setSelectedPreset] = useState<EQPreset>(initialEq.selectedPreset);
  const [bands, setBands] = useState<EqualizerBands>(initialEq.bands);

  if (!isOpen) return null;

  const handlePresetChange = (preset: EQPreset) => {
    setSelectedPreset(preset);
    const newBands = { ...EQ_PRESETS[preset] };
    setBands(newBands);
    saveEqState({ isEnabled, selectedPreset: preset, bands: newBands });
    if (isEnabled) {
      audioEngine.setEQPreset(newBands);
    }
  };

  const handleBandChange = (freqKey: keyof EqualizerBands, value: number) => {
    const updated = { ...bands, [freqKey]: value };
    setBands(updated);
    saveEqState({ isEnabled, selectedPreset, bands: updated });
    if (isEnabled) {
      audioEngine.setEQPreset(updated);
    }
  };

  const handleToggleEnable = () => {
    const nextState = !isEnabled;
    setIsEnabled(nextState);
    saveEqState({ isEnabled: nextState, selectedPreset, bands });
    if (nextState) {
      audioEngine.setEQPreset(bands);
    } else {
      audioEngine.setEQPreset(EQ_PRESETS['Flat']);
    }
  };

  const bandKeys: { key: keyof EqualizerBands; label: string }[] = [
    { key: 'b32', label: '32' },
    { key: 'b64', label: '64' },
    { key: 'b125', label: '125' },
    { key: 'b250', label: '250' },
    { key: 'b500', label: '500' },
    { key: 'b1k', label: '1K' },
    { key: 'b2k', label: '2K' },
    { key: 'b4k', label: '4K' },
    { key: 'b8k', label: '8K' },
    { key: 'b16k', label: '16K' },
  ];

  const isMac = platformInfo.isMacOS;
  const centerTitle = platformInfo.isMacOS || platformInfo.isLinux;

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4 animate-in fade-in duration-150">
      {/* Dark Theme Metallic Window Box */}
      <div className="w-full max-w-lg max-h-[90vh] bg-[#1c1c1c] rounded-xl shadow-2xl border border-[#333] select-none text-gray-200 overflow-hidden flex flex-col">
        {/* Window Header */}
        <div className={`bg-[#242424] px-4 py-2.5 border-b border-[#333] ${centerTitle ? 'grid grid-cols-[1fr_auto_1fr]' : 'flex justify-between'} items-center shadow-sm`}>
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
          <div className={`flex items-center gap-2 ${centerTitle ? 'justify-center' : ''}`}>
            <span className="text-xs font-bold font-sans text-gray-200">Equalizer</span>
          </div>
          <div className="flex items-center justify-end">
            {!isMac && (
              <button
                type="button"
                onClick={onClose}
                className="p-1 rounded text-gray-400 hover:text-white hover:bg-white/10 transition-colors"
                title="Close"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* EQ Body */}
        <div className="p-4 flex flex-col gap-4 overflow-y-auto custom-scrollbar flex-1">
          {/* Top Controls: On/Off Checkbox + Preset Dropdown */}
          <div className="flex items-center justify-between bg-[#141414] p-3 rounded-lg border border-[#2b2b2b]">
            <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-gray-200">
              <input
                type="checkbox"
                checked={isEnabled}
                onChange={handleToggleEnable}
                className="w-4 h-4 rounded text-indigo-500 focus:ring-indigo-500 cursor-pointer accent-indigo-500"
              />
              <span>On</span>
            </label>

            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-gray-400">Preset:</span>
              <select
                value={selectedPreset}
                onChange={(e) => handlePresetChange(e.target.value as EQPreset)}
                disabled={!isEnabled}
                className="bg-[#262626] border border-[#3d3d3d] rounded-md px-2.5 py-1 text-xs font-medium text-gray-200 shadow-sm focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-50"
              >
                {Object.keys(EQ_PRESETS).map((p) => (
                  <option key={p} value={p} className="bg-[#262626] text-gray-200">
                    {p}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 10-Band Vertical Slider Graphic Spectrum */}
          <div className={`bg-[#121212] rounded-lg p-4 border border-[#2b2b2b] shadow-inner flex justify-between items-center overflow-x-auto custom-scrollbar ${
            isEnabled ? 'opacity-100' : 'opacity-40 pointer-events-none'
          }`}>
            <div className="flex flex-col justify-between text-[9px] font-mono text-indigo-400 h-36 pr-2 border-r border-[#222] shrink-0">
              <span>+12dB</span>
              <span>0dB</span>
              <span>-12dB</span>
            </div>

            <div className="flex-1 flex justify-around items-center pl-2 min-w-[420px]">
              {bandKeys.map(({ key, label }) => (
                <div key={key} className="flex flex-col items-center gap-2 h-36">
                  <span className="text-[10px] font-mono text-indigo-300 font-semibold">
                    {bands[key] > 0 ? `+${bands[key]}` : bands[key]}
                  </span>
                  
                  <div className="flex-1 relative flex items-center">
                    <input
                      type="range"
                      min="-12"
                      max="12"
                      step="0.5"
                      value={bands[key]}
                      onChange={(e) => handleBandChange(key, parseFloat(e.target.value))}
                      className="h-24 w-1.5 appearance-none bg-[#1f1f1f] border border-[#333] rounded cursor-pointer accent-indigo-500 [writing-mode:vertical-lr] [direction:rtl]"
                    />
                  </div>

                  <span className="text-[10px] font-mono text-gray-400">
                    {label}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="p-3 border-t border-[#333] bg-[#161616] flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md text-xs font-bold shadow-md transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
