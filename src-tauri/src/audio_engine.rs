// Native Rust Audio & DSP Engine (Symphonia + CPAL + 10-band Biquad EQ + RustFFT Visualizer)
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use rustfft::{num_complex::Complex, FftPlanner};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::f32::consts::PI;
use std::fs::File;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex, OnceLock,
};

static ATOMIC_CURRENT_TIME_MS: AtomicU64 = AtomicU64::new(0);
static ATOMIC_DURATION_MS: AtomicU64 = AtomicU64::new(0);
static ATOMIC_PAUSED: AtomicBool = AtomicBool::new(true);
static ATOMIC_ENDED: AtomicBool = AtomicBool::new(false);

#[inline]
fn publish_atomic_state(current_secs: f64, duration_secs: f64, paused: bool, ended: bool) {
    ATOMIC_CURRENT_TIME_MS.store((current_secs.max(0.0) * 1000.0) as u64, Ordering::Relaxed);
    ATOMIC_DURATION_MS.store((duration_secs.max(0.0) * 1000.0) as u64, Ordering::Relaxed);
    ATOMIC_PAUSED.store(paused, Ordering::Relaxed);
    if ended {
        ATOMIC_ENDED.store(true, Ordering::Release);
    }
}
use symphonia::core::audio::conv::FromSample;
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, TrackType};
use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::{Time, TimeBase};

pub const EQ_FREQUENCIES: [f32; 10] = [
    32.0, 64.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

#[derive(Clone, Copy, Debug)]
pub enum FilterKind {
    LowShelf,
    Peaking,
    HighShelf,
}

/// Direct Form II Transposed Biquad Filter (per-channel state for stereo)
#[derive(Clone, Copy, Debug)]
pub struct BiquadFilter {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1_l: f32,
    z2_l: f32,
    z1_r: f32,
    z2_r: f32,
}

impl BiquadFilter {
    pub fn bypass() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1_l: 0.0,
            z2_l: 0.0,
            z1_r: 0.0,
            z2_r: 0.0,
        }
    }

    pub fn update_coefficients(&mut self, kind: FilterKind, freq: f32, sample_rate: f32, db_gain: f32) {
        if db_gain.abs() < 0.001 || sample_rate <= 0.0 {
            self.b0 = 1.0;
            self.b1 = 0.0;
            self.b2 = 0.0;
            self.a1 = 0.0;
            self.a2 = 0.0;
            return;
        }

        let nyquist = sample_rate * 0.49;
        let f0 = freq.clamp(10.0, nyquist);
        let a = 10.0_f32.powf(db_gain / 40.0);
        let w0 = 2.0 * PI * f0 / sample_rate;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();

        let (b0, b1, b2, a0, a1, a2) = match kind {
            FilterKind::Peaking => {
                let q = 1.4_f32;
                let alpha = sin_w0 / (2.0 * q);
                let b0 = 1.0 + alpha * a;
                let b1 = -2.0 * cos_w0;
                let b2 = 1.0 - alpha * a;
                let a0 = 1.0 + alpha / a;
                let a1 = -2.0 * cos_w0;
                let a2 = 1.0 - alpha / a;
                (b0, b1, b2, a0, a1, a2)
            }
            FilterKind::LowShelf => {
                let sqrt_a = a.sqrt();
                let alpha = sin_w0 / 2.0 * std::f32::consts::SQRT_2;
                let two_sqrt_a_alpha = 2.0 * sqrt_a * alpha;
                let b0 = a * ((a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha);
                let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0);
                let b2 = a * ((a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha);
                let a0 = (a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha;
                let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0);
                let a2 = (a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha;
                (b0, b1, b2, a0, a1, a2)
            }
            FilterKind::HighShelf => {
                let sqrt_a = a.sqrt();
                let alpha = sin_w0 / 2.0 * std::f32::consts::SQRT_2;
                let two_sqrt_a_alpha = 2.0 * sqrt_a * alpha;
                let b0 = a * ((a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha);
                let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0);
                let b2 = a * ((a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha);
                let a0 = (a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha;
                let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cos_w0);
                let a2 = (a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha;
                (b0, b1, b2, a0, a1, a2)
            }
        };

        let inv_a0 = 1.0 / a0;
        self.b0 = b0 * inv_a0;
        self.b1 = b1 * inv_a0;
        self.b2 = b2 * inv_a0;
        self.a1 = a1 * inv_a0;
        self.a2 = a2 * inv_a0;
    }

    #[inline]
    pub fn process_stereo(&mut self, left: f32, right: f32) -> (f32, f32) {
        let out_l = self.b0 * left + self.z1_l;
        self.z1_l = self.b1 * left - self.a1 * out_l + self.z2_l;
        self.z2_l = self.b2 * left - self.a2 * out_l;

        let out_r = self.b0 * right + self.z1_r;
        self.z1_r = self.b1 * right - self.a1 * out_r + self.z2_r;
        self.z2_r = self.b2 * right - self.a2 * out_r;

        (out_l, out_r)
    }

    pub fn reset_state(&mut self) {
        self.z1_l = 0.0;
        self.z2_l = 0.0;
        self.z1_r = 0.0;
        self.z2_r = 0.0;
    }
}

pub struct EqChain {
    filters: [BiquadFilter; 10],
    gains_db: [f32; 10],
    sample_rate: f32,
}

impl EqChain {
    pub fn new(sample_rate: f32) -> Self {
        let mut chain = Self {
            filters: [BiquadFilter::bypass(); 10],
            gains_db: [0.0; 10],
            sample_rate,
        };
        chain.recompute();
        chain
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        if (self.sample_rate - sample_rate).abs() > 1.0 {
            self.sample_rate = sample_rate;
            self.recompute();
        }
    }

    pub fn set_gains(&mut self, gains_db: [f32; 10]) {
        if self.gains_db != gains_db {
            self.gains_db = gains_db;
            self.recompute();
        }
    }

    fn recompute(&mut self) {
        for (i, &freq) in EQ_FREQUENCIES.iter().enumerate() {
            let kind = if i == 0 {
                FilterKind::LowShelf
            } else if i == 9 {
                FilterKind::HighShelf
            } else {
                FilterKind::Peaking
            };
            self.filters[i].update_coefficients(kind, freq, self.sample_rate, self.gains_db[i]);
        }
    }

    #[inline]
    pub fn process_stereo(&mut self, mut l: f32, mut r: f32) -> (f32, f32) {
        for f in &mut self.filters {
            let (nl, nr) = f.process_stereo(l, r);
            l = nl;
            r = nr;
        }
        (l, r)
    }
}

struct DeckDecoder {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track_id: u32,
    sample_rate: u32,
    time_base: Option<TimeBase>,
    duration_secs: f64,
    current_time_secs: f64,
    fifo: VecDeque<(f32, f32)>,
    interleaved_scratch: Vec<f32>,
    prev_src_sample: Option<(f32, f32)>,
    curr_src_sample: Option<(f32, f32)>,
    resample_pos: f64,
    eof: bool,
    normalization_gain: f32,
    has_replay_gain: bool,
    rms_sq: f32,
}

impl DeckDecoder {
    fn open(file_path: &str, replay_gain_db: Option<f64>, normalization_enabled: bool) -> Result<Self, String> {
        let resolved_path = crate::mp3_device::resolve_device_or_local_file_path(file_path)?;
        let path = Path::new(&resolved_path);
        let file = File::open(path).map_err(|e| format!("Failed to open audio file: {e}"))?;
        let mss_opts = MediaSourceStreamOptions { buffer_len: 128 * 1024 };
        let mss = MediaSourceStream::new(Box::new(file), mss_opts);

        let mut hint = Hint::new();
        if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            hint.with_extension(ext);
        }

        let fmt_opts = FormatOptions::default().seek_index_fill_period_ms(500);
        let meta_opts: MetadataOptions = Default::default();

        let format = symphonia::default::get_probe()
            .probe(&hint, mss, fmt_opts, meta_opts)
            .map_err(|e| format!("Unsupported container/format: {e}"))?;

        let track = format
            .default_track(TrackType::Audio)
            .ok_or_else(|| "No audio track found in file".to_string())?;

        let track_id = track.id;
        let time_base = track.time_base;

        let audio_params = track
            .codec_params
            .as_ref()
            .and_then(|cp| cp.audio())
            .ok_or_else(|| "Missing audio codec parameters".to_string())?
            .clone();

        let sample_rate = audio_params.sample_rate.unwrap_or(44100);

        let duration_secs = track
            .duration
            .and_then(|dur| time_base.and_then(|tb| tb.calc_duration(dur)))
            .map(|t| t.as_secs_f64())
            .or_else(|| {
                track
                    .num_frames
                    .map(|frames| frames as f64 / sample_rate.max(1) as f64)
            })
            .unwrap_or(0.0);

        let dec_opts = AudioDecoderOptions::default();
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&audio_params, &dec_opts)
            .map_err(|e| format!("Unsupported audio codec: {e}"))?;

        let has_replay_gain = replay_gain_db.map_or(false, |rg| rg.is_finite());
        let normalization_gain = if normalization_enabled {
            if let Some(rg) = replay_gain_db {
                if rg.is_finite() {
                    let clamped = rg.clamp(-12.0, 12.0) as f32;
                    10.0_f32.powf(clamped / 20.0)
                } else {
                    1.0
                }
            } else {
                1.0
            }
        } else {
            1.0
        };

        let mut deck = Self {
            format,
            decoder,
            track_id,
            sample_rate,
            time_base,
            duration_secs,
            current_time_secs: 0.0,
            fifo: VecDeque::with_capacity(65536),
            interleaved_scratch: Vec::with_capacity(16384),
            prev_src_sample: None,
            curr_src_sample: None,
            resample_pos: 0.0,
            eof: false,
            normalization_gain,
            has_replay_gain,
            rms_sq: 0.01585, // ~(-18 dBFS)^2 initial seed
        };

        // Pre-decode deep buffer (at least ~0.5-1.0s of frames) to ensure smooth immediate start
        deck.refill_fifo(32768)?;
        Ok(deck)
    }

    fn seek(&mut self, seconds: f64) {
        let clamped = if self.duration_secs > 0.0 {
            seconds.clamp(0.0, self.duration_secs)
        } else {
            seconds.max(0.0)
        };
        let target_time = Time::try_from_secs_f64(clamped).unwrap_or(Time::ZERO);

        let mut seek_ok = self
            .format
            .seek(
                SeekMode::Accurate,
                SeekTo::Time {
                    time: target_time,
                    track_id: Some(self.track_id),
                },
            )
            .is_ok();

        if !seek_ok {
            seek_ok = self
                .format
                .seek(
                    SeekMode::Coarse,
                    SeekTo::Time {
                        time: target_time,
                        track_id: Some(self.track_id),
                    },
                )
                .is_ok();
        }

        if !seek_ok {
            if let Some(tb) = self.time_base {
                if let Some(ts) = tb.calc_timestamp(target_time) {
                    seek_ok = self
                        .format
                        .seek(
                            SeekMode::Coarse,
                            SeekTo::Timestamp {
                                ts,
                                track_id: self.track_id,
                            },
                        )
                        .is_ok();
                }
            }
        }

        if seek_ok {
            self.decoder.reset();
            self.fifo.clear();
            self.prev_src_sample = None;
            self.curr_src_sample = None;
            self.resample_pos = 0.0;
            self.eof = false;
            self.current_time_secs = clamped;
        }
    }

    fn refill_fifo(&mut self, min_frames: usize) -> Result<(), String> {
        while self.fifo.len() < min_frames && !self.eof {
            match self.format.next_packet() {
                Ok(Some(packet)) => {
                    if packet.track_id != self.track_id {
                        continue;
                    }
                    if let Some(tb) = self.time_base {
                        if let Some(t) = tb.calc_time(packet.pts) {
                            let pkt_secs = t.as_secs_f64();
                            if pkt_secs >= 0.0 {
                                // Account for frames still sitting in the FIFO
                                let fifo_secs =
                                    self.fifo.len() as f64 / self.sample_rate.max(1) as f64;
                                self.current_time_secs = (pkt_secs - fifo_secs).max(0.0);
                            }
                        }
                    }

                    match self.decoder.decode(&packet) {
                        Ok(decoded) => {
                            let frames = decoded.frames();
                            let planes = decoded.num_planes();
                            if frames == 0 || planes == 0 {
                                continue;
                            }
                            self.sample_rate = decoded.spec().rate();
                            let total_samples = decoded.samples_interleaved();
                            self.interleaved_scratch.resize(total_samples, 0.0);
                            decoded.copy_to_slice_interleaved(&mut self.interleaved_scratch);

                            if planes == 1 {
                                for &s in &self.interleaved_scratch[..frames] {
                                    self.fifo.push_back((s, s));
                                }
                            } else {
                                for chunk in self.interleaved_scratch.chunks_exact(planes) {
                                    self.fifo.push_back((chunk[0], chunk[1]));
                                }
                            }
                        }
                        Err(SymphoniaError::DecodeError(_)) | Err(SymphoniaError::IoError(_)) => {
                            continue;
                        }
                        Err(SymphoniaError::ResetRequired) => {
                            self.decoder.reset();
                            continue;
                        }
                        Err(e) => {
                            return Err(format!("Decode error: {e}"));
                        }
                    }
                }
                Ok(None) => {
                    self.eof = true;
                    break;
                }
                Err(SymphoniaError::IoError(ref err))
                    if err.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    self.eof = true;
                    break;
                }
                Err(_) => {
                    self.eof = true;
                    break;
                }
            }
        }
        Ok(())
    }

    /// Pull next stereo frame at output_sample_rate using fractional linear interpolation if rates differ or speed != 1.0
    fn next_frame(&mut self, output_sample_rate: u32, speed: f64) -> Option<(f32, f32)> {
        // Keep a deep cushion in the FIFO so OS context-switching never starves audio
        if self.fifo.len() < 16384 && !self.eof {
            let _ = self.refill_fifo(32768);
        }

        let speed = if speed > 0.05 { speed } else { 1.0 };

        if (speed - 1.0).abs() < 0.001 && (self.sample_rate == output_sample_rate || output_sample_rate == 0) {
            let sample = self.fifo.pop_front()?;
            let dt = 1.0 / output_sample_rate.max(1) as f64;
            self.current_time_secs += dt;
            return Some(sample);
        }

        // Fractional linear interpolation between source sample rate (e.g. 44100 Hz)
        // and device output sample rate (e.g. 48000 Hz), scaled by playback speed.
        let step = (self.sample_rate as f64 / output_sample_rate.max(1) as f64) * speed;

        if self.prev_src_sample.is_none() {
            self.prev_src_sample = self.fifo.pop_front();
        }
        if self.curr_src_sample.is_none() {
            self.curr_src_sample = self.fifo.pop_front().or(self.prev_src_sample);
        }

        let prev = self.prev_src_sample?;
        let curr = self.curr_src_sample.unwrap_or(prev);

        let frac = self.resample_pos.clamp(0.0, 1.0) as f32;
        let out_l = prev.0 + (curr.0 - prev.0) * frac;
        let out_r = prev.1 + (curr.1 - prev.1) * frac;

        let dt = 1.0 / output_sample_rate.max(1) as f64;
        self.current_time_secs += dt * speed;

        self.resample_pos += step;
        while self.resample_pos >= 1.0 {
            self.resample_pos -= 1.0;
            self.prev_src_sample = self.curr_src_sample;
            if self.fifo.len() < 8192 && !self.eof {
                let _ = self.refill_fifo(32768);
            }
            if let Some(next_s) = self.fifo.pop_front() {
                self.curr_src_sample = Some(next_s);
            } else {
                self.prev_src_sample = None;
                self.curr_src_sample = None;
                break;
            }
        }

        Some((out_l, out_r))
    }

    fn is_finished(&self) -> bool {
        self.eof && self.fifo.is_empty() && self.prev_src_sample.is_none()
    }
}

struct CrossfadeState {
    outgoing_deck: DeckDecoder,
    elapsed_frames: u64,
    total_frames: u64,
}

pub struct EngineSharedState {
    active_deck: Option<DeckDecoder>,
    crossfade: Option<CrossfadeState>,
    eq_chain: EqChain,
    volume: f32,
    audio_gain_enabled: bool,
    audio_gain_db: f32,
    playback_speed: f64,
    normalization_enabled: bool,
    paused: bool,
    ended_flag: bool,
    output_sample_rate: u32,
    output_channels: usize,
    visualizer_ring: VecDeque<f32>,
    prev_fft_bins: [f32; 128],
    /// Last rendered stereo sample pair (used for soft sample-hold or zero-crossing interpolation on underrun)
    last_rendered_sample: (f32, f32),
}

impl EngineSharedState {
    fn new(output_sample_rate: u32, output_channels: usize) -> Self {
        Self {
            active_deck: None,
            crossfade: None,
            eq_chain: EqChain::new(output_sample_rate as f32),
            volume: 0.8,
            audio_gain_enabled: false,
            audio_gain_db: 0.0,
            playback_speed: 1.0,
            normalization_enabled: false,
            paused: true,
            ended_flag: false,
            output_sample_rate,
            output_channels,
            visualizer_ring: VecDeque::with_capacity(512),
            prev_fft_bins: [0.0; 128],
            last_rendered_sample: (0.0, 0.0),
        }
    }

    fn render_interleaved_f32(&mut self, out: &mut [f32]) {
        let channels = self.output_channels.max(1);
        if self.paused || self.active_deck.is_none() {
            out.fill(0.0);
            return;
        }

        let sr = self.output_sample_rate;
        let speed = self.playback_speed;
        self.eq_chain.set_sample_rate(sr as f32);

        for frame in out.chunks_mut(channels) {
            let mut l_mix = 0.0_f32;
            let mut r_mix = 0.0_f32;
            let mut got_sample = false;

            let mut fade_in_gain = 1.0_f32;
            if let Some(ref mut xf) = self.crossfade {
                let progress = (xf.elapsed_frames as f32 / xf.total_frames.max(1) as f32).clamp(0.0, 1.0);
                fade_in_gain = progress;
                let fade_out_gain = 1.0 - progress;
                xf.elapsed_frames += 1;

                if let Some((ol, or)) = xf.outgoing_deck.next_frame(sr, speed) {
                    let og = xf.outgoing_deck.normalization_gain * fade_out_gain;
                    l_mix += ol * og;
                    r_mix += or * og;
                    got_sample = true;
                }
            }

            if let Some(ref mut deck) = self.active_deck {
                if let Some((al, ar)) = deck.next_frame(sr, speed) {
                    if self.normalization_enabled && !deck.has_replay_gain {
                        // Lightweight real-time RMS auto-leveler toward -18 dBFS (~0.1259 RMS)
                        let energy = 0.5 * (al * al + ar * ar);
                        if energy > 1e-6 {
                            deck.rms_sq = deck.rms_sq * 0.99992 + energy * 0.00008;
                            let target_gain = (0.1259 / deck.rms_sq.sqrt().max(0.01)).clamp(0.35, 2.5);
                            deck.normalization_gain += (target_gain - deck.normalization_gain) * 0.0002;
                        }
                    }
                    let ag = deck.normalization_gain * fade_in_gain;
                    l_mix += al * ag;
                    r_mix += ar * ag;
                    got_sample = true;
                }
            }

            if let Some(ref xf) = self.crossfade {
                if xf.elapsed_frames >= xf.total_frames || xf.outgoing_deck.is_finished() {
                    self.crossfade = None;
                }
            }

            if !got_sample {
                if let Some(ref deck) = self.active_deck {
                    if deck.is_finished() {
                        self.paused = true;
                        self.ended_flag = true;
                        self.crossfade = None;
                        self.last_rendered_sample = (0.0, 0.0);
                        frame.fill(0.0);
                        continue;
                    }
                }
                // Underrun smoothing: Decay the previous sample smoothly towards 0.0 rather than hard-dropping to 0.0
                // which prevents audible DC-pop or crackle during momentary OS thread/device scheduling stalls.
                self.last_rendered_sample.0 *= 0.95;
                self.last_rendered_sample.1 *= 0.95;
                let smooth_l = self.last_rendered_sample.0;
                let smooth_r = self.last_rendered_sample.1;
                let mono = 0.5 * (smooth_l + smooth_r);

                if channels == 1 {
                    frame[0] = mono;
                } else {
                    frame[0] = smooth_l;
                    frame[1] = smooth_r;
                    for ch in &mut frame[2..] {
                        *ch = mono;
                    }
                }
                continue;
            }

            let (eq_l, eq_r) = self.eq_chain.process_stereo(l_mix, r_mix);
            let gain_mult = if self.audio_gain_enabled {
                10.0_f32.powf(self.audio_gain_db.clamp(0.0, 12.0) / 20.0)
            } else {
                1.0
            };
            let final_l = (eq_l * self.volume * gain_mult).clamp(-1.0, 1.0);
            let final_r = (eq_r * self.volume * gain_mult).clamp(-1.0, 1.0);
            self.last_rendered_sample = (final_l, final_r);

            let mono = 0.5 * (final_l + final_r);
            if self.visualizer_ring.len() >= 256 {
                self.visualizer_ring.pop_front();
            }
            self.visualizer_ring.push_back(mono);

            if channels == 1 {
                frame[0] = mono;
            } else {
                frame[0] = final_l;
                frame[1] = final_r;
                for ch in &mut frame[2..] {
                    *ch = mono;
                }
            }
        }

        let (cur_t, dur_t) = self
            .active_deck
            .as_ref()
            .map(|d| (d.current_time_secs, d.duration_secs))
            .unwrap_or((0.0, 0.0));
        let ended = self.ended_flag;
        if ended {
            self.ended_flag = false;
        }
        publish_atomic_state(cur_t, dur_t, self.paused, ended);
    }
}

static ENGINE_STATE: OnceLock<Arc<Mutex<EngineSharedState>>> = OnceLock::new();
static STREAM_INIT: OnceLock<bool> = OnceLock::new();
static DEVICE_REFRESH_REQUESTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub fn native_audio_refresh_output_device() {
    eprintln!("[NativeAudioEngine] Frontend requested output device refresh");
    DEVICE_REFRESH_REQUESTED.store(true, std::sync::atomic::Ordering::SeqCst);
}

fn get_engine_state() -> Result<&'static Arc<Mutex<EngineSharedState>>, String> {
    if STREAM_INIT.get().is_none() {
        let host = cpal::default_host();
        let device = host
            .default_output_device()
            .ok_or_else(|| "No default audio output device available".to_string())?;
        let supported_config = device
            .default_output_config()
            .map_err(|e| format!("Failed to query default output config: {e}"))?;

        let sample_rate = supported_config.sample_rate().0;
        let channels = supported_config.channels() as usize;
        let _sample_format = supported_config.sample_format();

        let shared = Arc::new(Mutex::new(EngineSharedState::new(sample_rate, channels)));
        let _ = ENGINE_STATE.set(shared.clone());

        let (tx_ready, rx_ready) = std::sync::mpsc::channel::<Result<(), String>>();

        std::thread::Builder::new()
            .name("classitunes-cpal-audio".to_string())
            .spawn(move || {
                let err_sender = tx_ready;
                let mut current_tx = Some(err_sender);

                loop {
                    let host = cpal::default_host();
                    let device_opt = host.default_output_device();
                    let Some(device) = device_opt else {
                        eprintln!("[NativeAudioEngine] No default audio output device available, waiting for device...");
                        std::thread::sleep(std::time::Duration::from_millis(1000));
                        continue;
                    };

                    let supported_config = match device.default_output_config() {
                        Ok(cfg) => cfg,
                        Err(e) => {
                            eprintln!("[NativeAudioEngine] Failed to query default output config: {e}");
                            std::thread::sleep(std::time::Duration::from_millis(1000));
                            continue;
                        }
                    };

                    let sample_rate = supported_config.sample_rate().0;
                    let channels = supported_config.channels() as usize;
                    let sample_format = supported_config.sample_format();
                    let mut config: cpal::StreamConfig = supported_config.into();

                    // Resilient Audio Buffer Configuration:
                    // On Windows WASAPI (and desktop audio graphs), background streams encounter momentary stalls
                    // when external applications (like YouTube in Edge/Chrome) pause, seek, or rebuild audio clients.
                    // By requesting an explicit resilient buffer of 2048 frames (~43ms @ 48kHz, ~46ms @ 44.1kHz),
                    // the audio driver has ample headroom to survive WASAPI mixer re-locks and clock resyncs without
                    // underruns, crackles, or micro-stutters.
                    config.buffer_size = cpal::BufferSize::Fixed(2048);

                    if let Ok(mut guard) = shared.lock() {
                        guard.output_sample_rate = sample_rate;
                        guard.output_channels = channels;
                    }

                    let stream_error_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
                    let err_flag_clone = stream_error_flag.clone();
                    let err_fn = move |err| {
                        eprintln!("[NativeAudioEngine] stream error / device change: {err}");
                        err_flag_clone.store(true, std::sync::atomic::Ordering::SeqCst);
                    };

                    let build_stream = |cfg: &cpal::StreamConfig| -> Result<cpal::Stream, cpal::BuildStreamError> {
                        match sample_format {
                            cpal::SampleFormat::F32 => {
                                let shared_clone = shared.clone();
                                device.build_output_stream(
                                    cfg,
                                    move |data: &mut [f32], _: &cpal::OutputCallbackInfo| {
                                        if let Ok(mut guard) = shared_clone.lock() {
                                            guard.render_interleaved_f32(data);
                                        } else {
                                            data.fill(0.0);
                                        }
                                    },
                                    err_fn.clone(),
                                    None,
                                )
                            }
                            cpal::SampleFormat::I16 => {
                                let shared_clone = shared.clone();
                                let mut scratch = Vec::<f32>::new();
                                device.build_output_stream(
                                    cfg,
                                    move |data: &mut [i16], _: &cpal::OutputCallbackInfo| {
                                        scratch.resize(data.len(), 0.0);
                                        if let Ok(mut guard) = shared_clone.lock() {
                                            guard.render_interleaved_f32(&mut scratch);
                                        } else {
                                            scratch.fill(0.0);
                                        }
                                        for (dst, &src) in data.iter_mut().zip(scratch.iter()) {
                                            *dst = i16::from_sample(src);
                                        }
                                    },
                                    err_fn.clone(),
                                    None,
                                )
                            }
                            cpal::SampleFormat::U16 => {
                                let shared_clone = shared.clone();
                                let mut scratch = Vec::<f32>::new();
                                device.build_output_stream(
                                    cfg,
                                    move |data: &mut [u16], _: &cpal::OutputCallbackInfo| {
                                        scratch.resize(data.len(), 0.0);
                                        if let Ok(mut guard) = shared_clone.lock() {
                                            guard.render_interleaved_f32(&mut scratch);
                                        } else {
                                            scratch.fill(0.0);
                                        }
                                        for (dst, &src) in data.iter_mut().zip(scratch.iter()) {
                                            *dst = u16::from_sample(src);
                                        }
                                    },
                                    err_fn.clone(),
                                    None,
                                )
                            }
                            _ => Err(cpal::BuildStreamError::StreamConfigNotSupported),
                        }
                    };

                    // Try building stream with requested fixed buffer size first;
                    // if the driver/hardware endpoint strictly rejects fixed sizing, fallback to default buffer sizing.
                    let stream_res = build_stream(&config).or_else(|_| {
                        let mut fallback_cfg = config.clone();
                        fallback_cfg.buffer_size = cpal::BufferSize::Default;
                        build_stream(&fallback_cfg)
                    });

                    match stream_res {
                        Ok(stream) => {
                            if let Err(e) = stream.play() {
                                if let Some(tx) = current_tx.take() {
                                    let _ = tx.send(Err(format!("Failed to start output stream: {e}")));
                                    return;
                                }
                                std::thread::sleep(std::time::Duration::from_millis(500));
                                continue;
                            }
                            if let Some(tx) = current_tx.take() {
                                let _ = tx.send(Ok(()));
                            }

                            let current_device_name = device.name().unwrap_or_default();
                            let mut poll_counter = 0u32;

                            // Keep stream playing until an output device error, unplug, or default device switch occurs
                            while !stream_error_flag.load(std::sync::atomic::Ordering::SeqCst) {
                                std::thread::sleep(std::time::Duration::from_millis(250));

                                // Proactive device migration: Check if a refresh was explicitly requested (e.g. from frontend navigator.mediaDevices.ondevicechange)
                                if DEVICE_REFRESH_REQUESTED.swap(false, std::sync::atomic::Ordering::SeqCst) {
                                    eprintln!("[NativeAudioEngine] Output device refresh triggered by signal");
                                    break;
                                }

                                // Periodic device check every ~1 second (4 iterations of 250ms):
                                // On Windows WASAPI, when Bluetooth connects/disconnects, the OS updates the default audio endpoint,
                                // but existing WASAPI streams are not terminated by error callbacks. Polling default_output_device
                                // ensures audio transparently migrates to Bluetooth headsets or back to speakers.
                                poll_counter = poll_counter.wrapping_add(1);
                                if poll_counter % 4 == 0 {
                                    if let Some(new_dev) = cpal::default_host().default_output_device() {
                                        if let Ok(new_name) = new_dev.name() {
                                            if !new_name.is_empty() && new_name != current_device_name {
                                                eprintln!(
                                                    "[NativeAudioEngine] Default audio device changed from '{}' to '{}'. Migrating stream...",
                                                    current_device_name, new_name
                                                );
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                            eprintln!("[NativeAudioEngine] Reconnecting audio stream to newly designated default audio device...");
                            std::thread::sleep(std::time::Duration::from_millis(300));
                        }
                        Err(e) => {
                            if let Some(tx) = current_tx.take() {
                                let _ = tx.send(Err(format!("Failed to build output stream: {e}")));
                                return;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(1000));
                        }
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn audio thread: {e}"))?;

        match rx_ready.recv() {
            Ok(Ok(())) => {
                let _ = STREAM_INIT.set(true);
            }
            Ok(Err(e)) => return Err(e),
            Err(e) => return Err(format!("Audio stream startup channel closed: {e}")),
        }
    }

    ENGINE_STATE
        .get()
        .ok_or_else(|| "Audio engine state not initialized".to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAudioState {
    pub current_time: f64,
    pub duration: f64,
    pub paused: bool,
    pub ended: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVisualizerFrame {
    pub frequency_bins: Vec<u8>,
    pub waveform_bins: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqBandsPayload {
    pub b32: f32,
    pub b64: f32,
    pub b125: f32,
    pub b250: f32,
    pub b500: f32,
    pub b1k: f32,
    pub b2k: f32,
    pub b4k: f32,
    pub b8k: f32,
    pub b16k: f32,
}

#[tauri::command]
pub fn native_audio_play(file_path: String, replay_gain_db: Option<f64>) -> Result<NativeAudioState, String> {
    let state_arc = get_engine_state()?;
    let norm_enabled = {
        let guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
        guard.normalization_enabled
    };

    let deck = DeckDecoder::open(&file_path, replay_gain_db, norm_enabled)?;
    let duration = deck.duration_secs;

    let mut guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
    guard.crossfade = None;
    guard.active_deck = Some(deck);
    guard.paused = false;
    guard.ended_flag = false;
    ATOMIC_ENDED.store(false, Ordering::Release);
    publish_atomic_state(0.0, duration, false, false);

    Ok(NativeAudioState {
        current_time: 0.0,
        duration,
        paused: false,
        ended: false,
    })
}

#[tauri::command]
pub fn native_audio_crossfade(
    file_path: String,
    duration_secs: f64,
    replay_gain_db: Option<f64>,
) -> Result<NativeAudioState, String> {
    let state_arc = get_engine_state()?;
    let (norm_enabled, sr) = {
        let guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
        (guard.normalization_enabled, guard.output_sample_rate)
    };

    let next_deck = DeckDecoder::open(&file_path, replay_gain_db, norm_enabled)?;
    let duration = next_deck.duration_secs;
    let total_frames = ((duration_secs.max(0.25)) * sr.max(1) as f64) as u64;

    let mut guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
    if let Some(prev_deck) = guard.active_deck.take() {
        guard.crossfade = Some(CrossfadeState {
            outgoing_deck: prev_deck,
            elapsed_frames: 0,
            total_frames,
        });
    }
    guard.active_deck = Some(next_deck);
    guard.paused = false;
    guard.ended_flag = false;
    ATOMIC_ENDED.store(false, Ordering::Release);
    publish_atomic_state(0.0, duration, false, false);

    Ok(NativeAudioState {
        current_time: 0.0,
        duration,
        paused: false,
        ended: false,
    })
}

#[tauri::command]
pub fn native_audio_pause() -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.paused = true;
            ATOMIC_PAUSED.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_resume() -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            if guard.active_deck.is_some() {
                guard.paused = false;
                ATOMIC_PAUSED.store(false, Ordering::Relaxed);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_stop() -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.paused = true;
            guard.active_deck = None;
            guard.crossfade = None;
            guard.ended_flag = false;
            guard.visualizer_ring.clear();
            ATOMIC_ENDED.store(false, Ordering::Release);
            publish_atomic_state(0.0, 0.0, true, false);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_seek(seconds: f64) -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.crossfade = None;
            let sought = if let Some(ref mut deck) = guard.active_deck {
                deck.seek(seconds);
                Some((deck.current_time_secs, deck.duration_secs))
            } else {
                None
            };
            if let Some((cur_t, dur_t)) = sought {
                guard.ended_flag = false;
                ATOMIC_ENDED.store(false, Ordering::Release);
                publish_atomic_state(cur_t, dur_t, guard.paused, false);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_volume(volume: f32) -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.volume = volume.clamp(0.0, 1.0);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_gain(enabled: bool, gain_db: f32) -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.audio_gain_enabled = enabled;
            guard.audio_gain_db = if gain_db.is_finite() { gain_db.clamp(0.0, 12.0) } else { 0.0 };
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_normalization(enabled: bool) -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.normalization_enabled = enabled;
            if !enabled {
                if let Some(ref mut deck) = guard.active_deck {
                    deck.normalization_gain = 1.0;
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_eq(gains: Option<Vec<f32>>, bands: Option<EqBandsPayload>) -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            if let Some(g) = gains {
                let mut arr = [0.0_f32; 10];
                for (i, &val) in g.iter().take(10).enumerate() {
                    arr[i] = val;
                }
                guard.eq_chain.set_gains(arr);
            } else if let Some(b) = bands {
                guard.eq_chain.set_gains([
                    b.b32, b.b64, b.b125, b.b250, b.b500, b.b1k, b.b2k, b.b4k, b.b8k, b.b16k,
                ]);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_playback_rate(rate: f64) -> Result<(), String> {
    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.playback_speed = rate.clamp(0.25, 3.0);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_get_state() -> NativeAudioState {
    let ended = ATOMIC_ENDED.swap(false, Ordering::AcqRel);
    NativeAudioState {
        current_time: ATOMIC_CURRENT_TIME_MS.load(Ordering::Relaxed) as f64 / 1000.0,
        duration: ATOMIC_DURATION_MS.load(Ordering::Relaxed) as f64 / 1000.0,
        paused: ATOMIC_PAUSED.load(Ordering::Relaxed),
        ended,
    }
}

#[tauri::command]
pub fn native_audio_get_visualizer() -> NativeVisualizerFrame {
    let mut frequency_bins = vec![0u8; 128];
    let mut waveform_bins = vec![128u8; 256];

    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            if guard.paused || guard.visualizer_ring.is_empty() {
                // Smoothly decay bins when paused
                for i in 0..128 {
                    guard.prev_fft_bins[i] *= 0.8;
                    frequency_bins[i] = guard.prev_fft_bins[i] as u8;
                }
                return NativeVisualizerFrame {
                    frequency_bins,
                    waveform_bins,
                };
            }

            let mut samples = [0.0_f32; 256];
            for (i, &s) in guard.visualizer_ring.iter().take(256).enumerate() {
                samples[i] = s;
                let byte_val = ((s * 0.5 + 0.5) * 255.0).clamp(0.0, 255.0) as u8;
                waveform_bins[i] = byte_val;
            }

            // Apply Hann window and run 256-point FFT
            let mut buffer = [Complex { re: 0.0_f32, im: 0.0_f32 }; 256];
            for i in 0..256 {
                let window = 0.5 * (1.0 - (2.0 * PI * i as f32 / 255.0).cos());
                buffer[i].re = samples[i] * window;
            }

            let mut planner = FftPlanner::<f32>::new();
            let fft = planner.plan_fft_forward(256);
            fft.process(&mut buffer);

            // Convert first 128 bins to dB scale matching WebAudio AnalyserNode [-100dB .. -30dB] -> [0..255]
            for i in 0..128 {
                let mag = (buffer[i].re * buffer[i].re + buffer[i].im * buffer[i].im).sqrt() / 128.0;
                let db = 20.0 * mag.max(1e-6).log10();
                let normalized = ((db - (-100.0)) / ((-30.0) - (-100.0))).clamp(0.0, 1.0) * 255.0;
                let smoothed = guard.prev_fft_bins[i] * 0.65 + normalized * 0.35;
                guard.prev_fft_bins[i] = smoothed;
                frequency_bins[i] = smoothed as u8;
            }
        }
    }

    NativeVisualizerFrame {
        frequency_bins,
        waveform_bins,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_biquad_eq_chain_flat_and_boosted() {
        let mut chain = EqChain::new(44100.0);
        // Flat EQ should pass signal through unchanged
        let (l, r) = chain.process_stereo(0.5, -0.25);
        assert!((l - 0.5).abs() < 1e-5);
        assert!((r - (-0.25)).abs() < 1e-5);

        // Boost 1kHz and 32Hz and ensure output remains finite
        chain.set_gains([6.0, 4.0, 2.0, 0.0, -2.0, 3.0, 4.0, 2.0, 1.0, 5.0]);
        for i in 0..512 {
            let phase = (i as f32 * 0.1).sin() * 0.5;
            let (ol, or) = chain.process_stereo(phase, phase);
            assert!(ol.is_finite());
            assert!(or.is_finite());
        }
    }
}
