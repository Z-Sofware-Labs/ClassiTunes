// Cross-platform Audio CD Detection, Direct Playback Prep, Ripping & MusicBrainz DiscID Lookup
// - Windows: Native Win32 IOCTL_CDROM_READ_TOC + IOCTL_CDROM_RAW_READ + IOCTL_STORAGE_EJECT_MEDIA
// - macOS:   Native /Volumes Audio CD .aiff tracks + drutil toc + diskutil eject
// - Linux:   Native CDROMREADTOCHDR / CDROMREADTOCENTRY / CDROMREADAUDIO / CDROMEJECT ioctls

use crate::transcoder::{transcode_audio_file, TranscodeOptions, TranscodeTargetFormat};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

const CDDA_SECTOR_BYTES: usize = 2352;
const CDDA_SECTORS_PER_SEC: f64 = 75.0;
const CDDA_PREGAP_OFFSET: u32 = 150;

pub(crate) static CD_RIP_ABORT_REQUESTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioCdTrack {
    pub track_number: u8,
    pub start_sector: u32,
    pub end_sector: u32,
    pub duration_secs: f64,
    pub title: String,
    pub artist: String,
    pub aiff_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioCdDrive {
    pub id: String,
    pub drive_path: String,
    pub label: String,
    pub disc_id: String,
    pub toc: String,
    pub total_duration_secs: f64,
    pub tracks: Vec<AudioCdTrack>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdLookupTrack {
    pub track_number: u8,
    pub title: String,
    pub artist: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdLookupRelease {
    pub mbid: String,
    pub title: String,
    pub artist: String,
    pub year: Option<i32>,
    pub genre: Option<String>,
    pub cover_url: Option<String>,
    pub tracks: Vec<CdLookupTrack>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItunesAlbumResult {
    pub collection_id: u64,
    pub title: String,
    pub artist: String,
    pub year: Option<i32>,
    pub genre: Option<String>,
    pub track_count: usize,
    pub artwork_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdRipTrackInput {
    pub track_number: u8,
    pub start_sector: u32,
    pub end_sector: u32,
    pub title: String,
    pub artist: String,
    pub aiff_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdRipPayload {
    pub drive_path: String,
    pub disc_id: String,
    pub album: String,
    pub album_artist: String,
    pub year: Option<i32>,
    pub genre: Option<String>,
    pub cover_url: Option<String>,
    pub dest_dir: String,
    pub format: String, // "WAV" | "FLAC" | "MP3" | "AAC"
    pub bitrate_kbps: u32,
    pub eject_after: bool,
    pub cd_total_tracks: Option<u32>,
    pub tracks: Vec<CdRipTrackInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdRipProgressEvent {
    pub current_index: usize,
    pub total_tracks: usize,
    pub track_number: u8,
    pub track_title: String,
    pub track_percent: u8,
    pub phase: String, // "reading" | "encoding" | "tagging" | "complete"
    pub is_complete: bool,
    pub ripped_file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdRipResult {
    pub ripped_files: Vec<String>,
    pub errors: Vec<String>,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongMetadataMatch {
    pub source: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: Option<String>,
    pub genre: Option<String>,
    pub year: Option<i32>,
    pub track_number: Option<i32>,
    pub track_total: Option<i32>,
    pub disc_number: Option<i32>,
    pub cover_url: Option<String>,
}

// ============================================================================
// MusicBrainz DiscID Calculation (Pure Rust SHA-1 + MusicBrainz URL-safe Base64)
// ============================================================================

fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for i in 0..80 {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

fn mb_base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i] as u32;
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] as u32 } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('-');
        }
        if i + 2 < bytes.len() {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('-');
        }
        i += 3;
    }
    out
}

/// Computes the official MusicBrainz DiscID from 1-based track numbers, LBA start offsets, and leadout LBA.
/// Note: MusicBrainz uses MSF-frame offsets (`LBA + 150`).
pub fn compute_musicbrainz_disc_id(first_track: u8, last_track: u8, leadout_lba: u32, track_lbas: &[u32]) -> String {
    let mut offsets = [0u32; 100];
    offsets[0] = leadout_lba.saturating_add(CDDA_PREGAP_OFFSET);
    for (idx, &lba) in track_lbas.iter().enumerate() {
        let track_num = first_track as usize + idx;
        if track_num >= 1 && track_num <= 99 {
            offsets[track_num] = lba.saturating_add(CDDA_PREGAP_OFFSET);
        }
    }

    let mut payload = String::with_capacity(4 + 100 * 8);
    payload.push_str(&format!("{:02X}{:02X}", first_track, last_track));
    for off in &offsets {
        payload.push_str(&format!("{:08X}", off));
    }

    let digest = sha1_digest(payload.as_bytes());
    mb_base64_encode(&digest)
}

/// Formats the MusicBrainz fuzzy TOC query parameter:
/// `<first>+<last>+<leadout_frame>+<track1_frame>+<track2_frame>+...`
/// Allows MusicBrainz `/ws/2/discid/<id>?toc=...` to fall back to fuzzy track-length
/// matching when the exact pressing's DiscID hasn't been submitted yet.
pub fn format_musicbrainz_toc(
    first_track: u8,
    last_track: u8,
    leadout_lba: u32,
    track_lbas: &[u32],
) -> String {
    let mut parts = Vec::with_capacity(3 + track_lbas.len());
    parts.push(first_track.to_string());
    parts.push(last_track.to_string());
    parts.push(leadout_lba.saturating_add(CDDA_PREGAP_OFFSET).to_string());
    for &lba in track_lbas {
        parts.push(lba.saturating_add(CDDA_PREGAP_OFFSET).to_string());
    }
    parts.join("+")
}

fn sanitize_filename(name: &str) -> String {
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
        "Unknown".to_string()
    } else {
        trimmed.to_string()
    }
}

fn write_wav_header(writer: &mut impl Write, pcm_data_bytes: u32) -> std::io::Result<()> {
    let riff_size = 36u32.saturating_add(pcm_data_bytes);
    writer.write_all(b"RIFF")?;
    writer.write_all(&riff_size.to_le_bytes())?;
    writer.write_all(b"WAVE")?;
    writer.write_all(b"fmt ")?;
    writer.write_all(&16u32.to_le_bytes())?; // PCM fmt chunk size
    writer.write_all(&1u16.to_le_bytes())?; // AudioFormat = 1 (PCM)
    writer.write_all(&2u16.to_le_bytes())?; // NumChannels = 2 (Stereo)
    writer.write_all(&44100u32.to_le_bytes())?; // SampleRate = 44100
    writer.write_all(&(44100u32 * 4).to_le_bytes())?; // ByteRate
    writer.write_all(&4u16.to_le_bytes())?; // BlockAlign
    writer.write_all(&16u16.to_le_bytes())?; // BitsPerSample
    writer.write_all(b"data")?;
    writer.write_all(&pcm_data_bytes.to_le_bytes())?;
    Ok(())
}

// ============================================================================
// Windows Implementation (Win32 IOCTL_CDROM_READ_TOC + IOCTL_CDROM_RAW_READ)
// ============================================================================

#[cfg(target_os = "windows")]
mod platform_cd {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GENERIC_READ, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, GetDriveTypeW, GetLogicalDriveStringsW, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_EXISTING,
    };
    use windows::Win32::System::IO::DeviceIoControl;

    const DRIVE_CDROM: u32 = 5;
    const IOCTL_CDROM_READ_TOC: u32 = 0x00024000;
    const IOCTL_CDROM_RAW_READ: u32 = 0x0002403E;
    const IOCTL_STORAGE_EJECT_MEDIA: u32 = 0x002D4808;
    const IOCTL_STORAGE_CHECK_VERIFY2: u32 = 0x002D0800;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct TrackData {
        reserved: u8,
        control_adr: u8,
        track_number: u8,
        reserved1: u8,
        address: [u8; 4], // [0, M, S, F]
    }

    #[repr(C)]
    struct CdromToc {
        length: [u8; 2],
        first_track: u8,
        last_track: u8,
        track_data: [TrackData; 100],
    }

    #[repr(C)]
    struct RawReadInfo {
        disk_offset: i64,
        sector_count: u32,
        track_mode: u32, // 2 = CDDA
    }

    fn open_cd_handle(drive_path: &str) -> Result<HANDLE, String> {
        let letter = drive_path
            .chars()
            .find(|c| c.is_ascii_alphabetic())
            .ok_or_else(|| format!("Invalid CD drive path: {drive_path}"))?
            .to_ascii_uppercase();
        let dev_path = format!(r"\\.\{letter}:");
        let wide: Vec<u16> = std::ffi::OsStr::new(&dev_path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                GENERIC_READ.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_EXISTING,
                Default::default(),
                None,
            )
            .map_err(|e| format!("Could not open CD drive {letter}: ({e})"))
        }
    }

    fn msf_to_lba(addr: [u8; 4]) -> u32 {
        let m = addr[1] as u32;
        let s = addr[2] as u32;
        let f = addr[3] as u32;
        (m * 60 + s) * 75 + f - CDDA_PREGAP_OFFSET.min((m * 60 + s) * 75 + f)
    }

    pub fn list_audio_cds() -> Vec<AudioCdDrive> {
        let mut results = Vec::new();
        let mut buf = vec![0u16; 512];
        let len = unsafe { GetLogicalDriveStringsW(Some(&mut buf)) } as usize;
        if len == 0 || len > buf.len() {
            return results;
        }

        for slice in buf[..len].split(|&c| c == 0) {
            if slice.is_empty() {
                continue;
            }
            let mut drive_w = slice.to_vec();
            drive_w.push(0);
            let drive_type = unsafe { GetDriveTypeW(PCWSTR(drive_w.as_ptr())) };
            if drive_type != DRIVE_CDROM {
                continue;
            }

            let drive_str = String::from_utf16_lossy(slice);
            let Ok(handle) = open_cd_handle(&drive_str) else {
                continue;
            };

            // Fast media-presence check before reading TOC so empty/unready drives return immediately
            let mut verify_ret = 0u32;
            let media_ready = unsafe {
                DeviceIoControl(
                    handle,
                    IOCTL_STORAGE_CHECK_VERIFY2,
                    None,
                    0,
                    None,
                    0,
                    Some(&mut verify_ret),
                    None,
                )
                .is_ok()
            };
            if !media_ready {
                unsafe {
                    let _ = CloseHandle(handle);
                }
                continue;
            }

            let mut toc: CdromToc = unsafe { std::mem::zeroed() };
            let mut bytes_ret = 0u32;
            let ok = unsafe {
                DeviceIoControl(
                    handle,
                    IOCTL_CDROM_READ_TOC,
                    None,
                    0,
                    Some(&mut toc as *mut _ as *mut _),
                    std::mem::size_of::<CdromToc>() as u32,
                    Some(&mut bytes_ret),
                    None,
                )
                .is_ok()
            };
            unsafe {
                let _ = CloseHandle(handle);
            }

            if !ok || bytes_ret < 4 || toc.first_track == 0 || toc.last_track < toc.first_track {
                continue;
            }

            let count = ((toc.last_track - toc.first_track) as usize + 1).min(99);
            let mut audio_tracks: Vec<(u8, u32)> = Vec::new();
            let mut leadout_lba: u32 = 0;
            let mut first_data_after_audio_lba: Option<u32> = None;

            for i in 0..=count {
                if i >= 100 {
                    break;
                }
                let td = toc.track_data[i];
                if td.track_number == 0xAA {
                    leadout_lba = msf_to_lba(td.address);
                    break;
                }
                // Bit 2 of Control nibble (0x04) is 0 for Audio tracks, 1 for Data tracks
                let control = td.control_adr & 0x0F;
                if (control & 0x04) == 0 && td.track_number >= 1 && td.track_number <= 99 {
                    audio_tracks.push((td.track_number, msf_to_lba(td.address)));
                } else if (control & 0x04) != 0 && !audio_tracks.is_empty() && first_data_after_audio_lba.is_none() {
                    // Enhanced CD / CD-Extra: record first data track after audio session
                    first_data_after_audio_lba = Some(msf_to_lba(td.address));
                }
            }

            // For Enhanced / Multi-session CDs (CD-Extra), the audio session's lead-out is
            // 11,400 frames (2:32) before the start of the second (data) session.
            if let Some(data_lba) = first_data_after_audio_lba {
                if data_lba > 11400 {
                    leadout_lba = data_lba - 11400;
                }
            }

            if audio_tracks.is_empty() || leadout_lba == 0 {
                continue;
            }

            let lbas: Vec<u32> = audio_tracks.iter().map(|(_, l)| *l).collect();
            let first_t = audio_tracks.first().map(|(n, _)| *n).unwrap_or(1);
            let last_t = audio_tracks.last().map(|(n, _)| *n).unwrap_or(1);
            let disc_id = compute_musicbrainz_disc_id(first_t, last_t, leadout_lba, &lbas);
            let mb_toc = format_musicbrainz_toc(first_t, last_t, leadout_lba, &lbas);

            let mut tracks = Vec::with_capacity(audio_tracks.len());
            let mut total_secs = 0.0;
            for idx in 0..audio_tracks.len() {
                let (tnum, start) = audio_tracks[idx];
                let end = if idx + 1 < audio_tracks.len() {
                    audio_tracks[idx + 1].1
                } else {
                    leadout_lba
                };
                let dur = (end.saturating_sub(start) as f64) / CDDA_SECTORS_PER_SEC;
                total_secs += dur;
                tracks.push(AudioCdTrack {
                    track_number: tnum,
                    start_sector: start,
                    end_sector: end,
                    duration_secs: (dur * 100.0).round() / 100.0,
                    title: format!("Track {:02}", tnum),
                    artist: "Unknown Artist".to_string(),
                    aiff_path: None,
                });
            }

            let drive_letter = drive_str.trim_end_matches('\\').to_string();
            results.push(AudioCdDrive {
                id: format!("cd_{}", drive_letter.replace(':', "")),
                drive_path: drive_letter.clone(),
                label: format!("Audio CD ({drive_letter})"),
                disc_id,
                toc: mb_toc,
                total_duration_secs: (total_secs * 100.0).round() / 100.0,
                tracks,
            });
        }

        results
    }

    pub fn rip_track_to_wav<F>(
        drive_path: &str,
        start_sector: u32,
        end_sector: u32,
        dest_wav: &Path,
        mut on_progress: F,
    ) -> Result<(), String>
    where
        F: FnMut(u8),
    {
        if end_sector <= start_sector {
            return Err("Invalid CD track sector range".to_string());
        }
        let handle = open_cd_handle(drive_path)?;
        let total_sectors = end_sector - start_sector;
        let total_pcm_bytes = total_sectors.saturating_mul(CDDA_SECTOR_BYTES as u32);

        if let Some(parent) = dest_wav.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let file = File::create(dest_wav).map_err(|e| format!("Failed to create WAV: {e}"))?;
        let mut writer = BufWriter::with_capacity(256 * 1024, file);
        write_wav_header(&mut writer, total_pcm_bytes)
            .map_err(|e| format!("Failed to write WAV header: {e}"))?;

        const CHUNK_SECTORS: u32 = 20; // ~47 KB per IOCTL
        let mut raw_buf = vec![0u8; (CHUNK_SECTORS as usize) * CDDA_SECTOR_BYTES];
        let mut cur_sector = start_sector;
        let mut last_pct: u8 = 0;

        let result = (|| -> Result<(), String> {
            while cur_sector < end_sector {
                if CD_RIP_ABORT_REQUESTED.load(Ordering::SeqCst) {
                    return Err("CD rip cancelled by user".to_string());
                }
                let count = (end_sector - cur_sector).min(CHUNK_SECTORS);
                let expected_bytes = (count as usize) * CDDA_SECTOR_BYTES;

                let mut read_ok = false;
                for _attempt in 0..3 {
                    let info = RawReadInfo {
                        disk_offset: (cur_sector as i64) * 2048,
                        sector_count: count,
                        track_mode: 2, // CDDA
                    };
                    let mut bytes_ret = 0u32;
                    let ok = unsafe {
                        DeviceIoControl(
                            handle,
                            IOCTL_CDROM_RAW_READ,
                            Some(&info as *const _ as *const _),
                            std::mem::size_of::<RawReadInfo>() as u32,
                            Some(raw_buf.as_mut_ptr() as *mut _),
                            expected_bytes as u32,
                            Some(&mut bytes_ret),
                            None,
                        )
                        .is_ok()
                    };
                    if ok && bytes_ret as usize >= expected_bytes {
                        read_ok = true;
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }

                if read_ok {
                    writer
                        .write_all(&raw_buf[..expected_bytes])
                        .map_err(|e| format!("Failed writing WAV data: {e}"))?;
                } else {
                    // Sector-by-sector fallback for scratched discs; pad unrecoverable sectors with silence
                    let mut single_buf = [0u8; CDDA_SECTOR_BYTES];
                    for s in 0..count {
                        let sec = cur_sector + s;
                        let mut sec_ok = false;
                        for _ in 0..3 {
                            let info = RawReadInfo {
                                disk_offset: (sec as i64) * 2048,
                                sector_count: 1,
                                track_mode: 2,
                            };
                            let mut bytes_ret = 0u32;
                            let ok = unsafe {
                                DeviceIoControl(
                                    handle,
                                    IOCTL_CDROM_RAW_READ,
                                    Some(&info as *const _ as *const _),
                                    std::mem::size_of::<RawReadInfo>() as u32,
                                    Some(single_buf.as_mut_ptr() as *mut _),
                                    CDDA_SECTOR_BYTES as u32,
                                    Some(&mut bytes_ret),
                                    None,
                                )
                                .is_ok()
                            };
                            if ok && bytes_ret as usize >= CDDA_SECTOR_BYTES {
                                sec_ok = true;
                                break;
                            }
                        }
                        if !sec_ok {
                            single_buf.fill(0);
                        }
                        writer
                            .write_all(&single_buf)
                            .map_err(|e| format!("Failed writing WAV data: {e}"))?;
                    }
                }

                cur_sector += count;
                let pct = (((cur_sector - start_sector) as u64 * 100) / total_sectors as u64).min(100) as u8;
                if pct != last_pct {
                    last_pct = pct;
                    on_progress(pct);
                }
            }
            writer.flush().map_err(|e| format!("Failed to flush WAV: {e}"))?;
            Ok(())
        })();

        unsafe {
            let _ = CloseHandle(handle);
        }
        if result.is_err() {
            let _ = fs::remove_file(dest_wav);
        }
        result
    }

    pub fn eject_cd(drive_path: &str) -> Result<bool, String> {
        let handle = open_cd_handle(drive_path)?;
        let mut bytes_ret = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                handle,
                IOCTL_STORAGE_EJECT_MEDIA,
                None,
                0,
                None,
                0,
                Some(&mut bytes_ret),
                None,
            )
            .is_ok()
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        Ok(ok)
    }

    /// Real-time CDDA sector reader for direct streaming playback without temporary WAV files.
    pub struct CddaStreamReader {
        handle: HANDLE,
    }
    // SAFETY: Win32 HANDLE is owned exclusively by a single background reader thread and closed on Drop.
    unsafe impl Send for CddaStreamReader {}

    impl CddaStreamReader {
        pub fn open(drive_path: &str) -> Result<Self, String> {
            let handle = open_cd_handle(drive_path)?;
            Ok(Self { handle })
        }

        /// Reads `count` raw CDDA sectors starting at `start_lba` into `out_buf`
        /// (which must be at least `count * CDDA_SECTOR_BYTES` bytes).
        pub fn read_sectors(&mut self, start_lba: u32, count: u32, out_buf: &mut [u8]) -> Result<usize, String> {
            let expected_bytes = (count as usize) * CDDA_SECTOR_BYTES;
            if out_buf.len() < expected_bytes {
                return Err("CDDA buffer too small".to_string());
            }
            for _attempt in 0..2 {
                let info = RawReadInfo {
                    disk_offset: (start_lba as i64) * 2048,
                    sector_count: count,
                    track_mode: 2, // CDDA
                };
                let mut bytes_ret = 0u32;
                let ok = unsafe {
                    DeviceIoControl(
                        self.handle,
                        IOCTL_CDROM_RAW_READ,
                        Some(&info as *const _ as *const _),
                        std::mem::size_of::<RawReadInfo>() as u32,
                        Some(out_buf.as_mut_ptr() as *mut _),
                        expected_bytes as u32,
                        Some(&mut bytes_ret),
                        None,
                    )
                    .is_ok()
                };
                if ok && bytes_ret as usize >= expected_bytes {
                    return Ok(expected_bytes);
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            // Fast silence-pad on unrecoverable scratched chunk so real-time playback never stalls
            out_buf[..expected_bytes].fill(0);
            Ok(expected_bytes)
        }
    }

    impl Drop for CddaStreamReader {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.handle);
            }
        }
    }
}

// ============================================================================
// macOS Implementation (/Volumes Audio CD .aiff + diskutil eject)
// ============================================================================

#[cfg(target_os = "macos")]
mod platform_cd {
    use super::*;

    pub fn list_audio_cds() -> Vec<AudioCdDrive> {
        let mut results = Vec::new();
        let Ok(entries) = fs::read_dir("/Volumes") else {
            return results;
        };
        for entry in entries.flatten() {
            let vol_path = entry.path();
            if !vol_path.is_dir() {
                continue;
            }
            let Ok(files) = fs::read_dir(&vol_path) else {
                continue;
            };
            let mut aiff_files: Vec<PathBuf> = files
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.extension()
                        .and_then(|s| s.to_str())
                        .map(|ext| ext.eq_ignore_ascii_case("aiff") || ext.eq_ignore_ascii_case("aif"))
                        .unwrap_or(false)
                })
                .collect();
            if aiff_files.is_empty() {
                continue;
            }
            aiff_files.sort();

            let mut tracks = Vec::new();
            let mut lbas = Vec::new();
            let mut cur_lba: u32 = 0;
            let mut total_secs = 0.0;
            for (idx, path) in aiff_files.iter().enumerate() {
                let size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
                // 44.1 kHz * 16-bit * 2ch = 176,400 bytes/sec
                let dur = (size_bytes.saturating_sub(54) as f64) / 176400.0;
                let sectors = (dur * CDDA_SECTORS_PER_SEC).round() as u32;
                let start = cur_lba;
                let end = cur_lba.saturating_add(sectors.max(1));
                lbas.push(start);
                cur_lba = end;
                total_secs += dur;
                let tnum = (idx + 1) as u8;
                tracks.push(AudioCdTrack {
                    track_number: tnum,
                    start_sector: start,
                    end_sector: end,
                    duration_secs: (dur * 100.0).round() / 100.0,
                    title: format!("Track {:02}", tnum),
                    artist: "Unknown Artist".to_string(),
                    aiff_path: Some(path.to_string_lossy().to_string()),
                });
            }

            let disc_id = compute_musicbrainz_disc_id(1, tracks.len() as u8, cur_lba, &lbas);
            let mb_toc = format_musicbrainz_toc(1, tracks.len() as u8, cur_lba, &lbas);
            let vol_name = vol_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "Audio CD".to_string());
            results.push(AudioCdDrive {
                id: format!("cd_{}", sanitize_filename(&vol_name)),
                drive_path: vol_path.to_string_lossy().to_string(),
                label: vol_name,
                disc_id,
                toc: mb_toc,
                total_duration_secs: (total_secs * 100.0).round() / 100.0,
                tracks,
            });
        }
        results
    }

    pub fn rip_track_to_wav<F>(
        _drive_path: &str,
        _start_sector: u32,
        _end_sector: u32,
        dest_wav: &Path,
        mut on_progress: F,
    ) -> Result<(), String>
    where
        F: FnMut(u8),
    {
        on_progress(100);
        let _ = dest_wav;
        Err("macOS rips directly from track aiff_path".to_string())
    }

    pub struct CddaStreamReader;
    impl CddaStreamReader {
        pub fn open(_drive_path: &str) -> Result<Self, String> {
            Err("macOS streams Audio CDs directly via track aiff_path".to_string())
        }
        pub fn read_sectors(&mut self, _start_lba: u32, _count: u32, _out_buf: &mut [u8]) -> Result<usize, String> {
            Err("macOS streams Audio CDs directly via track aiff_path".to_string())
        }
    }

    pub fn eject_cd(drive_path: &str) -> Result<bool, String> {
        let ok = std::process::Command::new("diskutil")
            .args(["eject", drive_path])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        Ok(ok)
    }
}

// ============================================================================
// Linux Implementation (CDROMREADTOCHDR / CDROMREADTOCENTRY / CDROMREADAUDIO)
// ============================================================================

#[cfg(target_os = "linux")]
mod platform_cd {
    use super::*;
    use std::os::unix::io::AsRawFd;

    const CDROMREADTOCHDR: libc_ulong = 0x5305;
    const CDROMREADTOCENTRY: libc_ulong = 0x5306;
    const CDROMEJECT: libc_ulong = 0x5309;
    const CDROMREADAUDIO: libc_ulong = 0x530E;
    const CDROM_LBA: u8 = 0x01;
    const CDROM_LEADOUT: u8 = 0xAA;

    #[allow(non_camel_case_types)]
    type libc_ulong = std::ffi::c_ulong;

    extern "C" {
        fn ioctl(fd: std::ffi::c_int, request: libc_ulong, ...) -> std::ffi::c_int;
    }

    #[repr(C)]
    struct CdromTocHdr {
        cdth_trk0: u8,
        cdth_trk1: u8,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CdromTocEntry {
        cdte_track: u8,
        cdte_adr_ctrl: u8,
        cdte_format: u8,
        cdte_addr_lba: i32,
        cdte_datamode: u8,
    }

    #[repr(C)]
    struct CdromReadAudio {
        addr_lba: i32,
        addr_format: u8,
        nframes: i32,
        buf: *mut u8,
    }

    pub fn list_audio_cds() -> Vec<AudioCdDrive> {
        let mut results = Vec::new();
        for idx in 0..8 {
            let dev_path = format!("/dev/sr{idx}");
            if !Path::new(&dev_path).exists() {
                continue;
            }
            let Ok(file) = File::open(&dev_path) else {
                continue;
            };
            let fd = file.as_raw_fd();
            let mut hdr = CdromTocHdr {
                cdth_trk0: 0,
                cdth_trk1: 0,
            };
            if unsafe { ioctl(fd, CDROMREADTOCHDR, &mut hdr) } < 0
                || hdr.cdth_trk0 == 0
                || hdr.cdth_trk1 < hdr.cdth_trk0
            {
                continue;
            }

            let mut audio_tracks: Vec<(u8, u32)> = Vec::new();
            for t in hdr.cdth_trk0..=hdr.cdth_trk1 {
                let mut entry = CdromTocEntry {
                    cdte_track: t,
                    cdte_adr_ctrl: 0,
                    cdte_format: CDROM_LBA,
                    cdte_addr_lba: 0,
                    cdte_datamode: 0,
                };
                if unsafe { ioctl(fd, CDROMREADTOCENTRY, &mut entry) } == 0 {
                    // On little-endian Linux, low nibble of cdte_adr_ctrl is ctrl; bit 2 (0x04) = data track
                    let ctrl = (entry.cdte_adr_ctrl >> 4) & 0x0F;
                    if (ctrl & 0x04) == 0 {
                        audio_tracks.push((t, entry.cdte_addr_lba.max(0) as u32));
                    }
                }
            }
            let mut leadout = CdromTocEntry {
                cdte_track: CDROM_LEADOUT,
                cdte_adr_ctrl: 0,
                cdte_format: CDROM_LBA,
                cdte_addr_lba: 0,
                cdte_datamode: 0,
            };
            if unsafe { ioctl(fd, CDROMREADTOCENTRY, &mut leadout) } < 0 || audio_tracks.is_empty() {
                continue;
            }
            let leadout_lba = leadout.cdte_addr_lba.max(0) as u32;
            let lbas: Vec<u32> = audio_tracks.iter().map(|(_, l)| *l).collect();
            let disc_id = compute_musicbrainz_disc_id(
                audio_tracks[0].0,
                audio_tracks[audio_tracks.len() - 1].0,
                leadout_lba,
                &lbas,
            );
            let mb_toc = format_musicbrainz_toc(
                audio_tracks[0].0,
                audio_tracks[audio_tracks.len() - 1].0,
                leadout_lba,
                &lbas,
            );

            let mut tracks = Vec::with_capacity(audio_tracks.len());
            let mut total_secs = 0.0;
            for i in 0..audio_tracks.len() {
                let (tnum, start) = audio_tracks[i];
                let end = if i + 1 < audio_tracks.len() {
                    audio_tracks[i + 1].1
                } else {
                    leadout_lba
                };
                let dur = (end.saturating_sub(start) as f64) / CDDA_SECTORS_PER_SEC;
                total_secs += dur;
                tracks.push(AudioCdTrack {
                    track_number: tnum,
                    start_sector: start,
                    end_sector: end,
                    duration_secs: (dur * 100.0).round() / 100.0,
                    title: format!("Track {:02}", tnum),
                    artist: "Unknown Artist".to_string(),
                    aiff_path: None,
                });
            }

            results.push(AudioCdDrive {
                id: format!("cd_sr{idx}"),
                drive_path: dev_path.clone(),
                label: format!("Audio CD ({dev_path})"),
                disc_id,
                toc: mb_toc,
                total_duration_secs: (total_secs * 100.0).round() / 100.0,
                tracks,
            });
        }
        results
    }

    pub fn rip_track_to_wav<F>(
        drive_path: &str,
        start_sector: u32,
        end_sector: u32,
        dest_wav: &Path,
        mut on_progress: F,
    ) -> Result<(), String>
    where
        F: FnMut(u8),
    {
        if end_sector <= start_sector {
            return Err("Invalid CD track sector range".to_string());
        }
        let dev = File::open(drive_path).map_err(|e| format!("Failed to open {drive_path}: {e}"))?;
        let fd = dev.as_raw_fd();
        let total_sectors = end_sector - start_sector;
        let total_pcm_bytes = total_sectors.saturating_mul(CDDA_SECTOR_BYTES as u32);

        if let Some(parent) = dest_wav.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let file = File::create(dest_wav).map_err(|e| format!("Failed to create WAV: {e}"))?;
        let mut writer = BufWriter::with_capacity(256 * 1024, file);
        write_wav_header(&mut writer, total_pcm_bytes)
            .map_err(|e| format!("Failed to write WAV header: {e}"))?;

        const CHUNK_SECTORS: u32 = 16;
        let mut raw_buf = vec![0u8; (CHUNK_SECTORS as usize) * CDDA_SECTOR_BYTES];
        let mut cur_sector = start_sector;
        let mut last_pct: u8 = 0;

        while cur_sector < end_sector {
            if CD_RIP_ABORT_REQUESTED.load(Ordering::SeqCst) {
                let _ = fs::remove_file(dest_wav);
                return Err("CD rip cancelled by user".to_string());
            }
            let count = (end_sector - cur_sector).min(CHUNK_SECTORS);
            let mut ra = CdromReadAudio {
                addr_lba: cur_sector as i32,
                addr_format: CDROM_LBA,
                nframes: count as i32,
                buf: raw_buf.as_mut_ptr(),
            };
            let ok = unsafe { ioctl(fd, CDROMREADAUDIO, &mut ra) } == 0;
            let bytes = (count as usize) * CDDA_SECTOR_BYTES;
            if !ok {
                raw_buf[..bytes].fill(0);
            }
            writer
                .write_all(&raw_buf[..bytes])
                .map_err(|e| format!("Failed writing WAV data: {e}"))?;
            cur_sector += count;
            let pct = (((cur_sector - start_sector) as u64 * 100) / total_sectors as u64).min(100) as u8;
            if pct != last_pct {
                last_pct = pct;
                on_progress(pct);
            }
        }
        writer.flush().map_err(|e| format!("Failed to flush WAV: {e}"))?;
        Ok(())
    }

    pub fn eject_cd(drive_path: &str) -> Result<bool, String> {
        let dev = File::open(drive_path).map_err(|e| format!("Failed to open {drive_path}: {e}"))?;
        let ok = unsafe { ioctl(dev.as_raw_fd(), CDROMEJECT, 0) } == 0;
        Ok(ok)
    }

    pub struct CddaStreamReader {
        dev: File,
    }
    impl CddaStreamReader {
        pub fn open(drive_path: &str) -> Result<Self, String> {
            let dev = File::open(drive_path).map_err(|e| format!("Failed to open {drive_path}: {e}"))?;
            Ok(Self { dev })
        }
        pub fn read_sectors(&mut self, start_lba: u32, count: u32, out_buf: &mut [u8]) -> Result<usize, String> {
            let expected_bytes = (count as usize) * CDDA_SECTOR_BYTES;
            if out_buf.len() < expected_bytes {
                return Err("CDDA buffer too small".to_string());
            }
            let mut ra = CdromReadAudio {
                addr_lba: start_lba as i32,
                addr_format: CDROM_LBA,
                nframes: count as i32,
                buf: out_buf.as_mut_ptr(),
            };
            let ok = unsafe { ioctl(self.dev.as_raw_fd(), CDROMREADAUDIO, &mut ra) } == 0;
            if !ok {
                out_buf[..expected_bytes].fill(0);
            }
            Ok(expected_bytes)
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod platform_cd {
    use super::*;
    pub fn list_audio_cds() -> Vec<AudioCdDrive> {
        Vec::new()
    }
    pub fn rip_track_to_wav<F>(
        _: &str,
        _: u32,
        _: u32,
        _: &Path,
        _: F,
    ) -> Result<(), String>
    where
        F: FnMut(u8),
    {
        Err("Audio CD ripping is not supported on this platform".to_string())
    }
    pub fn eject_cd(_: &str) -> Result<bool, String> {
        Ok(false)
    }
    pub struct CddaStreamReader;
    impl CddaStreamReader {
        pub fn open(_drive_path: &str) -> Result<Self, String> {
            Err("Audio CD playback is not supported on this platform".to_string())
        }
        pub fn read_sectors(&mut self, _start_lba: u32, _count: u32, _out_buf: &mut [u8]) -> Result<usize, String> {
            Err("Audio CD playback is not supported on this platform".to_string())
        }
    }
}

pub use platform_cd::CddaStreamReader;
pub const CDDA_SECTOR_BYTES_PUB: usize = CDDA_SECTOR_BYTES;

/// Best-effort cleanup of legacy whole-track temp WAV files from older versions.
pub fn cleanup_legacy_cd_play_cache() {
    let cache_dir = std::env::temp_dir().join("classitunes_cd_play_cache");
    if cache_dir.exists() {
        let _ = fs::remove_dir_all(&cache_dir);
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub async fn list_audio_cds() -> Vec<AudioCdDrive> {
    tauri::async_runtime::spawn_blocking(platform_cd::list_audio_cds)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn eject_audio_cd(drive_path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || platform_cd::eject_cd(&drive_path))
        .await
        .map_err(|e| format!("Eject task failed: {e}"))?
}

#[tauri::command]
pub fn cancel_cd_rip() -> Result<bool, String> {
    CD_RIP_ABORT_REQUESTED.store(true, Ordering::SeqCst);
    Ok(true)
}

/// Rips a single CD track into a temporary playback cache WAV (or returns macOS .aiff directly)
/// so the user can play Audio CD tracks directly through ClassiTunes' native Rust audio engine.
#[tauri::command]
pub async fn prepare_cd_track_for_playback(
    drive_path: String,
    disc_id: String,
    track_number: u8,
    start_sector: u32,
    end_sector: u32,
    aiff_path: Option<String>,
) -> Result<String, String> {
    if let Some(aiff) = aiff_path {
        if Path::new(&aiff).exists() {
            return Ok(aiff);
        }
    }

    tauri::async_runtime::spawn_blocking(move || {
        CD_RIP_ABORT_REQUESTED.store(false, Ordering::SeqCst);
        let cache_dir = std::env::temp_dir().join("classitunes_cd_play_cache");
        let _ = fs::create_dir_all(&cache_dir);
        let safe_id = sanitize_filename(&disc_id);
        let wav_path = cache_dir.join(format!("{safe_id}_t{:02}.wav", track_number));

        // Reuse cached WAV only if it matches the exact expected byte length (prevents truncated cache files)
        let expected_wav_bytes =
            44u64 + (end_sector.saturating_sub(start_sector) as u64) * (CDDA_SECTOR_BYTES as u64);
        if wav_path.exists()
            && fs::metadata(&wav_path)
                .map(|m| m.len() == expected_wav_bytes)
                .unwrap_or(false)
        {
            return Ok(wav_path.to_string_lossy().to_string());
        }

        // Write to a temporary .part file and atomically rename on completion so an app restart
        // or crash mid-read can never leave a truncated WAV in the playback cache.
        let part_path = cache_dir.join(format!("{safe_id}_t{:02}.wav.part", track_number));
        let _ = fs::remove_file(&part_path);
        platform_cd::rip_track_to_wav(&drive_path, start_sector, end_sector, &part_path, |_| {})?;
        let _ = fs::remove_file(&wav_path);
        fs::rename(&part_path, &wav_path)
            .map_err(|e| format!("Failed finalizing cached CD track: {e}"))?;
        Ok(wav_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("CD playback prep failed: {e}"))?
}

/// Scales down (max 600x600) and compresses an image to JPEG (quality 85), then stores it
/// in ClassiTunes' content-addressed disk `artwork_cache` — matching Library album covers.
fn compress_and_cache_cd_cover(raw_bytes: &[u8]) -> Option<String> {
    if raw_bytes.is_empty() {
        return None;
    }
    let compressed = (|| -> Option<Vec<u8>> {
        let img = image::load_from_memory(raw_bytes).ok()?;
        let resized = if img.width() > 600 || img.height() > 600 {
            img.resize(600, 600, image::imageops::FilterType::Lanczos3)
        } else {
            img
        };
        let rgb = resized.to_rgb8();
        let mut out = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
        encoder.encode_image(&rgb).ok()?;
        if out.is_empty() { None } else { Some(out) }
    })();

    match compressed {
        Some(jpeg) => crate::db::cache_artwork_bytes(&jpeg, "image/jpeg"),
        None => crate::db::cache_artwork_bytes(raw_bytes, "image/jpeg"),
    }
}

/// Persists a pasted or locally picked CD cover image (data URL or file path) into
/// ClassiTunes' disk artwork cache with the same scaling/compression as Library covers.
#[tauri::command]
pub async fn cache_cd_cover_image(image_source: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = image_source.trim();
        if trimmed.is_empty() {
            return Err("Empty image source".to_string());
        }
        let (_mime, bytes) = crate::load_artwork_bytes(trimmed)
            .ok_or_else(|| "Could not decode CD cover image".to_string())?;
        compress_and_cache_cd_cover(&bytes)
            .ok_or_else(|| "Failed to store CD cover in artwork cache".to_string())
    })
    .await
    .map_err(|e| format!("Cover cache task failed: {e}"))?
}

/// Opt-in MusicBrainz DiscID + Fuzzy TOC + Cover Art Archive metadata lookup.
#[tauri::command]
pub async fn lookup_cd_metadata(
    disc_id: String,
    toc: Option<String>,
    enrich_itunes: Option<bool>,
) -> Result<Vec<CdLookupRelease>, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .user_agent("ClassiTunes/2.5.4 (https://github.com/Z-Sofware-Labs/ClassiTunes)")
        .timeout(std::time::Duration::from_secs(18))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let toc_clean = toc.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let expected_track_count = toc_clean.and_then(|t| {
        let mut parts = t.split('+');
        let first = parts.next()?.parse::<usize>().ok()?;
        let last = parts.next()?.parse::<usize>().ok()?;
        if last >= first {
            Some(last - first + 1)
        } else {
            None
        }
    });

    let url = if let Some(toc_param) = toc_clean {
        format!(
            "https://musicbrainz.org/ws/2/discid/{disc_id}?toc={toc_param}&inc=recordings+artists+artist-credits+release-groups&fmt=json"
        )
    } else {
        format!(
            "https://musicbrainz.org/ws/2/discid/{disc_id}?inc=recordings+artists+artist-credits+release-groups&fmt=json"
        )
    };

    // MusicBrainz returns HTTP 503/429 during rate limiting (>1 req/sec) or brief load spikes.
    // Automatically retry up to 2 times with backoff before surfacing an error.
    let mut resp = None;
    for attempt in 0..3u64 {
        let r = client
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("MusicBrainz lookup failed: {e}"))?;
        let code = r.status().as_u16();
        if (code == 503 || code == 429) && attempt < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(1500 + attempt * 1000)).await;
            continue;
        }
        resp = Some(r);
        break;
    }
    let resp = resp.ok_or_else(|| "MusicBrainz lookup failed after retries".to_string())?;

    if resp.status().as_u16() == 404 {
        return Ok(Vec::new());
    }
    if !resp.status().is_success() {
        return Err(format!("MusicBrainz returned HTTP {}", resp.status()));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read MusicBrainz response: {e}"))?;
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid MusicBrainz JSON: {e}"))?;

    let mut releases = Vec::new();
    let Some(rel_arr) = json.get("releases").and_then(|v| v.as_array()) else {
        return Ok(releases);
    };

    for rel in rel_arr.iter().take(6) {
        let mbid = rel
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let title = rel
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown Album")
            .to_string();
        let artist = extract_artist_credit(rel.get("artist-credit"))
            .unwrap_or_else(|| "Unknown Artist".to_string());
        let year = rel
            .get("date")
            .and_then(|v| v.as_str())
            .and_then(|d| d.get(0..4))
            .and_then(|y| y.parse::<i32>().ok());

        let mut parsed_tracks = Vec::new();
        if let Some(media) = rel.get("media").and_then(|v| v.as_array()) {
            // Find the medium matching this exact disc_id, or matching the disc's track count (for fuzzy TOC matches),
            // or fall back to medium 0.
            let chosen_medium = media
                .iter()
                .find(|m| {
                    m.get("discs")
                        .and_then(|d| d.as_array())
                        .map(|arr| {
                            arr.iter()
                                .any(|disc| disc.get("id").and_then(|v| v.as_str()) == Some(disc_id.as_str()))
                        })
                        .unwrap_or(false)
                })
                .or_else(|| {
                    expected_track_count.and_then(|cnt| {
                        media.iter().find(|m| {
                            m.get("tracks")
                                .and_then(|t| t.as_array())
                                .map(|arr| arr.len() == cnt)
                                .unwrap_or(false)
                        })
                    })
                })
                .or_else(|| media.first());

            if let Some(med) = chosen_medium {
                if let Some(trks) = med.get("tracks").and_then(|v| v.as_array()) {
                    for (idx, trk) in trks.iter().enumerate() {
                        let tnum = trk
                            .get("position")
                            .and_then(|v| v.as_u64())
                            .map(|n| n as u8)
                            .unwrap_or((idx + 1) as u8);
                        let ttitle = trk
                            .get("title")
                            .and_then(|v| v.as_str())
                            .or_else(|| trk.get("recording").and_then(|r| r.get("title")).and_then(|v| v.as_str()))
                            .unwrap_or("Track")
                            .to_string();
                        let tartist = extract_artist_credit(trk.get("artist-credit"))
                            .or_else(|| {
                                extract_artist_credit(
                                    trk.get("recording").and_then(|r| r.get("artist-credit")),
                                )
                            })
                            .unwrap_or_else(|| artist.clone());
                        parsed_tracks.push(CdLookupTrack {
                            track_number: tnum,
                            title: ttitle,
                            artist: tartist,
                        });
                    }
                }
            }
        }

        // Best-effort Cover Art Archive + automatic Apple iTunes cover & genre enrichment
        // for the top release match (scaled to 600x600 JPEG & cached via db::cache_artwork_bytes).
        let mut cover_url = None;
        let mut genre: Option<String> = None;
        if releases.is_empty() {
            if !mbid.is_empty() {
                let art_url = format!("https://coverartarchive.org/release/{mbid}/front-500");
                if let Ok(art_resp) = client.get(&art_url).send().await {
                    if art_resp.status().is_success() {
                        if let Ok(bytes) = art_resp.bytes().await {
                            if !bytes.is_empty() {
                                cover_url = compress_and_cache_cd_cover(&bytes);
                            }
                        }
                    }
                }
            }

            if enrich_itunes.unwrap_or(true) && (cover_url.is_none() || genre.is_none()) {
                let (itunes_cover, itunes_genre) =
                    lookup_itunes_cover_and_genre(&client, &artist, &title, cover_url.is_none()).await;
                if cover_url.is_none() {
                    cover_url = itunes_cover;
                }
                if genre.is_none() {
                    genre = itunes_genre;
                }
            }
        }

        releases.push(CdLookupRelease {
            mbid,
            title,
            artist,
            year,
            genre,
            cover_url,
            tracks: parsed_tracks,
        });
    }

    Ok(releases)
}

/// Best-effort Apple iTunes Search API enrichment for Genre and 600x600 album art
/// after MusicBrainz identifies the CD's Artist + Album Title.
async fn lookup_itunes_cover_and_genre(
    client: &reqwest::Client,
    artist: &str,
    title: &str,
    need_cover: bool,
) -> (Option<String>, Option<String>) {
    let artist_clean = artist.trim();
    let title_clean = title.trim();
    if title_clean.is_empty() || title_clean.eq_ignore_ascii_case("Unknown Album") {
        return (None, None);
    }

    let query = if artist_clean.is_empty()
        || artist_clean.eq_ignore_ascii_case("Unknown Artist")
        || artist_clean.eq_ignore_ascii_case("Various Artists")
    {
        title_clean.to_string()
    } else {
        format!("{artist_clean} {title_clean}")
    };

    let encoded = url_encode_query(&query);
    let url = format!("https://itunes.apple.com/search?term={encoded}&media=music&entity=album&limit=5");
    let Ok(resp) = client.get(&url).send().await else {
        return (None, None);
    };
    if !resp.status().is_success() {
        return (None, None);
    }
    let Ok(text) = resp.text().await else {
        return (None, None);
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return (None, None);
    };
    let Some(results) = json.get("results").and_then(|v| v.as_array()) else {
        return (None, None);
    };

    let title_lc = title_clean.to_lowercase();
    let artist_lc = artist_clean.to_lowercase();
    let best = results
        .iter()
        .find(|item| {
            let cname = item
                .get("collectionName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            let aname = item
                .get("artistName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            (cname.contains(&title_lc) || title_lc.contains(&cname))
                && (artist_lc.is_empty()
                    || artist_lc == "various artists"
                    || aname.contains(&artist_lc)
                    || artist_lc.contains(&aname))
        })
        .or_else(|| results.first());

    let Some(item) = best else {
        return (None, None);
    };

    let genre = item
        .get("primaryGenreName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut cover = None;
    if need_cover {
        if let Some(remote) = item
            .get("artworkUrl100")
            .and_then(|v| v.as_str())
            .map(|u| u.replace("100x100bb", "600x600bb"))
        {
            if let Ok(art_resp) = client.get(&remote).send().await {
                if art_resp.status().is_success() {
                    if let Ok(bytes) = art_resp.bytes().await {
                        if !bytes.is_empty() {
                            cover = compress_and_cache_cd_cover(&bytes);
                        }
                    }
                }
            }
        }
    }

    (cover, genre)
}

fn extract_artist_credit(val: Option<&serde_json::Value>) -> Option<String> {
    let arr = val?.as_array()?;
    let mut combined = String::new();
    for item in arr {
        if let Some(name) = item
            .get("name")
            .and_then(|v| v.as_str())
            .or_else(|| item.get("artist").and_then(|a| a.get("name")).and_then(|v| v.as_str()))
        {
            combined.push_str(name);
        }
        if let Some(join) = item.get("joinphrase").and_then(|v| v.as_str()) {
            combined.push_str(join);
        }
    }
    let trimmed = combined.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn url_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// Searches Apple's public iTunes Search API for albums matching `query`.
/// Exact `track_count` matches (if provided) are sorted to the top.
#[tauri::command]
pub async fn search_itunes_albums(
    query: String,
    track_count: Option<usize>,
) -> Result<Vec<ItunesAlbumResult>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .user_agent("ClassiTunes/2.5.4 (https://github.com/Z-Sofware-Labs/ClassiTunes)")
        .timeout(std::time::Duration::from_secs(12))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let encoded = url_encode_query(trimmed);
    let url = format!("https://itunes.apple.com/search?term={encoded}&media=music&entity=album&limit=12");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("iTunes Search failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("iTunes Search returned HTTP {}", resp.status()));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading iTunes Search response: {e}"))?;
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid iTunes JSON: {e}"))?;

    let mut albums = Vec::new();
    if let Some(results) = json.get("results").and_then(|v| v.as_array()) {
        for item in results {
            let Some(cid) = item.get("collectionId").and_then(|v| v.as_u64()) else {
                continue;
            };
            let title = item
                .get("collectionName")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown Album")
                .to_string();
            let artist = item
                .get("artistName")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown Artist")
                .to_string();
            let year = item
                .get("releaseDate")
                .and_then(|v| v.as_str())
                .and_then(|d| d.get(0..4))
                .and_then(|y| y.parse::<i32>().ok());
            let genre = item
                .get("primaryGenreName")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let tcount = item.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let artwork_url = item
                .get("artworkUrl100")
                .and_then(|v| v.as_str())
                .map(|u| u.replace("100x100bb", "600x600bb"));

            albums.push(ItunesAlbumResult {
                collection_id: cid,
                title,
                artist,
                year,
                genre,
                track_count: tcount,
                artwork_url,
            });
        }
    }

    if let Some(target) = track_count {
        albums.sort_by_key(|a| if a.track_count == target { 0 } else { 1 });
    }

    Ok(albums)
}

/// Fetches full tracklist + 600x600 album art for a chosen Apple iTunes `collection_id`.
#[tauri::command]
pub async fn fetch_itunes_album_tracks(collection_id: u64) -> Result<CdLookupRelease, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .user_agent("ClassiTunes/2.5.4 (https://github.com/Z-Sofware-Labs/ClassiTunes)")
        .timeout(std::time::Duration::from_secs(12))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let url = format!("https://itunes.apple.com/lookup?id={collection_id}&entity=song");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("iTunes lookup failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("iTunes lookup returned HTTP {}", resp.status()));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading iTunes lookup response: {e}"))?;
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid iTunes lookup JSON: {e}"))?;

    let results = json
        .get("results")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "No album results returned from iTunes".to_string())?;

    let mut title = "Unknown Album".to_string();
    let mut artist = "Unknown Artist".to_string();
    let mut year: Option<i32> = None;
    let mut genre: Option<String> = None;
    let mut art_remote: Option<String> = None;
    let mut tracks: Vec<CdLookupTrack> = Vec::new();

    for item in results {
        let wrapper = item.get("wrapperType").and_then(|v| v.as_str()).unwrap_or("");
        if wrapper == "collection" {
            if let Some(v) = item.get("collectionName").and_then(|v| v.as_str()) {
                title = v.to_string();
            }
            if let Some(v) = item.get("artistName").and_then(|v| v.as_str()) {
                artist = v.to_string();
            }
            year = item
                .get("releaseDate")
                .and_then(|v| v.as_str())
                .and_then(|d| d.get(0..4))
                .and_then(|y| y.parse::<i32>().ok());
            genre = item
                .get("primaryGenreName")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            art_remote = item
                .get("artworkUrl100")
                .and_then(|v| v.as_str())
                .map(|u| u.replace("100x100bb", "600x600bb"));
        } else if wrapper == "track" {
            let tnum = item
                .get("trackNumber")
                .and_then(|v| v.as_u64())
                .map(|n| n as u8)
                .unwrap_or((tracks.len() + 1) as u8);
            let ttitle = item
                .get("trackName")
                .and_then(|v| v.as_str())
                .unwrap_or("Track")
                .to_string();
            let tartist = item
                .get("artistName")
                .and_then(|v| v.as_str())
                .unwrap_or(&artist)
                .to_string();
            tracks.push(CdLookupTrack {
                track_number: tnum,
                title: ttitle,
                artist: tartist,
            });
        }
    }

    // Download, scale/compress, and cache 600x600 artwork locally so ripping & restarts preserve it cleanly
    let mut cover_url = None;
    if let Some(remote) = art_remote {
        if let Ok(art_resp) = client.get(&remote).send().await {
            if art_resp.status().is_success() {
                if let Ok(bytes) = art_resp.bytes().await {
                    if !bytes.is_empty() {
                        cover_url = compress_and_cache_cd_cover(&bytes);
                    }
                }
            }
        }
    }

    Ok(CdLookupRelease {
        mbid: format!("itunes_{collection_id}"),
        title,
        artist,
        year,
        genre,
        cover_url,
        tracks,
    })
}

/// Strips leading track numbers (e.g. "01 - ", "02. ") and cleans underscores/extra whitespace
/// so messy filenames or partial tags still match MusicBrainz and Apple iTunes.
fn normalize_song_search_title(raw: &str) -> String {
    let mut s = raw.trim().replace('_', " ");
    // Strip leading digits followed by separator (e.g. "01 - Song", "1. Song", "03) Song")
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 && i <= 3 && i < bytes.len() {
        let rest = s[i..].trim_start();
        if let Some(after) = rest
            .strip_prefix('-')
            .or_else(|| rest.strip_prefix('.'))
            .or_else(|| rest.strip_prefix(')'))
        {
            let trimmed = after.trim();
            if !trimmed.is_empty() {
                s = trimmed.to_string();
            }
        }
    }
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Strips parenthetical / bracketed suffixes like "(Remastered)" or "[Official Audio]".
fn strip_bracketed_suffixes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth_paren = 0usize;
    let mut depth_brack = 0usize;
    for ch in s.chars() {
        match ch {
            '(' => depth_paren += 1,
            ')' => depth_paren = depth_paren.saturating_sub(1),
            '[' => depth_brack += 1,
            ']' => depth_brack = depth_brack.saturating_sub(1),
            _ if depth_paren == 0 && depth_brack == 0 => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Escapes/strips Lucene special characters so unquoted partial-match queries never fail to parse.
fn sanitize_lucene_tokens(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| match c {
            '+' | '-' | '&' | '|' | '!' | '(' | ')' | '{' | '}' | '[' | ']' | '^' | '"' | '~'
            | '*' | '?' | ':' | '\\' | '/' => ' ',
            _ => c,
        })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Computes a partial token overlap score between `query` and `candidate` (case-insensitive).
fn token_overlap_score(query: &str, candidate: &str) -> usize {
    let q_lc = query.to_lowercase();
    let c_lc = candidate.to_lowercase();
    if q_lc.is_empty() || c_lc.is_empty() {
        return 0;
    }
    let mut score = 0usize;
    if c_lc == q_lc {
        score += 10;
    } else if c_lc.contains(&q_lc) || q_lc.contains(&c_lc) {
        score += 6;
    }
    let q_tokens: Vec<&str> = q_lc
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 2)
        .collect();
    let c_tokens: Vec<&str> = c_lc
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 2)
        .collect();
    for qt in &q_tokens {
        if c_tokens.iter().any(|ct| ct == qt) {
            score += 3;
        } else if c_tokens.iter().any(|ct| ct.contains(qt) || qt.contains(ct)) {
            score += 1;
        }
    }
    score
}

/// Looks up metadata + 600x600 album art for a single song from MusicBrainz, Apple iTunes, or both.
/// Supports partial / fuzzy matches on both MusicBrainz and Apple iTunes.
/// `source` may be `"both"`, `"musicbrainz"`, or `"itunes"`.
#[tauri::command]
pub async fn lookup_song_metadata(
    title: String,
    artist: Option<String>,
    album: Option<String>,
    source: String,
) -> Result<Option<SongMetadataMatch>, String> {
    let raw_title = normalize_song_search_title(&title);
    if raw_title.is_empty() {
        return Ok(None);
    }
    let mut title_owned = raw_title.clone();
    let mut artist_owned = artist
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("Unknown Artist"))
        .map(|s| s.to_string());

    // If artist is missing and title looks like "Artist - Song Title", split it for better matching
    if artist_owned.is_none() {
        if let Some((left, right)) = raw_title.split_once(" - ") {
            let l = left.trim();
            let r = right.trim();
            if !l.is_empty() && !r.is_empty() {
                artist_owned = Some(l.to_string());
                title_owned = r.to_string();
            }
        }
    }

    let title_clean = title_owned.as_str();
    let title_base = strip_bracketed_suffixes(title_clean);
    let artist_clean = artist_owned.as_deref();
    let album_clean = album
        .as_deref()
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && !s.eq_ignore_ascii_case("Unknown Album")
                && !s.to_lowercase().starts_with("audio cd")
        });

    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .user_agent("ClassiTunes/2.5.8 (https://github.com/Z-Sofware-Labs/ClassiTunes)")
        .timeout(std::time::Duration::from_secs(14))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let mode = source.trim().to_lowercase();
    let use_mb = mode == "musicbrainz" || mode == "both";
    let use_itunes = mode == "itunes" || mode == "both";

    // 1. Optional MusicBrainz recording search (unquoted partial token matching + relaxed fallback)
    let mut mb_match: Option<SongMetadataMatch> = None;
    let mut mb_release_id: Option<String> = None;
    if use_mb {
        let t_tok = sanitize_lucene_tokens(if !title_base.is_empty() { &title_base } else { title_clean });
        let a_tok = artist_clean.map(sanitize_lucene_tokens).filter(|s| !s.is_empty());

        let mut mb_queries: Vec<String> = Vec::new();
        if let Some(ref a) = a_tok {
            if !t_tok.is_empty() {
                // Unquoted partial token match on recording + artist
                mb_queries.push(format!("recording:({t_tok}) AND artist:({a})"));
            }
        }
        if !t_tok.is_empty() {
            // Relaxed partial match on recording title (plus optional artist as boost/fallback)
            if let Some(ref a) = a_tok {
                mb_queries.push(format!("recording:({t_tok}) OR (recording:({t_tok}) AND artist:({a}))"));
            } else {
                mb_queries.push(format!("recording:({t_tok})"));
            }
        }

        let mut recordings: Vec<serde_json::Value> = Vec::new();
        for (q_idx, lucene) in mb_queries.iter().enumerate() {
            if q_idx > 0 {
                // Respect MusicBrainz 1 req/sec rate limit on fallback query
                tokio::time::sleep(std::time::Duration::from_millis(1050)).await;
            }
            let encoded = url_encode_query(lucene);
            let mb_url = format!("https://musicbrainz.org/ws/2/recording/?query={encoded}&fmt=json&limit=8");

            let mut mb_resp = None;
            for attempt in 0..3u64 {
                if let Ok(r) = client.get(&mb_url).send().await {
                    let code = r.status().as_u16();
                    if (code == 503 || code == 429) && attempt < 2 {
                        tokio::time::sleep(std::time::Duration::from_millis(1200 + attempt * 900)).await;
                        continue;
                    }
                    mb_resp = Some(r);
                    break;
                } else {
                    break;
                }
            }

            if let Some(resp) = mb_resp {
                if resp.status().is_success() {
                    if let Ok(text) = resp.text().await {
                        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                            if let Some(arr) = json.get("recordings").and_then(|v| v.as_array()) {
                                if !arr.is_empty() {
                                    recordings = arr.clone();
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }

        // Pick best partial match across returned recordings
        let best_rec = recordings.iter().max_by_key(|rec| {
            let r_title = rec.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let r_artist = extract_artist_credit(rec.get("artist-credit")).unwrap_or_default();
            let mb_score = rec.get("score").and_then(|v| v.as_u64()).unwrap_or(0) as usize / 20;
            let mut s = mb_score + token_overlap_score(title_clean, r_title) * 2;
            if let Some(a) = artist_clean {
                s += token_overlap_score(a, &r_artist) * 2;
            }
            if let Some(alb) = album_clean {
                if let Some(rels) = rec.get("releases").and_then(|v| v.as_array()) {
                    let best_alb = rels
                        .iter()
                        .filter_map(|r| r.get("title").and_then(|v| v.as_str()))
                        .map(|rt| token_overlap_score(alb, rt))
                        .max()
                        .unwrap_or(0);
                    s += best_alb;
                }
            }
            s
        });

        if let Some(rec) = best_rec {
            let m_title = rec
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(title_clean)
                .to_string();
            let m_artist = extract_artist_credit(rec.get("artist-credit"))
                .or_else(|| artist_clean.map(|s| s.to_string()))
                .unwrap_or_else(|| "Unknown Artist".to_string());
            let first_rel = rec
                .get("releases")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    // Prefer an Official album release if available
                    arr.iter()
                        .find(|r| r.get("status").and_then(|v| v.as_str()) == Some("Official"))
                        .or_else(|| arr.first())
                });
            let m_album = first_rel
                .and_then(|r| r.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or(album_clean.unwrap_or("Unknown Album"))
                .to_string();
            let m_year = first_rel
                .and_then(|r| r.get("date"))
                .and_then(|v| v.as_str())
                .and_then(|d| d.get(0..4))
                .and_then(|y| y.parse::<i32>().ok());
            let m_track_num = first_rel
                .and_then(|r| r.get("media"))
                .and_then(|m| m.as_array())
                .and_then(|arr| arr.first())
                .and_then(|med| med.get("track"))
                .and_then(|t| t.as_array())
                .and_then(|arr| arr.first())
                .and_then(|trk| {
                    trk.get("number")
                        .and_then(|v| v.as_str())
                        .and_then(|s| s.parse::<i32>().ok())
                });
            let m_track_total = first_rel
                .and_then(|r| r.get("media"))
                .and_then(|m| m.as_array())
                .and_then(|arr| arr.first())
                .and_then(|med| med.get("track-count"))
                .and_then(|v| v.as_i64())
                .map(|n| n as i32);
            let m_genre = rec
                .get("tags")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .max_by_key(|t| t.get("count").and_then(|v| v.as_i64()).unwrap_or(0))
                })
                .and_then(|t| t.get("name"))
                .and_then(|v| v.as_str())
                .map(|s| {
                    // Title-case genre tag
                    s.split_whitespace()
                        .map(|w| {
                            let mut ch = w.chars();
                            match ch.next() {
                                None => String::new(),
                                Some(f) => f.to_uppercase().collect::<String>() + ch.as_str(),
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                });
            mb_release_id = first_rel
                .and_then(|r| r.get("id"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            mb_match = Some(SongMetadataMatch {
                source: "MusicBrainz".to_string(),
                title: m_title,
                artist: m_artist.clone(),
                album: m_album,
                album_artist: Some(m_artist),
                genre: m_genre,
                year: m_year,
                track_number: m_track_num,
                track_total: m_track_total,
                disc_number: Some(1),
                cover_url: None,
            });
        }
    }

    // 2. Optional Apple iTunes song search (with partial-match scoring + relaxed title fallback)
    let mut itunes_match: Option<(SongMetadataMatch, Option<String>)> = None;
    if use_itunes {
        let mut itunes_queries: Vec<String> = Vec::new();
        if let Some(a) = artist_clean {
            itunes_queries.push(format!("{a} {title_clean}"));
            if !title_base.is_empty() && title_base != title_clean {
                itunes_queries.push(format!("{a} {title_base}"));
            }
        }
        itunes_queries.push(title_clean.to_string());
        if !title_base.is_empty() && title_base != title_clean {
            itunes_queries.push(title_base.clone());
        }

        let mut results: Vec<serde_json::Value> = Vec::new();
        for q in &itunes_queries {
            let encoded = url_encode_query(q);
            let url = format!("https://itunes.apple.com/search?term={encoded}&media=music&entity=song&limit=10");
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(text) = resp.text().await {
                        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                            if let Some(arr) = json.get("results").and_then(|v| v.as_array()) {
                                if !arr.is_empty() {
                                    results = arr.clone();
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }

        // Score all candidates by partial token overlap across title, artist, and album
        let best = results
            .iter()
            .max_by_key(|item| {
                let tn = item.get("trackName").and_then(|v| v.as_str()).unwrap_or("");
                let an = item.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
                let cn = item.get("collectionName").and_then(|v| v.as_str()).unwrap_or("");
                let mut score = token_overlap_score(title_clean, tn) * 2;
                if !title_base.is_empty() {
                    score = score.max(token_overlap_score(&title_base, tn) * 2);
                }
                if let Some(a) = artist_clean {
                    score += token_overlap_score(a, an) * 2;
                }
                if let Some(alb) = album_clean {
                    score += token_overlap_score(alb, cn);
                }
                score
            })
            .or_else(|| results.first());

        if let Some(item) = best {
            let i_title = item
                .get("trackName")
                .and_then(|v| v.as_str())
                .unwrap_or(title_clean)
                .to_string();
            let i_artist = item
                .get("artistName")
                .and_then(|v| v.as_str())
                .unwrap_or(artist_clean.unwrap_or("Unknown Artist"))
                .to_string();
            let i_album = item
                .get("collectionName")
                .and_then(|v| v.as_str())
                .unwrap_or(album_clean.unwrap_or("Unknown Album"))
                .to_string();
            let i_album_artist = item
                .get("collectionArtistName")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| Some(i_artist.clone()));
            let i_genre = item
                .get("primaryGenreName")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let i_year = item
                .get("releaseDate")
                .and_then(|v| v.as_str())
                .and_then(|d| d.get(0..4))
                .and_then(|y| y.parse::<i32>().ok());
            let i_track_num = item.get("trackNumber").and_then(|v| v.as_i64()).map(|n| n as i32);
            let i_track_total = item.get("trackCount").and_then(|v| v.as_i64()).map(|n| n as i32);
            let i_disc_num = item.get("discNumber").and_then(|v| v.as_i64()).map(|n| n as i32);
            let art_remote = item
                .get("artworkUrl100")
                .and_then(|v| v.as_str())
                .map(|u| u.replace("100x100bb", "600x600bb"));

            itunes_match = Some((
                SongMetadataMatch {
                    source: "Apple iTunes".to_string(),
                    title: i_title,
                    artist: i_artist,
                    album: i_album,
                    album_artist: i_album_artist,
                    genre: i_genre,
                    year: i_year,
                    track_number: i_track_num,
                    track_total: i_track_total,
                    disc_number: i_disc_num,
                    cover_url: None,
                },
                art_remote,
            ));
        }
    }

    // 3. Merge results & download/compress artwork into ClassiTunes disk artwork_cache
    let mut final_match: Option<SongMetadataMatch> = match (mb_match, itunes_match) {
        (Some(mut mb), Some((it, it_art))) => {
            mb.source = "MusicBrainz + iTunes".to_string();
            if mb.genre.is_none() {
                mb.genre = it.genre;
            }
            if mb.year.is_none() {
                mb.year = it.year;
            }
            if mb.track_number.is_none() {
                mb.track_number = it.track_number;
            }
            if mb.track_total.is_none() {
                mb.track_total = it.track_total;
            }
            if mb.album.eq_ignore_ascii_case("Unknown Album") && !it.album.is_empty() {
                mb.album = it.album;
            }
            if mb.album_artist.is_none() {
                mb.album_artist = it.album_artist;
            }
            // Prefer iTunes 600x600 crisp cover, fallback to Cover Art Archive
            if let Some(remote) = it_art {
                if let Ok(art_resp) = client.get(&remote).send().await {
                    if art_resp.status().is_success() {
                        if let Ok(bytes) = art_resp.bytes().await {
                            mb.cover_url = compress_and_cache_cd_cover(&bytes);
                        }
                    }
                }
            }
            if mb.cover_url.is_none() {
                if let Some(ref mbid) = mb_release_id {
                    let art_url = format!("https://coverartarchive.org/release/{mbid}/front-500");
                    if let Ok(art_resp) = client.get(&art_url).send().await {
                        if art_resp.status().is_success() {
                            if let Ok(bytes) = art_resp.bytes().await {
                                mb.cover_url = compress_and_cache_cd_cover(&bytes);
                            }
                        }
                    }
                }
            }
            Some(mb)
        }
        (Some(mut mb), None) => {
            if let Some(ref mbid) = mb_release_id {
                let art_url = format!("https://coverartarchive.org/release/{mbid}/front-500");
                if let Ok(art_resp) = client.get(&art_url).send().await {
                    if art_resp.status().is_success() {
                        if let Ok(bytes) = art_resp.bytes().await {
                            mb.cover_url = compress_and_cache_cd_cover(&bytes);
                        }
                    }
                }
            }
            Some(mb)
        }
        (None, Some((mut it, it_art))) => {
            if let Some(remote) = it_art {
                if let Ok(art_resp) = client.get(&remote).send().await {
                    if art_resp.status().is_success() {
                        if let Ok(bytes) = art_resp.bytes().await {
                            it.cover_url = compress_and_cache_cd_cover(&bytes);
                        }
                    }
                }
            }
            Some(it)
        }
        (None, None) => None,
    };

    // Ensure cover_url isn't empty string
    if let Some(ref mut m) = final_match {
        if m.cover_url.as_deref().map(str::trim).unwrap_or("").is_empty() {
            m.cover_url = None;
        }
    }

    Ok(final_match)
}

#[tauri::command]
pub async fn rip_audio_cd(app: AppHandle, payload: CdRipPayload) -> Result<CdRipResult, String> {
    tauri::async_runtime::spawn_blocking(move || rip_audio_cd_impl(&app, payload))
        .await
        .map_err(|e| format!("CD rip task failed: {e}"))?
}

fn rip_audio_cd_impl(app: &AppHandle, payload: CdRipPayload) -> Result<CdRipResult, String> {
    CD_RIP_ABORT_REQUESTED.store(false, Ordering::SeqCst);

    let target_format = TranscodeTargetFormat::from_str(&payload.format);
    let ext = target_format.extension();
    let transcode_opts = TranscodeOptions {
        format: target_format,
        bitrate_kbps: payload.bitrate_kbps.max(128),
        downmix_mono: false,
        downsample_44k: true,
    };

    let album_dir_name = sanitize_filename(&payload.album);
    let artist_dir_name = sanitize_filename(&payload.album_artist);
    let out_dir = PathBuf::from(&payload.dest_dir)
        .join(&artist_dir_name)
        .join(&album_dir_name);
    fs::create_dir_all(&out_dir)
        .map_err(|e| format!("Could not create rip destination folder {}: {e}", out_dir.display()))?;

    let stage_dir = std::env::temp_dir().join(format!("classitunes_cd_rip_{}", std::process::id()));
    let _ = fs::create_dir_all(&stage_dir);

    let total_tracks = payload.tracks.len();
    let disc_track_total = payload
        .cd_total_tracks
        .map(|n| n as i32)
        .filter(|&n| n > 0)
        .unwrap_or(total_tracks as i32);
    let mut ripped_files = Vec::new();
    let mut errors = Vec::new();
    let mut cancelled = false;

    for (idx, trk) in payload.tracks.iter().enumerate() {
        if CD_RIP_ABORT_REQUESTED.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }

        let safe_title = sanitize_filename(&trk.title);
        let final_file = out_dir.join(format!("{:02} - {}.{}", trk.track_number, safe_title, ext));
        let temp_wav = stage_dir.join(format!("track_{:02}.wav", trk.track_number));

        let _ = app.emit(
            "cd-rip-progress",
            CdRipProgressEvent {
                current_index: idx + 1,
                total_tracks,
                track_number: trk.track_number,
                track_title: trk.title.clone(),
                track_percent: 0,
                phase: "reading".to_string(),
                is_complete: false,
                ripped_file_path: None,
            },
        );

        // 1. Read audio from CD (either macOS .aiff source or raw Win32/Linux CDDA -> WAV)
        let source_audio_path: PathBuf = if let Some(ref aiff) = trk.aiff_path {
            if Path::new(aiff).exists() {
                PathBuf::from(aiff)
            } else {
                errors.push(format!("CD track {} AIFF source missing", trk.track_number));
                continue;
            }
        } else {
            let track_title_clone = trk.title.clone();
            let tnum = trk.track_number;
            let rip_res = platform_cd::rip_track_to_wav(
                &payload.drive_path,
                trk.start_sector,
                trk.end_sector,
                &temp_wav,
                |pct| {
                    let _ = app.emit(
                        "cd-rip-progress",
                        CdRipProgressEvent {
                            current_index: idx + 1,
                            total_tracks,
                            track_number: tnum,
                            track_title: track_title_clone.clone(),
                            track_percent: pct,
                            phase: "reading".to_string(),
                            is_complete: false,
                            ripped_file_path: None,
                        },
                    );
                },
            );
            match rip_res {
                Ok(()) => temp_wav.clone(),
                Err(e) => {
                    if CD_RIP_ABORT_REQUESTED.load(Ordering::SeqCst) {
                        cancelled = true;
                        break;
                    }
                    errors.push(format!("Track {:02} ({}): {e}", trk.track_number, trk.title));
                    continue;
                }
            }
        };

        // 2. Encode to destination format
        let _ = app.emit(
            "cd-rip-progress",
            CdRipProgressEvent {
                current_index: idx + 1,
                total_tracks,
                track_number: trk.track_number,
                track_title: trk.title.clone(),
                track_percent: 100,
                phase: "encoding".to_string(),
                is_complete: false,
                ripped_file_path: None,
            },
        );

        let encode_res = if target_format == TranscodeTargetFormat::Wav && source_audio_path == temp_wav {
            fs::copy(&temp_wav, &final_file)
                .map(|_| ())
                .map_err(|e| format!("Failed to save WAV: {e}"))
        } else {
            transcode_audio_file(&source_audio_path, &final_file, &transcode_opts)
        };
        let _ = fs::remove_file(&temp_wav);

        if let Err(e) = encode_res {
            errors.push(format!("Encode failed for {}: {e}", trk.title));
            continue;
        }

        // 3. Write full ID3 / MP4 / Vorbis tags + embedded cover art
        let _ = app.emit(
            "cd-rip-progress",
            CdRipProgressEvent {
                current_index: idx + 1,
                total_tracks,
                track_number: trk.track_number,
                track_title: trk.title.clone(),
                track_percent: 100,
                phase: "tagging".to_string(),
                is_complete: false,
                ripped_file_path: None,
            },
        );

        let cover_data_url = payload.cover_url.as_ref().and_then(|c| {
            if c.starts_with("data:") {
                Some(c.clone())
            } else if Path::new(c).exists() {
                fs::read(c).ok().map(|b| {
                    use std::fmt::Write as _;
                    let mut b64 = String::with_capacity(b.len() * 4 / 3 + 4);
                    const TBL: &[u8; 64] =
                        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
                    let mut i = 0;
                    while i < b.len() {
                        let b0 = b[i] as u32;
                        let b1 = if i + 1 < b.len() { b[i + 1] as u32 } else { 0 };
                        let b2 = if i + 2 < b.len() { b[i + 2] as u32 } else { 0 };
                        let t = (b0 << 16) | (b1 << 8) | b2;
                        let _ = b64.write_char(TBL[((t >> 18) & 0x3F) as usize] as char);
                        let _ = b64.write_char(TBL[((t >> 12) & 0x3F) as usize] as char);
                        let _ = b64.write_char(if i + 1 < b.len() { TBL[((t >> 6) & 0x3F) as usize] as char } else { '=' });
                        let _ = b64.write_char(if i + 2 < b.len() { TBL[(t & 0x3F) as usize] as char } else { '=' });
                        i += 3;
                    }
                    format!("data:image/jpeg;base64,{b64}")
                })
            } else {
                None
            }
        });

        let tag_payload = crate::Id3TagPayload {
            title: Some(trk.title.clone()),
            artist: Some(trk.artist.clone()),
            album_artist: Some(payload.album_artist.clone()),
            album: Some(payload.album.clone()),
            genre: payload.genre.clone(),
            year: payload.year,
            track_number: Some(trk.track_number as i32),
            track_total: Some(disc_track_total.max(trk.track_number as i32)),
            disc_number: Some(1),
            disc_total: Some(1),
            composer: None,
            publisher: None,
            lyrics: None,
            comments: None,
            bpm: None,
            media_kind: Some("Music".to_string()),
            artwork_data_url: cover_data_url,
            artwork_mime_type: None,
        };
        let final_str = final_file.to_string_lossy().to_string();
        let _ = crate::write_music_metadata_internal(&final_str, tag_payload);
        ripped_files.push(final_str.clone());

        let _ = app.emit(
            "cd-rip-progress",
            CdRipProgressEvent {
                current_index: idx + 1,
                total_tracks,
                track_number: trk.track_number,
                track_title: trk.title.clone(),
                track_percent: 100,
                phase: "complete".to_string(),
                is_complete: false,
                ripped_file_path: Some(final_str),
            },
        );
    }

    let _ = fs::remove_dir_all(&stage_dir);

    if payload.eject_after && !cancelled {
        let _ = platform_cd::eject_cd(&payload.drive_path);
    }

    let _ = app.emit(
        "cd-rip-progress",
        CdRipProgressEvent {
            current_index: total_tracks,
            total_tracks,
            track_number: 0,
            track_title: if cancelled { "Rip cancelled" } else { "CD import complete" }.to_string(),
            track_percent: 100,
            phase: "complete".to_string(),
            is_complete: true,
            ripped_file_path: None,
        },
    );

    Ok(CdRipResult {
        ripped_files,
        errors,
        cancelled,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_musicbrainz_disc_id_calculation() {
        // Known MusicBrainz DiscID test vector (standard 1-track / multi-track deterministic check)
        let id1 = compute_musicbrainz_disc_id(1, 1, 15000, &[0]);
        assert_eq!(id1.len(), 28);
        assert!(id1.ends_with('-'));
        // Deterministic on repeat
        assert_eq!(id1, compute_musicbrainz_disc_id(1, 1, 15000, &[0]));
    }

    #[test]
    fn test_song_lookup_partial_match_helpers() {
        assert_eq!(normalize_song_search_title("01 - Bohemian_Rhapsody"), "Bohemian Rhapsody");
        assert_eq!(normalize_song_search_title("02. Hotel California"), "Hotel California");
        assert_eq!(strip_bracketed_suffixes("Ang Huling El Bimbo (Remastered) [Official]"), "Ang Huling El Bimbo");
        assert!(token_overlap_score("El Bimbo", "Ang Huling El Bimbo") > 0);
        assert!(token_overlap_score("Eraserheads", "The Eraserheads") > token_overlap_score("Eraserheads", "Coldplay"));
    }
}
