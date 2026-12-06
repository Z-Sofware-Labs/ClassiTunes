import React, { useEffect, useRef, useState } from 'react';
import { X, Maximize2, Minimize2, Sparkles, Activity, Radio, Orbit, Sun } from 'lucide-react';
import { audioEngine } from '../services/audioEngine';
import { VisualizerMode } from '../types';

import { platformInfo } from '../utils/platform';

interface VisualizerModalProps {
  isOpen: boolean;
  onClose: () => void;
  trackTitle?: string;
  artistName?: string;
}

export const VisualizerModal: React.FC<VisualizerModalProps> = ({
  isOpen,
  onClose,
  trackTitle = 'Now Playing',
  artistName = 'ClassiTunes Visualizer',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<VisualizerMode>('classic_bars');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const isMac = platformInfo.isMacOS;

  useEffect(() => {
    if (!isOpen) return;

    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Track dimensions via ResizeObserver without querying DOM layout properties every frame
    let canvasW = container.clientWidth || 800;
    let canvasH = container.clientHeight || 500;
    canvas.width = canvasW;
    canvas.height = canvasH;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          canvasW = Math.floor(width);
          canvasH = Math.floor(height);
          canvas.width = canvasW;
          canvas.height = canvasH;
        }
      }
    });
    ro.observe(container);

    let animationFrameId: number;
    let lastRenderTime = 0;

    const bufferLength = 128;
    const dataArray = new Uint8Array(bufferLength);
    const waveformArray = new Uint8Array(bufferLength);

    let hue = 0;

    const render = (currentTime: number) => {
      // Cap rendering frame rate on specific platforms to avoid unnecessary CPU/GPU usage:
      // - Under Linux WebKitGTK: pace to ~30 FPS (>= 32ms) to drastically lower compositing load.
      // - Under macOS: cap to ~60 FPS (>= 16ms) so 120Hz ProMotion MacBook displays don't burn CPU unnecessarily.
      // - Windows: runs at display refresh rate.
      if (document.hidden) {
        animationFrameId = requestAnimationFrame(render);
        return;
      }
      if (platformInfo.isLinux && currentTime - lastRenderTime < 32) {
        animationFrameId = requestAnimationFrame(render);
        return;
      }
      if (platformInfo.isMacOS && currentTime - lastRenderTime < 16) {
        animationFrameId = requestAnimationFrame(render);
        return;
      }
      lastRenderTime = currentTime;

      const width = canvasW;
      const height = canvasH;

      audioEngine.getAnalyserData(dataArray);
      audioEngine.getWaveformData(waveformArray);

      hue = (hue + 0.5) % 360;

      // Dark glossy canvas background
      ctx.fillStyle = 'rgba(5, 8, 15, 0.25)';
      ctx.fillRect(0, 0, width, height);

      if (mode === 'classic_bars') {
        // Classic Spectrum Analyzer Bars:
        // Use a single pre-calculated vertical gradient for the full height instead of 128 allocations per frame
        const barWidth = (width / bufferLength) * 2.2;
        let x = 0;

        const baseGradient = ctx.createLinearGradient(0, height, 0, height * 0.25);
        baseGradient.addColorStop(0, `hsl(${hue % 360}, 100%, 50%)`);
        baseGradient.addColorStop(0.5, `hsl(${(hue + 40) % 360}, 100%, 60%)`);
        baseGradient.addColorStop(1, `#ffffff`);

        ctx.fillStyle = baseGradient;
        for (let i = 0; i < bufferLength; i++) {
          const barHeight = (dataArray[i] / 255) * height * 0.75;
          ctx.fillRect(x, height - barHeight, barWidth - 2, barHeight);

          x += barWidth;
        }

        // Top peak LED dots drawn in one single fill style pass
        ctx.fillStyle = '#ffffff';
        let peakX = 0;
        for (let i = 0; i < bufferLength; i++) {
          const barHeight = (dataArray[i] / 255) * height * 0.75;
          ctx.fillRect(peakX, height - barHeight - 4, barWidth - 2, 2);
          peakX += barWidth;
        }
      } else if (mode === 'laser_wave') {
        // Neon Oscilloscope Sine Wave
        ctx.lineWidth = 3;
        ctx.strokeStyle = `hsl(${hue}, 100%, 65%)`;
        ctx.shadowBlur = 15;
        ctx.shadowColor = `hsl(${hue}, 100%, 50%)`;

        ctx.beginPath();
        const sliceWidth = width / bufferLength;
        let x = 0;

        for (let i = 0; i < bufferLength; i++) {
          const v = waveformArray[i] / 128.0;
          const y = (v * height) / 2;

          if (i === 0) {
            ctx.moveTo(x, y);
          } else {
            ctx.lineTo(x, y);
          }

          x += sliceWidth;
        }

        ctx.lineTo(width, height / 2);
        ctx.stroke();
        ctx.shadowBlur = 0;
      } else if (mode === 'frequency_ring') {
        // Circular Radial Frequency Visualizer
        const centerX = width / 2;
        const centerY = height / 2;
        const radius = Math.min(width, height) * 0.22;

        ctx.save();
        ctx.translate(centerX, centerY);

        for (let i = 0; i < bufferLength; i++) {
          const barHeight = (dataArray[i] / 255) * 120;
          const angle = (i / bufferLength) * Math.PI * 2;

          const x1 = Math.cos(angle) * radius;
          const y1 = Math.sin(angle) * radius;
          const x2 = Math.cos(angle) * (radius + barHeight);
          const y2 = Math.sin(angle) * (radius + barHeight);

          ctx.strokeStyle = `hsl(${(i * 4 + hue) % 360}, 90%, 60%)`;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
        }

        // Central Pulsing Core
        ctx.beginPath();
        const avgFreq = dataArray.reduce((a, b) => a + b, 0) / bufferLength;
        const pulseRadius = radius * (0.8 + (avgFreq / 255) * 0.3);
        ctx.arc(0, 0, pulseRadius, 0, Math.PI * 2);
        ctx.fillStyle = `hsl(${hue}, 80%, 40%)`;
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.restore();
      } else if (mode === 'cosmic_particles') {
        // Cosmic Particles Starfield Burst
        const centerX = width / 2;
        const centerY = height / 2;

        for (let i = 0; i < bufferLength; i += 2) {
          const val = dataArray[i];
          const angle = (i / bufferLength) * Math.PI * 2 + (hue * Math.PI) / 180;
          const dist = (val / 255) * (Math.min(width, height) * 0.45);

          const px = centerX + Math.cos(angle) * dist;
          const py = centerY + Math.sin(angle) * dist;

          ctx.fillStyle = `hsl(${(i * 5 + hue) % 360}, 100%, 70%)`;
          ctx.beginPath();
          ctx.arc(px, py, (val / 255) * 8 + 2, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        // Synthwave Retro 3D Perspective Grid + Audio-Reactive Sun & Horizon
        const horizonY = height * 0.56;
        const centerX = width / 2;

        // Bass energy for pulsing sun
        let bassSum = 0;
        const bassBins = Math.min(12, bufferLength);
        for (let i = 0; i < bassBins; i++) bassSum += dataArray[i];
        const bassLevel = bassBins > 0 ? bassSum / (bassBins * 255) : 0;

        // Sky gradient
        const skyGrad = ctx.createLinearGradient(0, 0, 0, horizonY);
        skyGrad.addColorStop(0, '#090218');
        skyGrad.addColorStop(0.6, '#240b46');
        skyGrad.addColorStop(1, '#6b185c');
        ctx.fillStyle = skyGrad;
        ctx.fillRect(0, 0, width, horizonY);

        // Pulsing Retro Sun
        const sunRadius = Math.min(width, height) * (0.14 + bassLevel * 0.05);
        const sunY = horizonY - sunRadius * 0.35;
        const sunGrad = ctx.createLinearGradient(0, sunY - sunRadius, 0, sunY + sunRadius);
        sunGrad.addColorStop(0, '#fff275');
        sunGrad.addColorStop(0.5, '#ff7b54');
        sunGrad.addColorStop(1, '#ff1e8a');
        ctx.save();
        ctx.beginPath();
        ctx.arc(centerX, sunY, sunRadius, 0, Math.PI * 2);
        ctx.fillStyle = sunGrad;
        ctx.fill();
        // Horizontal scanline cutouts on lower half of sun
        ctx.fillStyle = '#240b46';
        for (let s = 1; s <= 5; s++) {
          const sliceY = sunY + (s * sunRadius) / 6;
          const sliceH = Math.max(1.5, s * 1.1);
          ctx.fillRect(centerX - sunRadius, sliceY, sunRadius * 2, sliceH);
        }
        ctx.restore();

        // Audio-reactive mountain/frequency silhouette along the horizon
        ctx.beginPath();
        ctx.moveTo(0, horizonY);
        const peakCount = 48;
        const peakStep = Math.max(1, Math.floor(bufferLength / peakCount));
        for (let i = 0; i <= peakCount; i++) {
          const px = (i / peakCount) * width;
          const distFromCenter = Math.abs(i - peakCount / 2) / (peakCount / 2);
          const amp = (dataArray[Math.min(bufferLength - 1, i * peakStep)] / 255) * (height * 0.22) * (0.35 + distFromCenter * 0.85);
          ctx.lineTo(px, horizonY - amp);
        }
        ctx.lineTo(width, horizonY);
        ctx.closePath();
        ctx.fillStyle = '#120428';
        ctx.fill();
        ctx.strokeStyle = '#ff2a9d';
        ctx.lineWidth = 2;
        ctx.stroke();

        // Perspective Neon Grid Floor
        const floorH = height - horizonY;
        ctx.strokeStyle = 'rgba(0, 240, 255, 0.45)';
        ctx.lineWidth = 1.25;

        // Horizontal scrolling depth lines
        const scrollPhase = (hue * 0.04) % 1;
        const rowLines = 12;
        for (let r = 0; r < rowLines; r++) {
          const t = (r + scrollPhase) / rowLines;
          const y = horizonY + Math.pow(t, 2.2) * floorH;
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
        }

        // Converging vertical perspective lines
        const colLines = 18;
        for (let c = -colLines / 2; c <= colLines / 2; c++) {
          const topX = centerX + c * (width * 0.035);
          const bottomX = centerX + c * (width * 0.16);
          ctx.beginPath();
          ctx.moveTo(topX, horizonY);
          ctx.lineTo(bottomX, height);
          ctx.stroke();
        }
      }

      animationFrameId = requestAnimationFrame(render);
    };

    animationFrameId = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(animationFrameId);
      ro.disconnect();
    };
  }, [isOpen, mode]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/90 flex flex-col justify-between animate-in fade-in duration-200">
      {/* Header Bar */}
      <div className="p-4 bg-gradient-to-b from-gray-900/90 to-transparent flex items-center justify-between z-10">
        <div className="flex items-center gap-3">
          {isMac && (
            <button
              type="button"
              onClick={onClose}
              className="w-3 h-3 rounded-full bg-[#ff5f56] border border-[#e0443e] hover:bg-[#ff3b30] flex items-center justify-center group cursor-pointer mr-1 shrink-0 transition-opacity"
              title="Close Visualizer"
            >
              <X className="w-2 h-2 text-black/70 opacity-0 group-hover:opacity-100" />
            </button>
          )}
          <div>
            <h2 className="text-white text-sm font-bold tracking-wide font-sans">{trackTitle}</h2>
            <p className="text-cyan-400 text-xs font-mono">{artistName}</p>
          </div>
        </div>

        {/* Visualizer Mode Selector */}
        <div className="flex items-center gap-2 bg-gray-800/80 p-1 rounded-lg border border-gray-700">
          <button
            onClick={() => setMode('classic_bars')}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1.5 transition-colors ${
              mode === 'classic_bars' ? 'bg-blue-600 text-white font-bold' : 'text-gray-400 hover:text-white'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>Spectrum</span>
          </button>
          <button
            onClick={() => setMode('laser_wave')}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1.5 transition-colors ${
              mode === 'laser_wave' ? 'bg-blue-600 text-white font-bold' : 'text-gray-400 hover:text-white'
            }`}
          >
            <Radio className="w-3.5 h-3.5" />
            <span>Oscilloscope</span>
          </button>
          <button
            onClick={() => setMode('frequency_ring')}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1.5 transition-colors ${
              mode === 'frequency_ring' ? 'bg-blue-600 text-white font-bold' : 'text-gray-400 hover:text-white'
            }`}
          >
            <Orbit className="w-3.5 h-3.5" />
            <span>Radial Ring</span>
          </button>
          <button
            onClick={() => setMode('cosmic_particles')}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1.5 transition-colors ${
              mode === 'cosmic_particles' ? 'bg-blue-600 text-white font-bold' : 'text-gray-400 hover:text-white'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Cosmic</span>
          </button>
          <button
            onClick={() => setMode('retro_grid')}
            className={`px-2.5 py-1 rounded text-xs flex items-center gap-1.5 transition-colors ${
              mode === 'retro_grid' ? 'bg-blue-600 text-white font-bold' : 'text-gray-400 hover:text-white'
            }`}
          >
            <Sun className="w-3.5 h-3.5" />
            <span>Synthwave</span>
          </button>
        </div>

        {/* Controls */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setIsFullscreen(!isFullscreen)}
            className="p-2 text-gray-400 hover:text-white rounded bg-gray-800/60 border border-gray-700"
            title="Toggle Fullscreen"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
          {!isMac && (
            <button
              onClick={onClose}
              className="p-2 text-gray-400 hover:text-white rounded bg-gray-800/60 border border-gray-700 hover:bg-red-600"
              title="Close Visualizer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Main Canvas Stage */}
      <div ref={containerRef} className="flex-1 w-full h-full relative flex items-center justify-center">
        <canvas ref={canvasRef} className="w-full h-full block" />
      </div>

      {/* Footer Instructions */}
      <div className="p-3 text-center text-xs text-gray-500 font-mono">
        Press ESC or click X to return to ClassiTunes
      </div>
    </div>
  );
};
