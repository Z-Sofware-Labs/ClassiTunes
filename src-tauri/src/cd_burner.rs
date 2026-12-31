// Cross-platform Audio CD (Red Book CD-DA) & MP3 CD (ISO-9660/Joliet) Burning Engine
// - Windows: Native Win32 COM IMAPIv2 (MsftDiscMaster2 / MsftDiscRecorder2 / MsftDiscFormat2TrackAtOnce / MsftDiscFormat2Data)
// - macOS:   Native `drutil burn -audio` / `drutil burn -iso9660 -joliet`
// - Linux:   Standard `wodim` / `cdrecord` + `genisoimage` / `xorriso`

use crate::transcoder::{transcode_audio_file, TranscodeOptions, TranscodeTargetFormat};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

const CDDA_SECTOR_BYTES: usize = 2352;
const CDDA_SAMPLE_RATE: u32 = 44100;

pub(crate) static CD_BURN_ABORT_REQUESTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdBurnerDrive {
    pub id: String,
    pub device_path: String,
    pub name: String,
    pub media_present: bool,
    pub media_writable: bool,
    pub media_type: String,
    pub free_mb: u64,
    pub max_audio_minutes: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdBurnTrackInput {
    pub file_path: String,
    pub title: String,
    pub artist: String,
    pub duration_secs: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdBurnPayload {
    pub burner_id: String,
    pub device_path: String,
    pub disc_format: String, // "AUDIO_CD" | "MP3_CD"
    pub disc_title: String,
    pub write_speed: u32,    // 0 = max, else 4, 8, 16, 24
    pub gap_seconds: u32,    // 0 or 2
    pub eject_after: bool,
    pub tracks: Vec<CdBurnTrackInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdBurnProgressEvent {
    pub phase: String, // "preparing" | "burning" | "finalizing" | "complete" | "error"
    pub current_index: usize,
    pub total_tracks: usize,
    pub current_title: String,
    pub percent: u8,
    pub message: String,
    pub is_complete: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdBurnResult {
    pub success: bool,
    pub cancelled: bool,
    pub burned_tracks: usize,
    pub error: Option<String>,
}

fn sanitize_burn_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "Track".to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

fn sanitize_iso_volume_label(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == ' ' || *c == '_' || *c == '-')
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "ClassiTunes CD".to_string()
    } else {
        trimmed.chars().take(16).collect()
    }
}

/// Decodes any Symphonia-supported audio file (FLAC, MP3, M4A, OGG, WAV, ALAC, etc.)
/// into exact Red Book CD-DA format: 44.1 kHz, 16-bit signed little-endian stereo PCM,
/// optionally wrapped in a 44-byte RIFF WAV header (`include_wav_header = true`) or raw headerless
/// PCM (`include_wav_header = false`, used by Windows IMAPIv2 `AddAudioTrack`), and padded to an
/// exact multiple of 2352 bytes (1 CD-DA sector = 588 stereo frames) with optional trailing gap silence.
pub fn decode_track_to_cdda(
    src: &Path,
    dest: &Path,
    include_wav_header: bool,
    trailing_gap_secs: u32,
) -> Result<u64, String> {
    use symphonia::core::codecs::audio::AudioDecoderOptions;
    use symphonia::core::formats::probe::Hint;
    use symphonia::core::formats::{FormatOptions, TrackType};
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;

    let src_file = File::open(src).map_err(|e| format!("Failed to open '{}': {e}", src.display()))?;
    let mss = MediaSourceStream::new(Box::new(src_file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = src.extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }

    let mut format = symphonia::default::get_probe()
        .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
        .map_err(|e| format!("Unsupported audio format for '{}': {e}", src.display()))?;

    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| format!("No audio track found in '{}'", src.display()))?;
    let track_id = track.id;
    let audio_params = track
        .codec_params
        .as_ref()
        .and_then(|cp| cp.audio())
        .ok_or_else(|| "Missing audio codec parameters".to_string())?
        .clone();

    let src_sr = audio_params.sample_rate.unwrap_or(CDDA_SAMPLE_RATE);
    let src_ch = audio_params.channels.as_ref().map(|c| c.count()).unwrap_or(2);

    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(&audio_params, &AudioDecoderOptions::default())
        .map_err(|e| format!("Unsupported audio codec: {e}"))?;

    let mut stereo_src: Vec<(f32, f32)> = Vec::new();
    let mut scratch: Vec<f32> = Vec::new();

    loop {
        if CD_BURN_ABORT_REQUESTED.load(Ordering::SeqCst) {
            return Err("Burn cancelled by user".to_string());
        }
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(_) => break,
        };
        if packet.track_id != track_id {
            continue;
        }
        if let Ok(decoded) = decoder.decode(&packet) {
            let frames = decoded.frames();
            if frames == 0 || decoded.num_planes() == 0 {
                continue;
            }
            let total_samples = decoded.samples_interleaved();
            scratch.resize(total_samples, 0.0);
            decoded.copy_to_slice_interleaved(&mut scratch);

            if src_ch == 1 {
                for &s in &scratch {
                    stereo_src.push((s, s));
                }
            } else {
                let stride = src_ch.max(2);
                for chunk in scratch.chunks(stride) {
                    let l = chunk.first().copied().unwrap_or(0.0);
                    let r = chunk.get(1).copied().unwrap_or(l);
                    stereo_src.push((l, r));
                }
            }
        }
    }

    if stereo_src.is_empty() {
        return Err(format!("No audio samples decoded from '{}'", src.display()));
    }

    // Resample to 44,100 Hz if needed via linear interpolation
    let mut pcm_i16: Vec<i16> = Vec::new();
    if src_sr == CDDA_SAMPLE_RATE {
        pcm_i16.reserve(stereo_src.len() * 2);
        for (l, r) in stereo_src {
            pcm_i16.push((l.clamp(-1.0, 1.0) * 32767.0) as i16);
            pcm_i16.push((r.clamp(-1.0, 1.0) * 32767.0) as i16);
        }
    } else {
        let ratio = src_sr as f64 / CDDA_SAMPLE_RATE as f64;
        let out_frames = ((stereo_src.len() as f64) / ratio).round() as usize;
        pcm_i16.reserve(out_frames * 2);
        let max_idx = stereo_src.len() - 1;
        for i in 0..out_frames {
            let pos = i as f64 * ratio;
            let idx = (pos as usize).min(max_idx);
            let next = (idx + 1).min(max_idx);
            let frac = (pos - idx as f64) as f32;
            let (l0, r0) = stereo_src[idx];
            let (l1, r1) = stereo_src[next];
            let l = l0 + (l1 - l0) * frac;
            let r = r0 + (r1 - r0) * frac;
            pcm_i16.push((l.clamp(-1.0, 1.0) * 32767.0) as i16);
            pcm_i16.push((r.clamp(-1.0, 1.0) * 32767.0) as i16);
        }
    }

    // Append optional silence gap between tracks
    if trailing_gap_secs > 0 {
        let gap_samples = (trailing_gap_secs as usize) * (CDDA_SAMPLE_RATE as usize) * 2;
        pcm_i16.resize(pcm_i16.len() + gap_samples, 0);
    }

    // Pad to an exact multiple of 2352 bytes (1176 i16 samples = 588 stereo frames = 1 CD-DA sector)
    let raw_bytes = pcm_i16.len() * 2;
    let rem = raw_bytes % CDDA_SECTOR_BYTES;
    if rem != 0 {
        let pad_bytes = CDDA_SECTOR_BYTES - rem;
        pcm_i16.resize(pcm_i16.len() + pad_bytes / 2, 0);
    }

    let final_pcm_bytes = (pcm_i16.len() * 2) as u64;

    if let Some(parent) = dest.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let out_file = File::create(dest).map_err(|e| format!("Failed creating '{}': {e}", dest.display()))?;
    let mut writer = BufWriter::with_capacity(256 * 1024, out_file);

    if include_wav_header {
        let data_len = final_pcm_bytes as u32;
        let riff_len = 36u32.saturating_add(data_len);
        writer.write_all(b"RIFF").map_err(|e| e.to_string())?;
        writer.write_all(&riff_len.to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(b"WAVEfmt ").map_err(|e| e.to_string())?;
        writer.write_all(&16u32.to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(&1u16.to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(&2u16.to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(&CDDA_SAMPLE_RATE.to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(&(CDDA_SAMPLE_RATE * 4).to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(&4u16.to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(&16u16.to_le_bytes()).map_err(|e| e.to_string())?;
        writer.write_all(b"data").map_err(|e| e.to_string())?;
        writer.write_all(&data_len.to_le_bytes()).map_err(|e| e.to_string())?;
    }

    for sample in pcm_i16 {
        writer.write_all(&sample.to_le_bytes()).map_err(|e| e.to_string())?;
    }
    writer.flush().map_err(|e| format!("Flush failed: {e}"))?;
    Ok(final_pcm_bytes)
}

// ============================================================================
// Windows Implementation (Native Win32 COM IMAPIv2 — zero external tools)
// ============================================================================

#[cfg(target_os = "windows")]
mod platform_burner {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x08000000;

    /// Fast (<0.2 ms) Win32 optical drive + media-presence fingerprint.
    /// Returns sorted `(drive_letter, media_present)` pairs with zero subprocesses.
    fn optical_drives_fingerprint() -> Vec<(String, bool)> {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, GENERIC_READ};
        use windows::Win32::Storage::FileSystem::{
            CreateFileW, GetDriveTypeW, GetLogicalDriveStringsW, FILE_SHARE_READ, FILE_SHARE_WRITE,
            OPEN_EXISTING,
        };
        use windows::Win32::System::IO::DeviceIoControl;

        const DRIVE_CDROM: u32 = 5;
        const IOCTL_STORAGE_CHECK_VERIFY2: u32 = 0x002D0800;

        let mut buf = vec![0u16; 512];
        let len = unsafe { GetLogicalDriveStringsW(Some(&mut buf)) } as usize;
        if len == 0 || len > buf.len() {
            return Vec::new();
        }
        let mut drives = Vec::new();
        for slice in buf[..len].split(|&c| c == 0) {
            if slice.is_empty() {
                continue;
            }
            let mut w = slice.to_vec();
            w.push(0);
            if unsafe { GetDriveTypeW(PCWSTR(w.as_ptr())) } != DRIVE_CDROM {
                continue;
            }
            let drive_str = String::from_utf16_lossy(slice);
            let letter = match drive_str.chars().find(|c| c.is_ascii_alphabetic()) {
                Some(c) => c.to_ascii_uppercase(),
                None => continue,
            };
            let dev_path = format!(r"\\.\{letter}:");
            let dev_w: Vec<u16> = std::ffi::OsStr::new(&dev_path)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let media_present = unsafe {
                if let Ok(handle) = CreateFileW(
                    PCWSTR(dev_w.as_ptr()),
                    GENERIC_READ.0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    None,
                    OPEN_EXISTING,
                    Default::default(),
                    None,
                ) {
                    let mut bytes_ret = 0u32;
                    let ok = DeviceIoControl(
                        handle,
                        IOCTL_STORAGE_CHECK_VERIFY2,
                        None,
                        0,
                        None,
                        0,
                        Some(&mut bytes_ret),
                        None,
                    )
                    .is_ok();
                    let _ = CloseHandle(handle);
                    ok
                } else {
                    false
                }
            };
            drives.push((format!("{letter}:"), media_present));
        }
        drives
    }

    fn burner_cache() -> &'static std::sync::Mutex<Option<(Vec<(String, bool)>, std::time::Instant, Vec<CdBurnerDrive>)>> {
        static CACHE: std::sync::OnceLock<
            std::sync::Mutex<Option<(Vec<(String, bool)>, std::time::Instant, Vec<CdBurnerDrive>)>>,
        > = std::sync::OnceLock::new();
        CACHE.get_or_init(|| std::sync::Mutex::new(None))
    }

    fn burner_probe_lock() -> &'static std::sync::Mutex<()> {
        static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| std::sync::Mutex::new(()))
    }

    pub fn list_cd_burners() -> Vec<CdBurnerDrive> {
        // Never allow overlapping IMAPI2 PowerShell probes against a spinning/unreadable optical drive.
        let Ok(_probe_guard) = burner_probe_lock().try_lock() else {
            return burner_cache()
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|(_, _, d)| d.clone()))
                .unwrap_or_default();
        };
        // Fast <0.2ms Win32 check: skip spawning PowerShell/IMAPIv2 completely if no optical drive is attached
        // or if the attached optical drives & media-presence state have not changed since the last probe.
        let fp = optical_drives_fingerprint();
        if fp.is_empty() {
            if let Ok(mut guard) = burner_cache().lock() {
                *guard = None;
            }
            return Vec::new();
        }
        if let Ok(guard) = burner_cache().lock() {
            if let Some((ref cached_fp, ts, ref cached_drives)) = *guard {
                if cached_fp == &fp && ts.elapsed() < std::time::Duration::from_secs(60) {
                    return cached_drives.clone();
                }
            }
        }
        let ps_script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$results = @()
try {
    $master = New-Object -ComObject IMAPI2.MsftDiscMaster2
    $count = $master.Count
    for ($i = 0; $i -lt $count; $i++) {
        $uid = $master.Item($i)
        $rec = New-Object -ComObject IMAPI2.MsftDiscRecorder2
        $rec.InitializeDiscRecorder($uid)
        $vendor = ($rec.VendorId -as [string]).Trim()
        $product = ($rec.ProductId -as [string]).Trim()
        $paths = @($rec.VolumePathNames)
        $drivePath = if ($paths.Count -gt 0 -and $paths[0]) { ($paths[0] -as [string]).TrimEnd('\') } else { "Drive $i" }
        $name = ("$vendor $product").Trim()
        if (-not $name) { $name = "Optical Burner ($drivePath)" } else { $name = "$name ($drivePath)" }

        $mediaPresent = $false
        $mediaWritable = $false
        $mediaType = "No Disc"
        $freeMb = 0
        $maxAudioMin = 80

        try {
            $dataFmt = New-Object -ComObject IMAPI2.MsftDiscFormat2Data
            $dataFmt.Recorder = $rec
            $dataFmt.ClientName = "ClassiTunes"
            $mType = [int]$dataFmt.CurrentPhysicalMediaType
            if ($mType -gt 0) {
                $mediaPresent = $true
                $mediaType = switch ($mType) {
                    1 { "CD-ROM" }
                    2 { "CD-R" }
                    3 { "CD-RW" }
                    4 { "DVD-ROM" }
                    5 { "DVD-RAM" }
                    6 { "DVD+R" }
                    7 { "DVD+RW" }
                    10 { "DVD-R" }
                    11 { "DVD-RW" }
                    default { "Optical Disc" }
                }
                if ($dataFmt.MediaHeuristicallyBlank -or $dataFmt.MediaPhysicallyBlank -or (-not $dataFmt.MediaClosed)) {
                    $mediaWritable = ($mType -eq 2 -or $mType -eq 3 -or $mType -eq 6 -or $mType -eq 7 -or $mType -eq 10 -or $mType -eq 11)
                }
                $freeSectors = [long]$dataFmt.FreeSectorsOnMedia
                if ($freeSectors -gt 0) {
                    $freeMb = [math]::Floor(($freeSectors * 2048) / (1024 * 1024))
                    $maxAudioMin = [math]::Min(99, [math]::Floor($freeSectors / (75 * 60)))
                }
            }
        } catch {}

        $results += [PSCustomObject]@{
            id = $uid
            devicePath = $drivePath
            name = $name
            mediaPresent = $mediaPresent
            mediaWritable = $mediaWritable
            mediaType = $mediaType
            freeMb = $freeMb
            maxAudioMinutes = if ($maxAudioMin -gt 0) { $maxAudioMin } else { 80 }
        }
    }
} catch {}
if ($results.Count -eq 0) {
    Write-Output "[]"
} else {
    ConvertTo-Json -InputObject @($results) -Compress
}
"#;

        // Spawn with a hard 6-second timeout so a scratched/unreadable CD in IMAPIv2 can never hang the app.
        let mut child = match Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps_script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(_) => return Vec::new(),
        };

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(6);
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break Some(st),
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
            }
        };

        let Some(status) = status else {
            return Vec::new();
        };
        if !status.success() {
            return Vec::new();
        }
        let mut stdout_buf = String::new();
        if let Some(mut out_pipe) = child.stdout.take() {
            let _ = std::io::Read::read_to_string(&mut out_pipe, &mut stdout_buf);
        }
        let trimmed = stdout_buf.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let parsed = serde_json::from_str::<Vec<CdBurnerDrive>>(trimmed).unwrap_or_default();
        if let Ok(mut guard) = burner_cache().lock() {
            *guard = Some((fp, std::time::Instant::now(), parsed.clone()));
        }
        parsed
    }

    pub fn burn_audio_cd(
        app: &AppHandle,
        burner_id: &str,
        pcm_files: &[(PathBuf, String)],
        write_speed: u32,
        eject_after: bool,
    ) -> Result<(), String> {
        // Write a manifest file of raw PCM track paths so PowerShell reads them cleanly without quoting issues
        let manifest_path = pcm_files
            .first()
            .and_then(|(p, _)| p.parent())
            .unwrap_or_else(|| Path::new("."))
            .join("burn_manifest.txt");
        {
            let mut f = File::create(&manifest_path).map_err(|e| format!("Manifest error: {e}"))?;
            for (p, title) in pcm_files {
                writeln!(f, "{}|{}", p.to_string_lossy(), title.replace('|', " "))
                    .map_err(|e| format!("Manifest write error: {e}"))?;
            }
        }

        let ps_script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"

$uid = $env:CT_BURN_UID
$manifestPath = $env:CT_BURN_MANIFEST
$speedX = [int]$env:CT_BURN_SPEED
$ejectAfter = ($env:CT_BURN_EJECT -eq "1")

Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class ImapiStreamHelper {
    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    public static extern void SHCreateStreamOnFileEx(
        string pszFile,
        uint grfMode,
        uint dwAttributes,
        bool fCreate,
        IStream pstmTemplate,
        out IStream ppstm
    );

    public static IStream OpenReadStream(string path) {
        IStream stm;
        // STGM_READ (0x0) | STGM_SHARE_DENY_WRITE (0x20)
        SHCreateStreamOnFileEx(path, 0x00000020, 0, false, null, out stm);
        return stm;
    }
}
"@

$lines = Get-Content -Path $manifestPath -Encoding UTF8 | Where-Object { $_.Trim().Length -gt 0 }
$total = $lines.Count
if ($total -eq 0) { throw "No tracks to burn." }

$rec = New-Object -ComObject IMAPI2.MsftDiscRecorder2
$rec.InitializeDiscRecorder($uid)

$tao = New-Object -ComObject IMAPI2.MsftDiscFormat2TrackAtOnce
$tao.Recorder = $rec
$tao.ClientName = "ClassiTunes"

if (-not $tao.IsRecorderSupported($rec)) {
    throw "Selected optical drive does not support Audio CD (Track-At-Once) burning."
}
if (-not $tao.IsCurrentMediaSupported($rec)) {
    throw "No writable blank CD-R/CD-RW disc detected in the drive."
}

if ($speedX -gt 0) {
    # 1x Audio CD = 75 sectors/sec
    $targetSectorsPerSec = $speedX * 75
    try { $tao.SetWriteSpeed($targetSectorsPerSec, $false) } catch {}
}

Write-Output "PROGRESS|burning|0|$total|Preparing disc lead-in…|5"
$tao.PrepareMedia()

try {
    $idx = 0
    foreach ($line in $lines) {
        $idx++
        $parts = $line.Split('|', 2)
        $pcmPath = $parts[0]
        $title = if ($parts.Length -gt 1) { $parts[1] } else { "Track $idx" }
        $pct = [math]::Min(92, [math]::Floor((($idx - 1) / [double]$total) * 85) + 8)
        Write-Output "PROGRESS|burning|$idx|$total|$title|$pct"

        $stm = [ImapiStreamHelper]::OpenReadStream($pcmPath)
        try {
            $tao.AddAudioTrack($stm)
        } finally {
            [System.Runtime.InteropServices.Marshal]::ReleaseComObject($stm) | Out-Null
        }
    }

    Write-Output "PROGRESS|finalizing|$total|$total|Finalizing Audio CD…|95"
    $tao.DoNotFinalizeMedia = $false
} finally {
    try { $tao.ReleaseMedia() } catch {}
}

if ($ejectAfter) {
    try { $rec.EjectMedia() } catch {}
}
Write-Output "PROGRESS|complete|$total|$total|Audio CD burned successfully|100"
"#;

        let mut child = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps_script])
            .env("CT_BURN_UID", burner_id)
            .env("CT_BURN_MANIFEST", manifest_path.to_string_lossy().to_string())
            .env("CT_BURN_SPEED", write_speed.to_string())
            .env("CT_BURN_EJECT", if eject_after { "1" } else { "0" })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed to launch IMAPIv2 burner: {e}"))?;

        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(rest) = line.strip_prefix("PROGRESS|") {
                    let parts: Vec<&str> = rest.split('|').collect();
                    if parts.len() >= 5 {
                        let phase = parts[0].to_string();
                        let cur = parts[1].parse::<usize>().unwrap_or(0);
                        let tot = parts[2].parse::<usize>().unwrap_or(pcm_files.len());
                        let title = parts[3].to_string();
                        let pct = parts[4].parse::<u8>().unwrap_or(0);
                        let _ = app.emit(
                            "cd-burn-progress",
                            CdBurnProgressEvent {
                                phase: phase.clone(),
                                current_index: cur,
                                total_tracks: tot,
                                current_title: title.clone(),
                                percent: pct,
                                message: if phase == "finalizing" {
                                    "Finalizing Audio CD…".to_string()
                                } else {
                                    format!("Burning track {cur}/{tot}: {title}")
                                },
                                is_complete: phase == "complete",
                            },
                        );
                    }
                }
            }
        }

        let output = child.wait_with_output().map_err(|e| format!("Burn process failed: {e}"))?;
        if !output.status.success() {
            let err_txt = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err_txt.is_empty() {
                "Windows IMAPIv2 failed to burn Audio CD. Make sure a blank CD-R/CD-RW is inserted.".to_string()
            } else {
                err_txt.lines().next().unwrap_or(&err_txt).to_string()
            });
        }
        Ok(())
    }

    pub fn burn_mp3_cd(
        app: &AppHandle,
        burner_id: &str,
        staging_dir: &Path,
        volume_label: &str,
        write_speed: u32,
        eject_after: bool,
        total_tracks: usize,
    ) -> Result<(), String> {
        let ps_script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"

$uid = $env:CT_BURN_UID
$stageDir = $env:CT_BURN_STAGE
$volLabel = $env:CT_BURN_LABEL
$speedX = [int]$env:CT_BURN_SPEED
$ejectAfter = ($env:CT_BURN_EJECT -eq "1")

$rec = New-Object -ComObject IMAPI2.MsftDiscRecorder2
$rec.InitializeDiscRecorder($uid)

$dataFmt = New-Object -ComObject IMAPI2.MsftDiscFormat2Data
$dataFmt.Recorder = $rec
$dataFmt.ClientName = "ClassiTunes"

if (-not $dataFmt.IsCurrentMediaSupported($rec)) {
    throw "No writable blank CD/DVD disc detected in the drive."
}

if ($speedX -gt 0) {
    try { $dataFmt.SetWriteSpeed($speedX * 75, $false) } catch {}
}

Write-Output "PROGRESS|burning|0|Building ISO-9660/Joliet MP3 CD image…|20"
$fsi = New-Object -ComObject IMAPI2FS.MsftFileSystemImage
$fsi.ChooseImageDefaults($rec)
$fsi.FileSystemsToCreate = 3 # FsiFileSystemISO9660 (1) | FsiFileSystemJoliet (2)
$fsi.VolumeName = $volLabel
$fsi.Root.AddTree($stageDir, $false)

$resultImage = $fsi.CreateResultImage()
$stream = $resultImage.ImageStream

Write-Output "PROGRESS|burning|0|Writing MP3 CD to disc…|55"
$dataFmt.ForceMediaToBeClosed = $true
$dataFmt.Write($stream)

Write-Output "PROGRESS|finalizing|0|Finalizing MP3 CD…|95"
if ($ejectAfter) {
    try { $rec.EjectMedia() } catch {}
}
Write-Output "PROGRESS|complete|0|MP3 CD burned successfully|100"
"#;

        let mut child = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps_script])
            .env("CT_BURN_UID", burner_id)
            .env("CT_BURN_STAGE", staging_dir.to_string_lossy().to_string())
            .env("CT_BURN_LABEL", volume_label)
            .env("CT_BURN_SPEED", write_speed.to_string())
            .env("CT_BURN_EJECT", if eject_after { "1" } else { "0" })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed to launch IMAPIv2 data burner: {e}"))?;

        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(rest) = line.strip_prefix("PROGRESS|") {
                    let parts: Vec<&str> = rest.split('|').collect();
                    if parts.len() >= 4 {
                        let phase = parts[0].to_string();
                        let msg = parts[2].to_string();
                        let pct = parts[3].parse::<u8>().unwrap_or(50);
                        let _ = app.emit(
                            "cd-burn-progress",
                            CdBurnProgressEvent {
                                phase: phase.clone(),
                                current_index: total_tracks,
                                total_tracks,
                                current_title: volume_label.to_string(),
                                percent: pct,
                                message: msg,
                                is_complete: phase == "complete",
                            },
                        );
                    }
                }
            }
        }

        let output = child.wait_with_output().map_err(|e| format!("MP3 CD burn failed: {e}"))?;
        if !output.status.success() {
            let err_txt = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err_txt.is_empty() {
                "Windows IMAPIv2 failed to burn MP3 CD. Make sure a blank CD-R/CD-RW is inserted.".to_string()
            } else {
                err_txt.lines().next().unwrap_or(&err_txt).to_string()
            });
        }
        Ok(())
    }
}

// ============================================================================
// macOS Implementation (Native `drutil` — built into macOS)
// ============================================================================

#[cfg(target_os = "macos")]
mod platform_burner {
    use super::*;
    use std::process::Command;

    pub fn list_cd_burners() -> Vec<CdBurnerDrive> {
        let out = Command::new("drutil").arg("list").output();
        let Ok(out) = out else {
            return Vec::new();
        };
        let text = String::from_utf8_lossy(&out.stdout);
        let status_txt = Command::new("drutil")
            .arg("status")
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default();

        let media_present = !status_txt.contains("No Media Inserted") && status_txt.contains("Type:");
        let media_writable = status_txt.contains("Blank:") || status_txt.contains("Overwritable: Yes");
        let media_type = status_txt
            .lines()
            .find(|l| l.contains("Type:"))
            .map(|l| l.split("Type:").nth(1).unwrap_or("Optical Disc").trim().to_string())
            .unwrap_or_else(|| if media_present { "Optical Disc".to_string() } else { "No Disc".to_string() });

        let mut drives = Vec::new();
        for line in text.lines() {
            let trimmed = line.trim();
            if let Some(first_ch) = trimmed.chars().next() {
                if first_ch.is_ascii_digit() {
                    let parts: Vec<&str> = trimmed.split_whitespace().collect();
                    if parts.len() >= 2 {
                        let idx = parts[0];
                        let name = parts[1..].join(" ");
                        drives.push(CdBurnerDrive {
                            id: idx.to_string(),
                            device_path: idx.to_string(),
                            name,
                            media_present,
                            media_writable,
                            media_type: media_type.clone(),
                            free_mb: 700,
                            max_audio_minutes: 80,
                        });
                    }
                }
            }
        }
        drives
    }

    pub fn burn_audio_cd(
        app: &AppHandle,
        burner_id: &str,
        wav_files: &[(PathBuf, String)],
        write_speed: u32,
        eject_after: bool,
    ) -> Result<(), String> {
        let Some(stage_dir) = wav_files.first().and_then(|(p, _)| p.parent()) else {
            return Err("No staged audio tracks to burn".to_string());
        };
        let _ = app.emit(
            "cd-burn-progress",
            CdBurnProgressEvent {
                phase: "burning".to_string(),
                current_index: 1,
                total_tracks: wav_files.len(),
                current_title: "Audio CD".to_string(),
                percent: 40,
                message: "Burning Audio CD via macOS DiscRecording…".to_string(),
                is_complete: false,
            },
        );
        let mut cmd = Command::new("drutil");
        cmd.args(["burn", "-audio", "-noverify", "-drive", burner_id]);
        if write_speed > 0 {
            cmd.args(["-speed", &write_speed.to_string()]);
        }
        if eject_after {
            cmd.arg("-eject");
        }
        cmd.arg(stage_dir);
        let out = cmd.output().map_err(|e| format!("drutil failed: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(())
    }

    pub fn burn_mp3_cd(
        app: &AppHandle,
        burner_id: &str,
        staging_dir: &Path,
        volume_label: &str,
        write_speed: u32,
        eject_after: bool,
        total_tracks: usize,
    ) -> Result<(), String> {
        let _ = app.emit(
            "cd-burn-progress",
            CdBurnProgressEvent {
                phase: "burning".to_string(),
                current_index: total_tracks,
                total_tracks,
                current_title: volume_label.to_string(),
                percent: 45,
                message: "Burning MP3 CD via macOS DiscRecording…".to_string(),
                is_complete: false,
            },
        );
        let mut cmd = Command::new("drutil");
        cmd.args(["burn", "-iso9660", "-joliet", "-noverify", "-drive", burner_id]);
        if write_speed > 0 {
            cmd.args(["-speed", &write_speed.to_string()]);
        }
        if eject_after {
            cmd.arg("-eject");
        }
        cmd.arg(staging_dir);
        let out = cmd.output().map_err(|e| format!("drutil failed: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(())
    }
}

// ============================================================================
// Linux Implementation (`wodim` / `cdrecord` + `genisoimage` / `xorriso`)
// ============================================================================

#[cfg(target_os = "linux")]
mod platform_burner {
    use super::*;
    use std::process::Command;

    pub fn list_cd_burners() -> Vec<CdBurnerDrive> {
        let mut drives = Vec::new();
        for idx in 0..8 {
            let dev_path = format!("/dev/sr{idx}");
            if !Path::new(&dev_path).exists() {
                continue;
            }
            let sys_base = format!("/sys/class/block/sr{idx}/device");
            let vendor = fs::read_to_string(format!("{sys_base}/vendor")).unwrap_or_default();
            let model = fs::read_to_string(format!("{sys_base}/model")).unwrap_or_default();
            let label = format!("{} {}", vendor.trim(), model.trim()).trim().to_string();
            let name = if label.is_empty() {
                format!("Optical Drive ({dev_path})")
            } else {
                format!("{label} ({dev_path})")
            };
            drives.push(CdBurnerDrive {
                id: dev_path.clone(),
                device_path: dev_path,
                name,
                media_present: true,
                media_writable: true,
                media_type: "CD-R / CD-RW".to_string(),
                free_mb: 700,
                max_audio_minutes: 80,
            });
        }
        drives
    }

    fn find_burner_cli() -> Option<&'static str> {
        for bin in ["wodim", "cdrecord"] {
            if Command::new(bin).arg("--version").output().is_ok() {
                return Some(bin);
            }
        }
        None
    }

    pub fn burn_audio_cd(
        app: &AppHandle,
        burner_id: &str,
        wav_files: &[(PathBuf, String)],
        write_speed: u32,
        eject_after: bool,
    ) -> Result<(), String> {
        let bin = find_burner_cli().ok_or_else(|| {
            "Audio CD burning on Linux requires `wodim` or `cdrecord` (e.g. `sudo dnf install wodim` or `sudo apt install wodim`).".to_string()
        })?;
        let _ = app.emit(
            "cd-burn-progress",
            CdBurnProgressEvent {
                phase: "burning".to_string(),
                current_index: 1,
                total_tracks: wav_files.len(),
                current_title: "Audio CD".to_string(),
                percent: 45,
                message: format!("Burning Audio CD with {bin}…"),
                is_complete: false,
            },
        );

        let mut cmd = Command::new(bin);
        cmd.args(["-v", "-pad", "-audio", "-dao", &format!("dev={burner_id}")]);
        if write_speed > 0 {
            cmd.arg(format!("speed={write_speed}"));
        }
        if eject_after {
            cmd.arg("-eject");
        }
        for (p, _) in wav_files {
            cmd.arg(p);
        }
        let out = cmd.output().map_err(|e| format!("{bin} failed: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(())
    }

    pub fn burn_mp3_cd(
        app: &AppHandle,
        burner_id: &str,
        staging_dir: &Path,
        volume_label: &str,
        write_speed: u32,
        eject_after: bool,
        total_tracks: usize,
    ) -> Result<(), String> {
        let bin = find_burner_cli().ok_or_else(|| {
            "MP3 CD burning on Linux requires `wodim` and `genisoimage` (e.g. `sudo dnf install wodim genisoimage`).".to_string()
        })?;
        let iso_path = staging_dir.with_extension("iso");
        let _ = app.emit(
            "cd-burn-progress",
            CdBurnProgressEvent {
                phase: "burning".to_string(),
                current_index: total_tracks,
                total_tracks,
                current_title: volume_label.to_string(),
                percent: 30,
                message: "Building ISO-9660/Joliet MP3 CD image…".to_string(),
                is_complete: false,
            },
        );

        let iso_ok = Command::new("genisoimage")
            .args(["-J", "-R", "-V", volume_label, "-o"])
            .arg(&iso_path)
            .arg(staging_dir)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
            || Command::new("xorriso")
                .args(["-as", "mkisofs", "-J", "-R", "-V", volume_label, "-o"])
                .arg(&iso_path)
                .arg(staging_dir)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);

        if !iso_ok || !iso_path.exists() {
            return Err("Could not create ISO image. Install `genisoimage` or `xorriso`.".to_string());
        }

        let _ = app.emit(
            "cd-burn-progress",
            CdBurnProgressEvent {
                phase: "burning".to_string(),
                current_index: total_tracks,
                total_tracks,
                current_title: volume_label.to_string(),
                percent: 60,
                message: format!("Writing MP3 CD with {bin}…"),
                is_complete: false,
            },
        );

        let mut cmd = Command::new(bin);
        cmd.args(["-v", "-data", &format!("dev={burner_id}")]);
        if write_speed > 0 {
            cmd.arg(format!("speed={write_speed}"));
        }
        if eject_after {
            cmd.arg("-eject");
        }
        cmd.arg(&iso_path);
        let out = cmd.output().map_err(|e| format!("{bin} failed: {e}"));
        let _ = fs::remove_file(&iso_path);

        let out = out?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod platform_burner {
    use super::*;
    pub fn list_cd_burners() -> Vec<CdBurnerDrive> {
        Vec::new()
    }
    pub fn burn_audio_cd(_: &AppHandle, _: &str, _: &[(PathBuf, String)], _: u32, _: bool) -> Result<(), String> {
        Err("CD burning is not supported on this platform.".to_string())
    }
    pub fn burn_mp3_cd(_: &AppHandle, _: &str, _: &Path, _: &str, _: u32, _: bool, _: usize) -> Result<(), String> {
        Err("CD burning is not supported on this platform.".to_string())
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn list_cd_burners() -> Vec<CdBurnerDrive> {
    tauri::async_runtime::spawn_blocking(platform_burner::list_cd_burners)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub fn cancel_cd_burn() -> bool {
    CD_BURN_ABORT_REQUESTED.store(true, Ordering::SeqCst);
    true
}

#[tauri::command]
pub async fn burn_playlist_to_cd(app: AppHandle, payload: CdBurnPayload) -> Result<CdBurnResult, String> {
    tauri::async_runtime::spawn_blocking(move || burn_playlist_to_cd_impl(&app, payload))
        .await
        .map_err(|e| format!("CD burn task failed: {e}"))?
}

fn burn_playlist_to_cd_impl(app: &AppHandle, payload: CdBurnPayload) -> Result<CdBurnResult, String> {
    CD_BURN_ABORT_REQUESTED.store(false, Ordering::SeqCst);

    if payload.tracks.is_empty() {
        return Err("No tracks selected to burn.".to_string());
    }

    let is_mp3_cd = payload.disc_format.eq_ignore_ascii_case("MP3_CD");
    let total_tracks = payload.tracks.len();
    let stage_dir = std::env::temp_dir().join(format!(
        "classitunes_burn_stage_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&stage_dir).map_err(|e| format!("Failed creating burn staging folder: {e}"))?;

    let burn_result = (|| -> Result<CdBurnResult, String> {
        if !is_mp3_cd {
            // Audio CD (Red Book CD-DA)
            // Windows IMAPIv2 TrackAtOnce expects raw headerless 44.1kHz 16-bit stereo PCM;
            // macOS `drutil -audio` and Linux `wodim -audio` expect standard 44.1kHz 16-bit stereo WAV.
            let include_wav_header = !cfg!(target_os = "windows");
            let ext = if include_wav_header { "wav" } else { "pcm" };
            let mut staged_files: Vec<(PathBuf, String)> = Vec::with_capacity(total_tracks);

            for (idx, trk) in payload.tracks.iter().enumerate() {
                if CD_BURN_ABORT_REQUESTED.load(Ordering::SeqCst) {
                    return Ok(CdBurnResult {
                        success: false,
                        cancelled: true,
                        burned_tracks: 0,
                        error: None,
                    });
                }

                let pct = ((idx as f64 / total_tracks as f64) * 35.0) as u8;
                let _ = app.emit(
                    "cd-burn-progress",
                    CdBurnProgressEvent {
                        phase: "preparing".to_string(),
                        current_index: idx + 1,
                        total_tracks,
                        current_title: trk.title.clone(),
                        percent: pct,
                        message: format!("Preparing audio {}/{}: {}", idx + 1, total_tracks, trk.title),
                        is_complete: false,
                    },
                );

                let resolved = crate::mp3_device::resolve_device_or_local_file_path(&trk.file_path)?;
                let dest_path = stage_dir.join(format!("track_{:02}.{ext}", idx + 1));
                let gap = if idx + 1 < total_tracks { payload.gap_seconds } else { 0 };
                decode_track_to_cdda(Path::new(&resolved), &dest_path, include_wav_header, gap)?;
                staged_files.push((dest_path, trk.title.clone()));
            }

            if CD_BURN_ABORT_REQUESTED.load(Ordering::SeqCst) {
                return Ok(CdBurnResult {
                    success: false,
                    cancelled: true,
                    burned_tracks: 0,
                    error: None,
                });
            }

            platform_burner::burn_audio_cd(
                app,
                &payload.burner_id,
                &staged_files,
                payload.write_speed,
                payload.eject_after,
            )?;

            let _ = app.emit(
                "cd-burn-progress",
                CdBurnProgressEvent {
                    phase: "complete".to_string(),
                    current_index: total_tracks,
                    total_tracks,
                    current_title: payload.disc_title.clone(),
                    percent: 100,
                    message: format!("Audio CD burned successfully ({total_tracks} tracks)!"),
                    is_complete: true,
                },
            );

            Ok(CdBurnResult {
                success: true,
                cancelled: false,
                burned_tracks: total_tracks,
                error: None,
            })
        } else {
            // MP3 CD (ISO-9660 + Joliet Data CD)
            let transcode_opts = TranscodeOptions {
                format: TranscodeTargetFormat::Mp3,
                bitrate_kbps: 192,
                downmix_mono: false,
                downsample_44k: true,
            };

            for (idx, trk) in payload.tracks.iter().enumerate() {
                if CD_BURN_ABORT_REQUESTED.load(Ordering::SeqCst) {
                    return Ok(CdBurnResult {
                        success: false,
                        cancelled: true,
                        burned_tracks: 0,
                        error: None,
                    });
                }

                let pct = ((idx as f64 / total_tracks as f64) * 35.0) as u8;
                let _ = app.emit(
                    "cd-burn-progress",
                    CdBurnProgressEvent {
                        phase: "preparing".to_string(),
                        current_index: idx + 1,
                        total_tracks,
                        current_title: trk.title.clone(),
                        percent: pct,
                        message: format!("Preparing MP3 {}/{}: {}", idx + 1, total_tracks, trk.title),
                        is_complete: false,
                    },
                );

                let resolved = crate::mp3_device::resolve_device_or_local_file_path(&trk.file_path)?;
                let src_path = Path::new(&resolved);
                let safe_artist = sanitize_burn_filename(&trk.artist);
                let safe_title = sanitize_burn_filename(&trk.title);
                let dest_mp3 = stage_dir.join(format!("{:02} - {} - {}.mp3", idx + 1, safe_title, safe_artist));

                let is_already_mp3 = src_path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("mp3"))
                    .unwrap_or(false);

                if is_already_mp3 {
                    fs::copy(src_path, &dest_mp3)
                        .map_err(|e| format!("Failed copying '{}': {e}", trk.title))?;
                } else {
                    transcode_audio_file(src_path, &dest_mp3, &transcode_opts)?;
                }
            }

            if CD_BURN_ABORT_REQUESTED.load(Ordering::SeqCst) {
                return Ok(CdBurnResult {
                    success: false,
                    cancelled: true,
                    burned_tracks: 0,
                    error: None,
                });
            }

            let vol_label = sanitize_iso_volume_label(&payload.disc_title);
            platform_burner::burn_mp3_cd(
                app,
                &payload.burner_id,
                &stage_dir,
                &vol_label,
                payload.write_speed,
                payload.eject_after,
                total_tracks,
            )?;

            let _ = app.emit(
                "cd-burn-progress",
                CdBurnProgressEvent {
                    phase: "complete".to_string(),
                    current_index: total_tracks,
                    total_tracks,
                    current_title: payload.disc_title.clone(),
                    percent: 100,
                    message: format!("MP3 CD burned successfully ({total_tracks} tracks)!"),
                    is_complete: true,
                },
            );

            Ok(CdBurnResult {
                success: true,
                cancelled: false,
                burned_tracks: total_tracks,
                error: None,
            })
        }
    })();

    // Always clean up temporary burn staging directory
    let _ = fs::remove_dir_all(&stage_dir);

    match burn_result {
        Ok(res) => Ok(res),
        Err(err) => {
            let _ = app.emit(
                "cd-burn-progress",
                CdBurnProgressEvent {
                    phase: "error".to_string(),
                    current_index: 0,
                    total_tracks,
                    current_title: String::new(),
                    percent: 0,
                    message: err.clone(),
                    is_complete: true,
                },
            );
            Ok(CdBurnResult {
                success: false,
                cancelled: CD_BURN_ABORT_REQUESTED.load(Ordering::SeqCst),
                burned_tracks: 0,
                error: Some(err),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cdda_sector_alignment_and_volume_label() {
        assert_eq!(sanitize_iso_volume_label("My 90's Mix!!"), "My 90s Mix");
        assert_eq!(sanitize_iso_volume_label(""), "ClassiTunes CD");
        assert!(sanitize_iso_volume_label("A Very Long Playlist Title Exceeding Sixteen Chars").len() <= 16);

        // Verify decode_track_to_cdda pads output to an exact 2352-byte CD-DA sector multiple
        let tmp_dir = std::env::temp_dir().join(format!("classitunes_burn_test_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp_dir);
        let src_wav = tmp_dir.join("in.wav");
        let out_pcm = tmp_dir.join("out.pcm");
        {
            // Write a tiny 1000-frame (not a multiple of 588!) 44.1kHz stereo WAV
            let frames = 1000u32;
            let data_len = frames * 4;
            let mut f = BufWriter::new(File::create(&src_wav).unwrap());
            f.write_all(b"RIFF").unwrap();
            f.write_all(&(36u32 + data_len).to_le_bytes()).unwrap();
            f.write_all(b"WAVEfmt ").unwrap();
            f.write_all(&16u32.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&2u16.to_le_bytes()).unwrap();
            f.write_all(&44100u32.to_le_bytes()).unwrap();
            f.write_all(&(44100u32 * 4).to_le_bytes()).unwrap();
            f.write_all(&4u16.to_le_bytes()).unwrap();
            f.write_all(&16u16.to_le_bytes()).unwrap();
            f.write_all(b"data").unwrap();
            f.write_all(&data_len.to_le_bytes()).unwrap();
            for _ in 0..(frames * 2) {
                f.write_all(&1000i16.to_le_bytes()).unwrap();
            }
            f.flush().unwrap();
        }

        let bytes = decode_track_to_cdda(&src_wav, &out_pcm, false, 0).expect("decode_track_to_cdda");
        assert_eq!(bytes % CDDA_SECTOR_BYTES as u64, 0, "CD-DA PCM must be 2352-byte sector aligned");
        assert_eq!(fs::metadata(&out_pcm).unwrap().len(), bytes);
        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
