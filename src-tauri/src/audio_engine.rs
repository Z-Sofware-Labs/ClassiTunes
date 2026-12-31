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
    Arc, Condvar, Mutex, OnceLock,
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
    is_flat: bool,
}

impl EqChain {
    pub fn new(sample_rate: f32) -> Self {
        let mut chain = Self {
            filters: [BiquadFilter::bypass(); 10],
            gains_db: [0.0; 10],
            sample_rate,
            is_flat: true,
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
        self.is_flat = self.gains_db.iter().all(|g| g.abs() < 0.01);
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
        if self.is_flat {
            return (l, r);
        }
        for f in &mut self.filters {
            let (nl, nr) = f.process_stereo(l, r);
            l = nl;
            r = nr;
        }
        (l, r)
    }
}

/// Maximum pre-decoded stereo PCM frames kept ahead of playback (~2.0s @ 48 kHz ≈ 768 KB).
const PCM_RING_CAPACITY: usize = 96_000;
/// Wake the background decoder thread whenever buffered PCM drops below ~1.0s.
const PCM_RING_LOW_WATER: usize = 48_000;
/// Initial frames decoded synchronously during `open()` so playback starts immediately (~0.75–1.0s).
const PCM_INITIAL_PREFILL: usize = 44_100;
/// Frames decoded per background batch outside any lock (~185ms @ 44.1 kHz).
const PCM_DECODE_BATCH: usize = 8_192;
/// Local consumer micro-buffer refill chunk (reduces ring-mutex touches to ~once per 85ms).
const LOCAL_PULL_CHUNK: usize = 8_192;

struct PcmRing {
    fifo: VecDeque<(f32, f32)>,
    sample_rate: u32,
    eof: bool,
    shutdown: bool,
    pending_seek: Option<f64>,
}

/// Decodes at least `min_frames` stereo PCM frames from Symphonia into `out_batch`.
/// Runs strictly OFF the real-time CPAL audio callback (either during `open()` or on the
/// dedicated background decoder thread) and NEVER holds any audio mutex during I/O or decoding.
fn decode_frames_into(
    format: &mut Box<dyn FormatReader>,
    decoder: &mut Box<dyn AudioDecoder>,
    track_id: u32,
    sample_rate: &mut u32,
    interleaved_scratch: &mut Vec<f32>,
    out_batch: &mut Vec<(f32, f32)>,
    min_frames: usize,
) -> Result<bool, String> {
    let mut consecutive_decode_errors: u32 = 0;
    let mut reached_eof = false;

    while out_batch.len() < min_frames {
        match format.next_packet() {
            Ok(Some(packet)) => {
                if packet.track_id != track_id {
                    continue;
                }
                match decoder.decode(&packet) {
                    Ok(decoded) => {
                        consecutive_decode_errors = 0;
                        let frames = decoded.frames();
                        let planes = decoded.num_planes();
                        if frames == 0 || planes == 0 {
                            continue;
                        }
                        *sample_rate = decoded.spec().rate();
                        let total_samples = decoded.samples_interleaved();
                        interleaved_scratch.resize(total_samples, 0.0);
                        decoded.copy_to_slice_interleaved(&mut *interleaved_scratch);

                        if planes == 1 {
                            for &s in &interleaved_scratch[..frames] {
                                out_batch.push((s, s));
                            }
                        } else {
                            for chunk in interleaved_scratch.chunks_exact(planes) {
                                out_batch.push((chunk[0], chunk[1]));
                            }
                        }
                    }
                    Err(SymphoniaError::DecodeError(_)) | Err(SymphoniaError::IoError(_)) => {
                        consecutive_decode_errors += 1;
                        if consecutive_decode_errors >= 32 {
                            reached_eof = true;
                            break;
                        }
                        continue;
                    }
                    Err(SymphoniaError::ResetRequired) => {
                        decoder.reset();
                        continue;
                    }
                    Err(e) => {
                        return Err(format!("Decode error: {e}"));
                    }
                }
            }
            Ok(None) => {
                reached_eof = true;
                break;
            }
            Err(SymphoniaError::IoError(ref err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                reached_eof = true;
                break;
            }
            Err(_) => {
                reached_eof = true;
                break;
            }
        }
    }

    Ok(reached_eof)
}

fn seek_symphonia_format(
    format: &mut Box<dyn FormatReader>,
    decoder: &mut Box<dyn AudioDecoder>,
    track_id: u32,
    time_base: Option<TimeBase>,
    duration_secs: f64,
    seconds: f64,
) -> bool {
    let clamped = if duration_secs > 0.0 {
        seconds.clamp(0.0, duration_secs)
    } else {
        seconds.max(0.0)
    };
    let target_time = Time::try_from_secs_f64(clamped).unwrap_or(Time::ZERO);

    let mut seek_ok = format
        .seek(
            SeekMode::Accurate,
            SeekTo::Time {
                time: target_time,
                track_id: Some(track_id),
            },
        )
        .is_ok();

    if !seek_ok {
        seek_ok = format
            .seek(
                SeekMode::Coarse,
                SeekTo::Time {
                    time: target_time,
                    track_id: Some(track_id),
                },
            )
            .is_ok();
    }

    if !seek_ok {
        if let Some(tb) = time_base {
            if let Some(ts) = tb.calc_timestamp(target_time) {
                seek_ok = format
                    .seek(
                        SeekMode::Coarse,
                        SeekTo::Timestamp { ts, track_id },
                    )
                    .is_ok();
            }
        }
    }

    if seek_ok {
        decoder.reset();
    }
    seek_ok
}

struct DeckDecoder {
    ring: Arc<(Mutex<PcmRing>, Condvar)>,
    decoder_thread: Option<std::thread::JoinHandle<()>>,
    /// Consumer-only micro-buffer so the real-time CPAL callback never performs disk I/O
    /// or decoding and only touches the ring mutex once every ~85ms.
    local_buf: VecDeque<(f32, f32)>,
    sample_rate: u32,
    duration_secs: f64,
    current_time_secs: f64,
    prev_src_sample: Option<(f32, f32)>,
    curr_src_sample: Option<(f32, f32)>,
    resample_pos: f64,
    eof: bool,
    normalization_gain: f32,
}

impl Drop for DeckDecoder {
    fn drop(&mut self) {
        // Non-blocking shutdown signal so dropping a deck inside the CPAL callback
        // (e.g. when crossfade completes) never blocks the real-time audio thread.
        let (lock, cvar) = &*self.ring;
        if let Ok(mut guard) = lock.lock() {
            guard.shutdown = true;
            cvar.notify_all();
        }
    }
}

impl DeckDecoder {
    /// Signals the background decoder thread to exit and waits for it to drop its `File` handle.
    /// Must only be called AFTER releasing `ENGINE_STATE` so we never block the CPAL callback.
    fn shutdown_and_join(mut self) {
        {
            let (lock, cvar) = &*self.ring;
            if let Ok(mut guard) = lock.lock() {
                guard.shutdown = true;
                cvar.notify_all();
            }
        }
        if let Some(handle) = self.decoder_thread.take() {
            let _ = handle.join();
        }
    }

    fn open(file_path: &str, replay_gain_db: Option<f64>, normalization_enabled: bool) -> Result<Self, String> {
        let resolved_path = crate::mp3_device::resolve_device_or_local_file_path(file_path)?;
        let path = Path::new(&resolved_path);
        let file = File::open(path).map_err(|e| format!("Failed to open audio file: {e}"))?;
        let mss_opts = MediaSourceStreamOptions { buffer_len: 256 * 1024 };
        let mss = MediaSourceStream::new(Box::new(file), mss_opts);

        let mut hint = Hint::new();
        if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            hint.with_extension(ext);
        }

        let fmt_opts = FormatOptions::default().seek_index_fill_period_ms(500);
        let meta_opts: MetadataOptions = Default::default();

        let mut format = symphonia::default::get_probe()
            .probe(&hint, mss, fmt_opts, meta_opts)
            .map_err(|e| format!("Unsupported container/format: {e}"))?;

        let track = format
            .default_track(TrackType::Audio)
            .ok_or_else(|| "No audio track found in file".to_string())?;

        let track_id = track.id;

        let audio_params = track
            .codec_params
            .as_ref()
            .and_then(|cp| cp.audio())
            .ok_or_else(|| "Missing audio codec parameters".to_string())?
            .clone();

        let mut sample_rate = audio_params.sample_rate.unwrap_or(44100);

        // Symphonia 0.6.1's WavReader leaves `track.time_base` as `None`, causing SeekTo::Time
        // to fail with SeekErrorKind::Unseekable. Fall back to `1 / sample_rate` so
        // `SeekTo::Timestamp` seeks accurately on WAV/PCM files (including Audio CD tracks).
        let time_base = track.time_base.or_else(|| {
            Some(TimeBase::new(
                std::num::NonZeroU32::new(1).unwrap(),
                std::num::NonZeroU32::new(sample_rate.max(1)).unwrap(),
            ))
        });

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
        let mut decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&audio_params, &dec_opts)
            .map_err(|e| format!("Unsupported audio codec: {e}"))?;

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

        // Pre-decode ~1 second synchronously off the audio thread so playback starts instantaneously
        let mut interleaved_scratch = Vec::with_capacity(16384);
        let mut initial_batch = Vec::with_capacity(PCM_INITIAL_PREFILL + 4096);
        let initial_eof = decode_frames_into(
            &mut format,
            &mut decoder,
            track_id,
            &mut sample_rate,
            &mut interleaved_scratch,
            &mut initial_batch,
            PCM_INITIAL_PREFILL,
        )?;

        let mut initial_fifo = VecDeque::with_capacity(PCM_RING_CAPACITY + PCM_DECODE_BATCH);
        initial_fifo.extend(initial_batch.drain(..));

        let ring = Arc::new((
            Mutex::new(PcmRing {
                fifo: initial_fifo,
                sample_rate,
                eof: initial_eof,
                shutdown: false,
                pending_seek: None,
            }),
            Condvar::new(),
        ));

        // Spawn dedicated background decoder thread that keeps a 4-second PCM cushion ahead of
        // playback completely outside the real-time CPAL audio callback.
        let ring_bg = ring.clone();
        let bg_sample_rate = sample_rate;
        let decoder_thread = std::thread::Builder::new()
            .name("classitunes-deck-decoder".to_string())
            .spawn(move || {
                let mut cur_sr = bg_sample_rate;
                let mut local_eof = initial_eof;
                let mut batch: Vec<(f32, f32)> = Vec::with_capacity(PCM_DECODE_BATCH + 4096);
                let (lock, cvar) = &*ring_bg;

                loop {
                    let seek_req = {
                        let Ok(mut guard) = lock.lock() else {
                            break;
                        };
                        if guard.shutdown {
                            break;
                        }
                        if let Some(target_secs) = guard.pending_seek.take() {
                            guard.fifo.clear();
                            guard.eof = false;
                            Some(target_secs)
                        } else if local_eof || guard.fifo.len() >= PCM_RING_CAPACITY {
                            // Ring is full or at EOF: sleep until consumer drains below low-water mark,
                            // a seek arrives, or shutdown is signaled.
                            let _ = cvar.wait_timeout(guard, std::time::Duration::from_millis(50));
                            continue;
                        } else {
                            None
                        }
                    };

                    if let Some(target_secs) = seek_req {
                        // Execute blocking disk seek + initial refill completely OUTSIDE any mutex
                        let _ = seek_symphonia_format(
                            &mut format,
                            &mut decoder,
                            track_id,
                            time_base,
                            duration_secs,
                            target_secs,
                        );
                        batch.clear();
                        local_eof = match decode_frames_into(
                            &mut format,
                            &mut decoder,
                            track_id,
                            &mut cur_sr,
                            &mut interleaved_scratch,
                            &mut batch,
                            PCM_DECODE_BATCH,
                        ) {
                            Ok(eof) => eof,
                            Err(_) => true,
                        };
                        if let Ok(mut guard) = lock.lock() {
                            if guard.shutdown {
                                break;
                            }
                            if guard.pending_seek.is_none() {
                                guard.fifo.extend(batch.drain(..));
                                guard.sample_rate = cur_sr;
                                guard.eof = local_eof;
                            }
                        }
                        continue;
                    }

                    // Decode next batch completely OUTSIDE any mutex
                    batch.clear();
                    local_eof = match decode_frames_into(
                        &mut format,
                        &mut decoder,
                        track_id,
                        &mut cur_sr,
                        &mut interleaved_scratch,
                        &mut batch,
                        PCM_DECODE_BATCH,
                    ) {
                        Ok(eof) => eof,
                        Err(_) => true,
                    };

                    if let Ok(mut guard) = lock.lock() {
                        if guard.shutdown {
                            break;
                        }
                        // If a seek arrived while we were decoding, discard this stale batch
                        if guard.pending_seek.is_some() {
                            batch.clear();
                            continue;
                        }
                        guard.fifo.extend(batch.drain(..));
                        guard.sample_rate = cur_sr;
                        guard.eof = local_eof;
                    } else {
                        break;
                    }
                }
            })
            .ok();

        Ok(Self {
            ring,
            decoder_thread,
            local_buf: VecDeque::with_capacity(LOCAL_PULL_CHUNK * 2),
            sample_rate,
            duration_secs,
            current_time_secs: 0.0,
            prev_src_sample: None,
            curr_src_sample: None,
            resample_pos: 0.0,
            eof: false,
            normalization_gain,
        })
    }

    /// Streams raw 44.1 kHz 16-bit stereo CDDA sectors directly from an optical drive
    /// in real time (no temporary WAV rip required). Starts playing after ~1s prefill.
    fn open_cdda(drive_path: &str, start_sector: u32, end_sector: u32) -> Result<Self, String> {
        if end_sector <= start_sector {
            return Err("Invalid Audio CD track sector range".to_string());
        }
        let mut reader = crate::cd_ripper::CddaStreamReader::open(drive_path)?;
        let sample_rate: u32 = 44100;
        let total_sectors = end_sector - start_sector;
        let duration_secs = (total_sectors as f64) / 75.0;

        const CHUNK_SECTORS: u32 = 20; // ~267ms of stereo CDDA per IOCTL
        const SECTOR_BYTES: usize = crate::cd_ripper::CDDA_SECTOR_BYTES_PUB;
        let mut raw_buf = vec![0u8; (CHUNK_SECTORS as usize) * SECTOR_BYTES];
        let mut cur_sector = start_sector;

        fn push_cdda_pcm(raw: &[u8], out: &mut Vec<(f32, f32)>) {
            for frame in raw.chunks_exact(4) {
                let l = i16::from_le_bytes([frame[0], frame[1]]) as f32 / 32768.0;
                let r = i16::from_le_bytes([frame[2], frame[3]]) as f32 / 32768.0;
                out.push((l, r));
            }
        }

        // Pre-read ~1.0 second (75 sectors) so playback begins within < 0.5s
        let mut initial_batch: Vec<(f32, f32)> = Vec::with_capacity(PCM_INITIAL_PREFILL + 12_000);
        let prefill_end = end_sector.min(start_sector.saturating_add(75));
        while cur_sector < prefill_end {
            let count = (prefill_end - cur_sector).min(CHUNK_SECTORS);
            let bytes = reader.read_sectors(cur_sector, count, &mut raw_buf)?;
            push_cdda_pcm(&raw_buf[..bytes], &mut initial_batch);
            cur_sector += count;
        }
        let initial_eof = cur_sector >= end_sector;

        let mut initial_fifo = VecDeque::with_capacity(PCM_RING_CAPACITY + 12_000);
        initial_fifo.extend(initial_batch.drain(..));

        let ring = Arc::new((
            Mutex::new(PcmRing {
                fifo: initial_fifo,
                sample_rate,
                eof: initial_eof,
                shutdown: false,
                pending_seek: None,
            }),
            Condvar::new(),
        ));

        let ring_bg = ring.clone();
        let decoder_thread = std::thread::Builder::new()
            .name("classitunes-cdda-reader".to_string())
            .spawn(move || {
                let mut local_eof = initial_eof;
                let mut batch: Vec<(f32, f32)> = Vec::with_capacity(12_000);
                let (lock, cvar) = &*ring_bg;

                loop {
                    let seek_req = {
                        let Ok(mut guard) = lock.lock() else {
                            break;
                        };
                        if guard.shutdown {
                            break;
                        }
                        if let Some(target_secs) = guard.pending_seek.take() {
                            guard.fifo.clear();
                            guard.eof = false;
                            Some(target_secs)
                        } else if local_eof || guard.fifo.len() >= PCM_RING_CAPACITY {
                            let _ = cvar.wait_timeout(guard, std::time::Duration::from_millis(40));
                            continue;
                        } else {
                            None
                        }
                    };

                    if let Some(target_secs) = seek_req {
                        let offset_sectors = ((target_secs.clamp(0.0, duration_secs) * 75.0).round() as u32)
                            .min(total_sectors);
                        cur_sector = start_sector.saturating_add(offset_sectors);
                        local_eof = cur_sector >= end_sector;
                        if local_eof {
                            if let Ok(mut guard) = lock.lock() {
                                if !guard.shutdown && guard.pending_seek.is_none() {
                                    guard.eof = true;
                                }
                            }
                            continue;
                        }
                    }

                    if cur_sector >= end_sector {
                        local_eof = true;
                        if let Ok(mut guard) = lock.lock() {
                            if !guard.shutdown && guard.pending_seek.is_none() {
                                guard.eof = true;
                            }
                        }
                        continue;
                    }

                    let count = (end_sector - cur_sector).min(CHUNK_SECTORS);
                    batch.clear();
                    match reader.read_sectors(cur_sector, count, &mut raw_buf) {
                        Ok(bytes) => {
                            push_cdda_pcm(&raw_buf[..bytes], &mut batch);
                            cur_sector += count;
                            local_eof = cur_sector >= end_sector;
                        }
                        Err(_) => {
                            local_eof = true;
                        }
                    }

                    if let Ok(mut guard) = lock.lock() {
                        if guard.shutdown {
                            break;
                        }
                        if guard.pending_seek.is_some() {
                            batch.clear();
                            continue;
                        }
                        guard.fifo.extend(batch.drain(..));
                        guard.eof = local_eof;
                    } else {
                        break;
                    }
                }
            })
            .ok();

        Ok(Self {
            ring,
            decoder_thread,
            local_buf: VecDeque::with_capacity(LOCAL_PULL_CHUNK * 2),
            sample_rate,
            duration_secs,
            current_time_secs: 0.0,
            prev_src_sample: None,
            curr_src_sample: None,
            resample_pos: 0.0,
            eof: false,
            normalization_gain: 1.0,
        })
    }

    fn seek(&mut self, seconds: f64) {
        let clamped = if self.duration_secs > 0.0 {
            seconds.clamp(0.0, self.duration_secs)
        } else {
            seconds.max(0.0)
        };
        self.local_buf.clear();
        self.prev_src_sample = None;
        self.curr_src_sample = None;
        self.resample_pos = 0.0;
        self.eof = false;
        self.current_time_secs = clamped;

        // Dispatch seek asynchronously to the background decoder thread so ENGINE_STATE
        // is never held across a blocking disk seek.
        let (lock, cvar) = &*self.ring;
        if let Ok(mut guard) = lock.lock() {
            guard.fifo.clear();
            guard.eof = false;
            guard.pending_seek = Some(clamped);
            cvar.notify_one();
        }
    }

    /// Pulls pre-decoded PCM frames from the background ring buffer into `local_buf`.
    /// Never performs disk I/O or decoding; holds the ring mutex only for microseconds.
    fn pull_from_ring(&mut self) {
        let (lock, cvar) = &*self.ring;
        let guard_opt = if self.local_buf.is_empty() {
            lock.lock().ok()
        } else {
            lock.try_lock().ok()
        };
        let Some(mut guard) = guard_opt else {
            return;
        };

        self.sample_rate = guard.sample_rate;
        let to_take = guard.fifo.len().min(LOCAL_PULL_CHUNK);
        if to_take > 0 {
            self.local_buf.extend(guard.fifo.drain(..to_take));
        }

        if guard.fifo.len() < PCM_RING_LOW_WATER && !guard.eof {
            cvar.notify_one();
        }

        self.eof = guard.eof && guard.fifo.is_empty() && guard.pending_seek.is_none();
    }

    /// Pull next stereo frame at output_sample_rate using fractional linear interpolation if rates differ or speed != 1.0.
    /// Runs on the real-time CPAL audio callback with ZERO disk I/O and ZERO Symphonia decoding.
    fn next_frame(&mut self, output_sample_rate: u32, speed: f64) -> Option<(f32, f32)> {
        if self.local_buf.len() < 2048 && !self.eof {
            self.pull_from_ring();
        }

        let speed = if speed > 0.05 { speed } else { 1.0 };

        if (speed - 1.0).abs() < 0.001 && (self.sample_rate == output_sample_rate || output_sample_rate == 0) {
            let sample = self.local_buf.pop_front()?;
            let dt = 1.0 / output_sample_rate.max(1) as f64;
            self.current_time_secs += dt;
            return Some(sample);
        }

        // Fractional linear interpolation between source sample rate (e.g. 44100 Hz)
        // and device output sample rate (e.g. 48000 Hz), scaled by playback speed.
        let step = (self.sample_rate as f64 / output_sample_rate.max(1) as f64) * speed;

        if self.prev_src_sample.is_none() {
            self.prev_src_sample = self.local_buf.pop_front();
        }
        if self.curr_src_sample.is_none() {
            self.curr_src_sample = self.local_buf.pop_front().or(self.prev_src_sample);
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
            if self.local_buf.len() < 1024 && !self.eof {
                self.pull_from_ring();
            }
            if let Some(next_s) = self.local_buf.pop_front() {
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
        self.eof && self.local_buf.is_empty() && self.prev_src_sample.is_none()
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
        let gain_mult = if self.audio_gain_enabled {
            10.0_f32.powf(self.audio_gain_db.clamp(0.0, 12.0) / 20.0)
        } else {
            1.0
        };
        let master_gain = self.volume * gain_mult;

        // Check once per audio buffer whether the Visualizer modal has recently polled.
        // Skipping per-sample VecDeque push/pop when the Visualizer is closed saves ~44,100+
        // ring-buffer operations per second on older CPUs.
        let vis_active = is_visualizer_recently_active();
        if !vis_active && !self.visualizer_ring.is_empty() {
            self.visualizer_ring.clear();
        }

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
            let final_l = (eq_l * master_gain).clamp(-1.0, 1.0);
            let final_r = (eq_r * master_gain).clamp(-1.0, 1.0);
            self.last_rendered_sample = (final_l, final_r);

            let mono = 0.5 * (final_l + final_r);
            if vis_active {
                if self.visualizer_ring.len() >= 256 {
                    self.visualizer_ring.pop_front();
                }
                self.visualizer_ring.push_back(mono);
            }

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
    wake_audio_stream_monitor();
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
                            let mut stream_is_paused = false;

                            // Keep stream alive until an output device error, unplug, or default device switch occurs.
                            // Pause the CPAL hardware stream when playback is paused/idle to eliminate ~50–100 Hz
                            // real-time callback wakeups on older CPUs, waking immediately via STREAM_WAKE on play/resume.
                            while !stream_error_flag.load(std::sync::atomic::Ordering::SeqCst) {
                                let want_paused = ATOMIC_PAUSED.load(std::sync::atomic::Ordering::Relaxed);
                                if want_paused && !stream_is_paused {
                                    let _ = stream.pause();
                                    stream_is_paused = true;
                                } else if !want_paused && stream_is_paused {
                                    let _ = stream.play();
                                    stream_is_paused = false;
                                }

                                let wait_ms = if stream_is_paused { 500 } else { 250 };
                                wait_audio_stream_monitor(std::time::Duration::from_millis(wait_ms));

                                // Immediately re-check pause state after wakeup so Play/Resume has <0.1ms latency
                                let now_paused = ATOMIC_PAUSED.load(std::sync::atomic::Ordering::Relaxed);
                                if !now_paused && stream_is_paused {
                                    let _ = stream.play();
                                    stream_is_paused = false;
                                }

                                // Proactive device migration: when frontend signals `devicechange`, verify the
                                // default output device actually changed before tearing down the active stream.
                                // This prevents spurious USB/webcam/HDMI `devicechange` events from causing
                                // mid-track audio pauses while preserving immediate Bluetooth auto-switching.
                                let refresh_signaled = DEVICE_REFRESH_REQUESTED.swap(false, std::sync::atomic::Ordering::SeqCst);

                                // Periodic device check: every ~2s while playing (8 * 250ms),
                                // or every ~4s while paused/idle (8 * 500ms) to cut WASAPI/ALSA enumeration overhead.
                                poll_counter = poll_counter.wrapping_add(1);
                                if refresh_signaled || poll_counter % 8 == 0 {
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

static CD_PLAY_GEN: AtomicU64 = AtomicU64::new(0);
static LEGACY_CD_CACHE_CLEANED: AtomicBool = AtomicBool::new(false);
static STREAM_WAKE: OnceLock<(Mutex<u64>, Condvar)> = OnceLock::new();

fn wake_audio_stream_monitor() {
    let (lock, cvar) = STREAM_WAKE.get_or_init(|| (Mutex::new(0), Condvar::new()));
    if let Ok(mut seq) = lock.lock() {
        *seq = seq.wrapping_add(1);
        cvar.notify_all();
    }
}

fn wait_audio_stream_monitor(timeout: std::time::Duration) {
    let (lock, cvar) = STREAM_WAKE.get_or_init(|| (Mutex::new(0), Condvar::new()));
    if let Ok(guard) = lock.lock() {
        let _ = cvar.wait_timeout(guard, timeout);
    } else {
        std::thread::sleep(timeout);
    }
}

#[tauri::command]
pub fn native_audio_play(file_path: String, replay_gain_db: Option<f64>) -> Result<NativeAudioState, String> {
    CD_PLAY_GEN.fetch_add(1, Ordering::SeqCst);
    let state_arc = get_engine_state()?;
    let norm_enabled = {
        let guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
        guard.normalization_enabled
    };

    let deck = DeckDecoder::open(&file_path, replay_gain_db, norm_enabled)?;
    let duration = deck.duration_secs;

    let (old_deck, old_xf) = {
        let mut guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
        let prev_xf = guard.crossfade.take();
        let prev_deck = guard.active_deck.replace(deck);
        guard.paused = false;
        guard.ended_flag = false;
        ATOMIC_ENDED.store(false, Ordering::Release);
        publish_atomic_state(0.0, duration, false, false);
        (prev_deck, prev_xf)
    };
    wake_audio_stream_monitor();
    // Drop old decks outside ENGINE_STATE lock (non-blocking Drop signals decoder threads to exit)
    drop(old_deck);
    drop(old_xf);

    Ok(NativeAudioState {
        current_time: 0.0,
        duration,
        paused: false,
        ended: false,
    })
}

/// Streams an Audio CD track directly in real time (CDDA sectors on Windows/Linux, native .aiff on macOS).
/// Joins any previous CD reader thread first so two threads never contend on the optical drive.
#[tauri::command]
pub async fn native_audio_play_cd_track(
    drive_path: String,
    start_sector: u32,
    end_sector: u32,
    aiff_path: Option<String>,
) -> Result<NativeAudioState, String> {
    let my_gen = CD_PLAY_GEN.fetch_add(1, Ordering::SeqCst) + 1;

    if !LEGACY_CD_CACHE_CLEANED.swap(true, Ordering::Relaxed) {
        std::thread::spawn(crate::cd_ripper::cleanup_legacy_cd_play_cache);
    }

    tauri::async_runtime::spawn_blocking(move || {
        let state_arc = get_engine_state()?;

        // Stop and join any active deck BEFORE opening the optical drive so a prior CD track's
        // reader thread releases its OS handle cleanly and never thrashes the laser.
        let (old_deck, old_xf, norm_enabled) = {
            let mut guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
            let prev_xf = guard.crossfade.take();
            let prev_deck = guard.active_deck.take();
            guard.paused = true;
            guard.ended_flag = false;
            ATOMIC_ENDED.store(false, Ordering::Release);
            (prev_deck, prev_xf, guard.normalization_enabled)
        };
        if let Some(d) = old_deck {
            d.shutdown_and_join();
        }
        if let Some(xf) = old_xf {
            xf.outgoing_deck.shutdown_and_join();
        }

        if CD_PLAY_GEN.load(Ordering::SeqCst) != my_gen {
            return Err("CD playback superseded by newer request".to_string());
        }

        let deck = if let Some(ref aiff) = aiff_path {
            if Path::new(aiff).exists() {
                DeckDecoder::open(aiff, None, norm_enabled)?
            } else {
                DeckDecoder::open_cdda(&drive_path, start_sector, end_sector)?
            }
        } else {
            DeckDecoder::open_cdda(&drive_path, start_sector, end_sector)?
        };

        if CD_PLAY_GEN.load(Ordering::SeqCst) != my_gen {
            deck.shutdown_and_join();
            return Err("CD playback superseded by newer request".to_string());
        }

        let duration = deck.duration_secs;
        let (prev_deck2, prev_xf2) = {
            let mut guard = state_arc.lock().map_err(|_| "Mutex poisoned")?;
            let prev_xf = guard.crossfade.take();
            let prev_deck = guard.active_deck.replace(deck);
            guard.paused = false;
            guard.ended_flag = false;
            ATOMIC_ENDED.store(false, Ordering::Release);
            publish_atomic_state(0.0, duration, false, false);
            (prev_deck, prev_xf)
        };
        wake_audio_stream_monitor();
        drop(prev_deck2);
        drop(prev_xf2);

        Ok(NativeAudioState {
            current_time: 0.0,
            duration,
            paused: false,
            ended: false,
        })
    })
    .await
    .map_err(|e| format!("CD playback task failed: {e}"))?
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
    drop(guard);
    wake_audio_stream_monitor();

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
    wake_audio_stream_monitor();
    Ok(())
}

#[tauri::command]
pub fn native_audio_stop() -> Result<(), String> {
    CD_PLAY_GEN.fetch_add(1, Ordering::SeqCst);
    let (old_deck, old_xf) = if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(mut guard) = state_arc.lock() {
            guard.paused = true;
            let d = guard.active_deck.take();
            let xf = guard.crossfade.take();
            guard.ended_flag = false;
            guard.visualizer_ring.clear();
            ATOMIC_ENDED.store(false, Ordering::Release);
            publish_atomic_state(0.0, 0.0, true, false);
            (d, xf)
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    // Join decoder threads AFTER releasing ENGINE_STATE so OS file handles are deterministically
    // closed before callers (e.g. metadata tag writers on Windows) open the file for writing.
    if let Some(d) = old_deck {
        d.shutdown_and_join();
    }
    if let Some(xf) = old_xf {
        xf.outgoing_deck.shutdown_and_join();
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

static CACHED_FFT_256: OnceLock<Arc<dyn rustfft::Fft<f32>>> = OnceLock::new();
static PREV_FFT_BINS: OnceLock<Mutex<[f32; 128]>> = OnceLock::new();
static VIS_EPOCH: OnceLock<std::time::Instant> = OnceLock::new();
static VIS_LAST_POLL_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[inline]
fn mark_visualizer_polled() {
    let epoch = VIS_EPOCH.get_or_init(std::time::Instant::now);
    let ms = epoch.elapsed().as_millis() as u64 + 1;
    VIS_LAST_POLL_MS.store(ms, std::sync::atomic::Ordering::Relaxed);
}

#[inline]
fn is_visualizer_recently_active() -> bool {
    let last = VIS_LAST_POLL_MS.load(std::sync::atomic::Ordering::Relaxed);
    if last == 0 {
        return false;
    }
    let Some(epoch) = VIS_EPOCH.get() else {
        return false;
    };
    let now = epoch.elapsed().as_millis() as u64 + 1;
    now.saturating_sub(last) < 2000
}

#[tauri::command]
pub fn native_audio_get_visualizer() -> NativeVisualizerFrame {
    mark_visualizer_polled();
    let mut frequency_bins = vec![0u8; 128];
    let mut waveform_bins = vec![128u8; 256];

    // Copy 256 mono samples out of ENGINE_STATE and drop the audio lock immediately
    // so FFT computation never contends with the real-time CPAL audio callback.
    let mut samples = [0.0_f32; 256];
    let mut has_active_samples = false;

    if let Some(state_arc) = ENGINE_STATE.get() {
        if let Ok(guard) = state_arc.lock() {
            if !guard.paused && !guard.visualizer_ring.is_empty() {
                for (i, &s) in guard.visualizer_ring.iter().take(256).enumerate() {
                    samples[i] = s;
                }
                has_active_samples = true;
            }
        }
    }

    let prev_bins_mutex = PREV_FFT_BINS.get_or_init(|| Mutex::new([0.0_f32; 128]));

    if !has_active_samples {
        if let Ok(mut prev_bins) = prev_bins_mutex.lock() {
            for i in 0..128 {
                prev_bins[i] *= 0.8;
                frequency_bins[i] = prev_bins[i] as u8;
            }
        }
        return NativeVisualizerFrame {
            frequency_bins,
            waveform_bins,
        };
    }

    for i in 0..256 {
        waveform_bins[i] = ((samples[i] * 0.5 + 0.5) * 255.0).clamp(0.0, 255.0) as u8;
    }

    // Apply Hann window and run 256-point FFT using cached plan (zero allocation, outside audio lock)
    let mut buffer = [Complex { re: 0.0_f32, im: 0.0_f32 }; 256];
    for i in 0..256 {
        let window = 0.5 * (1.0 - (2.0 * PI * i as f32 / 255.0).cos());
        buffer[i].re = samples[i] * window;
    }

    let fft = CACHED_FFT_256.get_or_init(|| {
        let mut planner = FftPlanner::<f32>::new();
        planner.plan_fft_forward(256)
    });
    fft.process(&mut buffer);

    // Convert first 128 bins to dB scale matching WebAudio AnalyserNode [-100dB .. -30dB] -> [0..255]
    if let Ok(mut prev_bins) = prev_bins_mutex.lock() {
        for i in 0..128 {
            let mag = (buffer[i].re * buffer[i].re + buffer[i].im * buffer[i].im).sqrt() / 128.0;
            let db = 20.0 * mag.max(1e-6).log10();
            let normalized = ((db - (-100.0)) / ((-30.0) - (-100.0))).clamp(0.0, 1.0) * 255.0;
            let smoothed = prev_bins[i] * 0.65 + normalized * 0.35;
            prev_bins[i] = smoothed;
            frequency_bins[i] = smoothed as u8;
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

    #[test]
    fn test_wav_seeking_past_midpoint() {
        use std::io::Write;
        // Create a 10-second 44.1kHz 16-bit stereo WAV file where the first 5s has amplitude ~0.2
        // and the second 5s (5s..10s) has amplitude ~0.8, so we can verify seeking actually lands
        // past the 50% mark and continues playing without premature EOF.
        let tmp = std::env::temp_dir().join(format!("classitunes_wav_seek_test_{}.wav", std::process::id()));
        let sr = 44100u32;
        let total_frames = sr * 10;
        let data_bytes = total_frames * 4;
        {
            let mut f = std::io::BufWriter::new(File::create(&tmp).unwrap());
            f.write_all(b"RIFF").unwrap();
            f.write_all(&(36u32 + data_bytes).to_le_bytes()).unwrap();
            f.write_all(b"WAVEfmt ").unwrap();
            f.write_all(&16u32.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&2u16.to_le_bytes()).unwrap();
            f.write_all(&sr.to_le_bytes()).unwrap();
            f.write_all(&(sr * 4).to_le_bytes()).unwrap();
            f.write_all(&4u16.to_le_bytes()).unwrap();
            f.write_all(&16u16.to_le_bytes()).unwrap();
            f.write_all(b"data").unwrap();
            f.write_all(&data_bytes.to_le_bytes()).unwrap();
            let low = (0.2_f32 * 32767.0) as i16;
            let high = (0.8_f32 * 32767.0) as i16;
            for i in 0..total_frames {
                let s = if i < sr * 5 { low } else { high };
                f.write_all(&s.to_le_bytes()).unwrap();
                f.write_all(&s.to_le_bytes()).unwrap();
            }
            f.flush().unwrap();
        }

        let path_str = tmp.to_string_lossy().to_string();
        let mut deck = DeckDecoder::open(&path_str, None, false).expect("open WAV deck");
        assert!((deck.duration_secs - 10.0).abs() < 0.05, "duration={}", deck.duration_secs);

        // Seek to 7.5s (75% of track)
        deck.seek(7.5);
        std::thread::sleep(std::time::Duration::from_millis(80));
        let frame = deck.next_frame(44100, 1.0).expect("should have decoded frame after 75% seek");
        assert!(frame.0 > 0.7, "expected second-half amplitude (~0.8), got {}", frame.0);
        assert!(!deck.is_finished(), "deck must not prematurely finish after 75% seek");

        // Seek back to 2.0s (20% of track)
        deck.seek(2.0);
        std::thread::sleep(std::time::Duration::from_millis(80));
        let frame2 = deck.next_frame(44100, 1.0).expect("should have decoded frame after 20% seek");
        assert!(frame2.0 < 0.3 && frame2.0 > 0.1, "expected first-half amplitude (~0.2), got {}", frame2.0);

        deck.shutdown_and_join();
        let _ = std::fs::remove_file(&tmp);
    }
}
