// Pure-Rust iOS Device Integration via `idevice` (usbmuxd + lockdownd + HouseArrest + AFC)
// Supports syncing music directly to File-Sharing-enabled iOS music players
// (VLC for Mobile, foobar2000 mobile, Flacbox, Evermusic, Doppler, Documents)
// across Windows, macOS, and Linux.

use crate::mp3_device::{
    DeviceCategory, DeviceSyncPayload, DeviceSyncResult, DeviceTrackItem, Mp3Device,
    SyncProgressEvent, SYNC_ABORT_REQUESTED,
};
use idevice::{
    afc::{opcode::AfcFopenMode, AfcClient},
    house_arrest::HouseArrestClient,
    installation_proxy::InstallationProxyClient,
    lockdown::LockdownClient,
    provider::{IdeviceProvider, UsbmuxdProvider},
    usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection},
    IdeviceService,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

static USBMUXD_NEGATIVE_CACHE: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

fn usbmuxd_neg_cache() -> &'static Mutex<Option<Instant>> {
    USBMUXD_NEGATIVE_CACHE.get_or_init(|| Mutex::new(None))
}

fn is_usbmuxd_negatively_cached() -> bool {
    if let Ok(guard) = usbmuxd_neg_cache().lock() {
        if let Some(ts) = *guard {
            if ts.elapsed() < Duration::from_secs(60) {
                return true;
            }
        }
    }
    false
}

fn set_usbmuxd_negative_cache(missing: bool) {
    if let Ok(mut guard) = usbmuxd_neg_cache().lock() {
        *guard = if missing { Some(Instant::now()) } else { None };
    }
}

const KNOWN_IOS_MUSIC_APPS: &[(&str, &str)] = &[
    ("org.videolan.vlc-ios", "VLC for Mobile"),
    ("com.foobar2000.mobile", "foobar2000 mobile"),
    ("com.everappz.flacbox", "Flacbox"),
    ("com.everappz.evermusic", "Evermusic"),
    ("co.brushedtype.doppler-ios", "Doppler"),
    ("com.readdle.ReaddleDocsIPad", "Documents by Readdle"),
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IosUsbmuxdStatus {
    pub available: bool,
    pub platform: String,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IosMusicAppInfo {
    pub bundle_id: String,
    pub name: String,
}

pub fn is_ios_mount(mount_point: &str) -> bool {
    mount_point.trim().to_ascii_uppercase().starts_with("IOS://")
}

pub fn parse_ios_udid(mount_point: &str) -> Option<String> {
    let trimmed = mount_point.trim();
    let stripped = trimmed
        .strip_prefix("IOS://")
        .or_else(|| trimmed.strip_prefix("ios://"))?;
    let udid = stripped.split('/').next()?.trim();
    if udid.is_empty() {
        None
    } else {
        Some(udid.to_string())
    }
}

/// Checks whether the OS `usbmuxd` daemon (Apple Mobile Device Support on Windows,
/// built-in `usbmuxd` on macOS, `usbmuxd` service on Linux) is reachable.
#[tauri::command]
pub async fn check_ios_usbmuxd_status() -> IosUsbmuxdStatus {
    // Explicit user/UI status check always clears negative cache and probes with a tight timeout
    set_usbmuxd_negative_cache(false);
    let platform = std::env::consts::OS.to_string();
    let probe = tokio::time::timeout(Duration::from_millis(600), UsbmuxdConnection::default()).await;
    match probe {
        Ok(Ok(_)) => IosUsbmuxdStatus {
            available: true,
            platform,
            warning: None,
        },
        _ => {
            set_usbmuxd_negative_cache(true);
            let warning = match std::env::consts::OS {
                "windows" => Some(
                    "Apple Mobile Device Support (usbmuxd) is not running on Windows. Install Apple's free 'Apple Devices' app from the Microsoft Store (or iTunes) so ClassiTunes can connect to your iPhone/iPad over USB.".to_string()
                ),
                "linux" => Some(
                    "The usbmuxd daemon is not running. Install and start usbmuxd (e.g. 'sudo apt install usbmuxd' or 'sudo dnf install usbmuxd') to connect to iPhone/iPad over USB.".to_string()
                ),
                _ => Some(
                    "Unable to connect to usbmuxd. Unlock your iPhone/iPad, reconnect USB, and tap 'Trust This Computer'.".to_string()
                ),
            };
            IosUsbmuxdStatus {
                available: false,
                platform,
                warning,
            }
        }
    }
}

async fn find_usb_provider(udid_opt: Option<&str>) -> Result<(String, UsbmuxdProvider), String> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| {
            if cfg!(target_os = "windows") {
                "Apple Mobile Device Support (usbmuxd) is not running. Install the free 'Apple Devices' app from the Microsoft Store (or iTunes).".to_string()
            } else {
                "usbmuxd is not running or inaccessible.".to_string()
            }
        })?;

    let devs = mux
        .get_devices()
        .await
        .map_err(|e| format!("Failed to query usbmuxd devices: {e}"))?;

    let target = if let Some(udid) = udid_opt {
        devs.into_iter()
            .find(|d| d.connection_type == Connection::Usb && d.udid.eq_ignore_ascii_case(udid))
    } else {
        devs.into_iter().find(|d| d.connection_type == Connection::Usb)
    }
    .ok_or_else(|| "iOS device not found over USB. Unlock your device and tap 'Trust This Computer'.".to_string())?;

    let udid = target.udid.clone();
    let provider = target.to_provider(UsbmuxdAddr::default(), "ClassiTunes");
    Ok((udid, provider))
}

/// Enumerates USB-connected iPhones/iPads via `usbmuxd` + `lockdownd` + `afc`.
/// Bounded with strict timeouts and a 60s negative cache when `usbmuxd` is absent so
/// background polling never stalls on Windows TCP loopback RST delays or locked iPhones.
pub async fn list_ios_devices_idevice() -> Vec<Mp3Device> {
    if is_usbmuxd_negatively_cached() {
        return Vec::new();
    }

    let Ok(Ok(mut mux)) =
        tokio::time::timeout(Duration::from_millis(400), UsbmuxdConnection::default()).await
    else {
        set_usbmuxd_negative_cache(true);
        return Vec::new();
    };
    set_usbmuxd_negative_cache(false);

    let Ok(Ok(devs)) = tokio::time::timeout(Duration::from_millis(1200), mux.get_devices()).await
    else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for dev in devs {
        if dev.connection_type != Connection::Usb {
            continue;
        }
        let provider = dev.to_provider(UsbmuxdAddr::default(), "ClassiTunes");
        let mut device_name = "iPhone / iPad".to_string();
        let mut ios_version: Option<String> = None;
        let mut total_bytes: u64 = 0;
        let mut available_bytes: u64 = 0;

        let _ = tokio::time::timeout(Duration::from_millis(2500), async {
            if let Ok(mut lockdown) = LockdownClient::connect(&provider).await {
                if let Ok(pairing) = provider.get_pairing_file().await {
                    let _ = lockdown.start_session(&pairing).await;
                }
                if let Ok(val) = lockdown.get_value(Some("DeviceName"), None).await {
                    if let Some(s) = val.as_string() {
                        if !s.trim().is_empty() {
                            device_name = s.trim().to_string();
                        }
                    }
                }
                if let Ok(val) = lockdown.get_value(Some("ProductVersion"), None).await {
                    if let Some(s) = val.as_string() {
                        if !s.trim().is_empty() {
                            ios_version = Some(s.trim().to_string());
                        }
                    }
                }
            }

            if let Ok(mut afc) = AfcClient::connect(&provider).await {
                if let Ok(info) = afc.get_device_info().await {
                    total_bytes = info.total_bytes as u64;
                    available_bytes = info.free_bytes as u64;
                }
            }
        })
        .await;

        let mount_point = format!("IOS://{}", dev.udid);
        let model_desc = match ios_version {
            Some(v) => format!("Apple iOS {v} (idevice App File Sharing)"),
            None => "Apple iOS Device (idevice App File Sharing)".to_string(),
        };

        out.push(Mp3Device {
            id: format!("ios_{}", dev.udid),
            name: device_name,
            mount_point,
            total_bytes,
            available_bytes,
            used_bytes: total_bytes.saturating_sub(available_bytes),
            filesystem: "iOS (AFC / HouseArrest)".to_string(),
            is_audio_player: true,
            category: DeviceCategory::Iphone,
            model_description: Some(model_desc),
            is_ipod: false,
        });
    }

    out
}

/// Lists installed File-Sharing-capable iOS music player apps on the connected iOS device.
#[tauri::command]
pub async fn list_ios_music_apps(mount_point: String) -> Result<Vec<IosMusicAppInfo>, String> {
    let udid_opt = parse_ios_udid(&mount_point);
    let (_udid, provider) = find_usb_provider(udid_opt.as_deref()).await?;

    let bundle_ids: Vec<String> = KNOWN_IOS_MUSIC_APPS
        .iter()
        .map(|(id, _)| (*id).to_string())
        .collect();

    let mut proxy = InstallationProxyClient::connect(&provider)
        .await
        .map_err(|e| format!("Could not query installed iOS apps (ensure device is unlocked and trusted): {e}"))?;

    let installed = proxy
        .get_apps(Some("User"), Some(bundle_ids))
        .await
        .map_err(|e| format!("Failed to list installed iOS apps: {e}"))?;

    let mut found = Vec::new();
    for (bundle_id, friendly_name) in KNOWN_IOS_MUSIC_APPS {
        if installed.contains_key(*bundle_id) {
            found.push(IosMusicAppInfo {
                bundle_id: (*bundle_id).to_string(),
                name: (*friendly_name).to_string(),
            });
        }
    }
    Ok(found)
}

fn is_audio_ext(name: &str) -> bool {
    let ext = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "mp3" | "m4a" | "aac" | "flac" | "wav" | "ogg" | "alac" | "aiff" | "aif" | "opus"
    )
}

async fn collect_afc_audio_files(
    afc: &mut AfcClient,
    udid: &str,
    bundle_id: &str,
    base_dir: &str,
    out: &mut Vec<DeviceTrackItem>,
) {
    let mut stack = vec![base_dir.to_string()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = afc.list_dir(&dir).await else {
            continue;
        };
        for entry in entries {
            if entry == "." || entry == ".." || entry.starts_with('.') {
                continue;
            }
            let full_remote = if dir.ends_with('/') {
                format!("{dir}{entry}")
            } else {
                format!("{dir}/{entry}")
            };
            let Ok(info) = afc.get_file_info(&full_remote).await else {
                continue;
            };
            if info.st_ifmt == "S_IFDIR" {
                stack.push(full_remote);
            } else if info.st_ifmt == "S_IFREG" && is_audio_ext(&entry) {
                let rel = full_remote
                    .strip_prefix("/Documents/")
                    .unwrap_or(&full_remote)
                    .to_string();
                let ext = Path::new(&entry)
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("MP3")
                    .to_ascii_uppercase();
                let stem = Path::new(&entry)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&entry)
                    .to_string();
                out.push(DeviceTrackItem {
                    file_name: entry,
                    relative_path: rel,
                    full_path: format!("IOS://{udid}/{bundle_id}{full_remote}"),
                    size_bytes: info.size as u64,
                    format: ext,
                    title: Some(stem),
                    artist: None,
                    album: None,
                    genre: None,
                    year: None,
                    track_number: None,
                    duration_secs: None,
                    cover_url: None,
                    bitrate: None,
                    sample_rate: None,
                });
            }
        }
    }
}

#[tauri::command]
pub async fn list_ios_app_contents(
    mount_point: String,
    bundle_id: String,
) -> Result<Vec<DeviceTrackItem>, String> {
    let udid_opt = parse_ios_udid(&mount_point);
    let (udid, provider) = find_usb_provider(udid_opt.as_deref()).await?;

    let ha = HouseArrestClient::connect(&provider)
        .await
        .map_err(|e| format!("Failed to connect HouseArrest: {e}"))?;
    let mut afc = ha
        .vend_documents(&bundle_id)
        .await
        .map_err(|e| format!("Failed to open app Documents for {bundle_id}: {e}"))?;

    let mut items = Vec::new();
    collect_afc_audio_files(&mut afc, &udid, &bundle_id, "/Documents", &mut items).await;
    Ok(items)
}

#[tauri::command]
pub async fn delete_ios_app_file(full_path: String) -> Result<bool, String> {
    let stripped = full_path
        .trim()
        .strip_prefix("IOS://")
        .or_else(|| full_path.trim().strip_prefix("ios://"))
        .ok_or_else(|| "Invalid iOS file path".to_string())?;
    let mut parts = stripped.splitn(3, '/');
    let udid = parts.next().ok_or_else(|| "Missing UDID".to_string())?;
    let bundle_id = parts.next().ok_or_else(|| "Missing bundle ID".to_string())?;
    let rel_doc_path = parts.next().ok_or_else(|| "Missing remote path".to_string())?;
    let remote_path = format!("/{rel_doc_path}");

    let (_u, provider) = find_usb_provider(Some(udid)).await?;
    let ha = HouseArrestClient::connect(&provider)
        .await
        .map_err(|e| format!("Failed to connect HouseArrest: {e}"))?;
    let mut afc = ha
        .vend_documents(bundle_id)
        .await
        .map_err(|e| format!("Failed to open app Documents for {bundle_id}: {e}"))?;

    afc.remove(&remote_path)
        .await
        .map_err(|e| format!("Failed to delete {remote_path}: {e}"))?;
    Ok(true)
}

async fn ensure_afc_dir(afc: &mut AfcClient, dir_path: &str) {
    let mut current = String::new();
    for seg in dir_path.split('/').filter(|s| !s.is_empty()) {
        current.push('/');
        current.push_str(seg);
        let _ = afc.mk_dir(&current).await;
    }
}

async fn upload_local_file_to_afc(
    afc: &mut AfcClient,
    local_path: &Path,
    remote_path: &str,
) -> Result<u64, String> {
    if let Some(parent) = Path::new(remote_path).parent() {
        let parent_str = parent.to_string_lossy().replace('\\', "/");
        if !parent_str.is_empty() && parent_str != "/" {
            ensure_afc_dir(afc, &parent_str).await;
        }
    }
    let mut reader = File::open(local_path).map_err(|e| format!("Failed to open local file: {e}"))?;
    let mut fd = afc
        .open(remote_path, AfcFopenMode::WrOnly)
        .await
        .map_err(|e| format!("Failed to open remote AFC file {remote_path}: {e}"))?;

    // Stream directly from disk in a constant 256 KB buffer so large FLAC/WAV/audiobook
    // files never spike RAM on low-memory systems.
    const CHUNK_SIZE: usize = 256 * 1024;
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut total_written: u64 = 0;
    loop {
        if SYNC_ABORT_REQUESTED.load(Ordering::SeqCst) {
            let _ = fd.close().await;
            return Err("Sync stopped by user".to_string());
        }
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("Failed to read local file: {e}"))?;
        if n == 0 {
            break;
        }
        fd.write_all(&buf[..n])
            .await
            .map_err(|e| format!("AFC write failed for {remote_path}: {e}"))?;
        total_written += n as u64;
    }
    fd.close()
        .await
        .map_err(|e| format!("AFC close failed for {remote_path}: {e}"))?;
    Ok(total_written)
}

/// Syncs tracks into a File-Sharing-enabled iOS music app's `/Documents/Music` folder via `idevice`.
pub async fn sync_tracks_to_ios_app(
    app: AppHandle,
    payload: DeviceSyncPayload,
    bundle_id: String,
) -> Result<DeviceSyncResult, String> {
    let udid_opt = parse_ios_udid(&payload.mount_point);
    let (udid, provider) = find_usb_provider(udid_opt.as_deref()).await?;

    let ha = HouseArrestClient::connect(&provider)
        .await
        .map_err(|e| format!("Failed to connect HouseArrest (is device unlocked and trusted?): {e}"))?;
    let mut afc = ha
        .vend_documents(&bundle_id)
        .await
        .map_err(|e| format!("Failed to open Documents for {bundle_id}: {e}"))?;

    ensure_afc_dir(&mut afc, "/Documents/Music").await;

    let stage_dir = std::env::temp_dir().join(format!("classitunes_ios_stage_{}", std::process::id()));
    let _ = fs::create_dir_all(&stage_dir);

    let naming_tmpl = payload
        .naming_template
        .as_deref()
        .unwrap_or("{Artist}/{Album}/{TrackNumber} - {Title}.{ext}");
    let should_transcode = payload.transcode_enabled.unwrap_or(false);
    let mirror_sync = payload.mirror_sync.unwrap_or(false);
    let transcode_target_format = crate::transcoder::TranscodeTargetFormat::from_str(
        payload.transcode_format.as_deref().unwrap_or("MP3"),
    );
    let transcode_opts = crate::transcoder::TranscodeOptions {
        format: transcode_target_format,
        bitrate_kbps: payload.transcode_bitrate.unwrap_or(256),
        downmix_mono: payload.transcode_downmix_mono.unwrap_or(false),
        downsample_44k: payload.transcode_downsample_44k.unwrap_or(true),
    };

    // 1. Inspect existing audio files in /Documents/Music
    let mut existing_items = Vec::new();
    collect_afc_audio_files(&mut afc, &udid, &bundle_id, "/Documents/Music", &mut existing_items).await;
    let mut existing_by_rel: HashMap<String, DeviceTrackItem> = HashMap::new();
    for it in existing_items {
        let key = it.relative_path.replace('\\', "/").to_lowercase();
        existing_by_rel.insert(key, it);
    }

    let mut tracks_synced = 0usize;
    let mut tracks_skipped = 0usize;
    let mut tracks_updated = 0usize;
    let mut tracks_deleted = 0usize;
    let mut total_bytes_transferred = 0u64;
    let mut errors = Vec::new();
    let mut expected_rel_keys: HashSet<String> = HashSet::new();
    let mut synced_rel_paths: Vec<String> = Vec::new();

    let total_tracks = payload.tracks.len();

    for (idx, track) in payload.tracks.iter().enumerate() {
        if SYNC_ABORT_REQUESTED.load(Ordering::SeqCst) {
            errors.push("Sync stopped by user".to_string());
            break;
        }
        let src_path = Path::new(&track.file_path);
        if !src_path.exists() {
            errors.push(format!("Source file not found: {}", track.file_path));
            continue;
        }

        let src_ext = src_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("mp3")
            .to_lowercase();
        let ext = if should_transcode {
            transcode_target_format.extension().to_string()
        } else {
            src_ext.clone()
        };

        let rel = crate::mp3_device::render_naming_template(naming_tmpl, track, &ext);
        let rel_music = format!("Music/{}", rel.to_string_lossy().replace('\\', "/"));
        let rel_key = rel_music.to_lowercase();
        expected_rel_keys.insert(rel_key.clone());

        let remote_path = format!("/Documents/{rel_music}");
        let src_size = fs::metadata(src_path).map(|m| m.len()).unwrap_or(0);
        let track_title = track
            .title
            .clone()
            .unwrap_or_else(|| src_path.file_name().unwrap_or_default().to_string_lossy().to_string());

        let mut is_update = false;
        if let Some(existing) = existing_by_rel.get(&rel_key) {
            if !should_transcode && existing.size_bytes == src_size && src_size > 1024 {
                tracks_skipped += 1;
                synced_rel_paths.push(rel_music.clone());
                let _ = app.emit(
                    "device-sync-progress",
                    SyncProgressEvent {
                        current_index: idx + 1,
                        total_tracks,
                        current_title: track_title,
                        bytes_copied: total_bytes_transferred,
                        total_bytes: total_bytes_transferred,
                        is_complete: false,
                        synced_track: None,
                    },
                );
                continue;
            } else if existing.size_bytes > 1024 && should_transcode {
                tracks_skipped += 1;
                synced_rel_paths.push(rel_music.clone());
                continue;
            } else {
                is_update = true;
            }
        }

        let upload_path: PathBuf = if should_transcode {
            let temp_file = stage_dir.join(format!("ios_{idx}.{ext}"));
            match crate::transcoder::transcode_audio_file(src_path, &temp_file, &transcode_opts) {
                Ok(()) => temp_file,
                Err(_) => src_path.to_path_buf(),
            }
        } else {
            src_path.to_path_buf()
        };

        let is_temp = upload_path.starts_with(&stage_dir);
        match upload_local_file_to_afc(&mut afc, &upload_path, &remote_path).await {
            Ok(bytes_written) => {
                if is_update {
                    tracks_updated += 1;
                } else {
                    tracks_synced += 1;
                }
                total_bytes_transferred += bytes_written;
                synced_rel_paths.push(rel_music.clone());
            }
            Err(e) => {
                errors.push(format!("Failed to upload {track_title}: {e}"));
            }
        }
        if is_temp {
            let _ = fs::remove_file(&upload_path);
        }

        let _ = app.emit(
            "device-sync-progress",
            SyncProgressEvent {
                current_index: idx + 1,
                total_tracks,
                current_title: track_title,
                bytes_copied: total_bytes_transferred,
                total_bytes: total_bytes_transferred,
                is_complete: false,
                synced_track: None,
            },
        );
    }

    // Mirror sync: remove tracks no longer in selection
    if mirror_sync && !SYNC_ABORT_REQUESTED.load(Ordering::SeqCst) {
        for (rel_key, existing_item) in &existing_by_rel {
            if !expected_rel_keys.contains(rel_key) {
                let remote = format!("/Documents/{}", existing_item.relative_path.replace('\\', "/"));
                if afc.remove(&remote).await.is_ok() {
                    tracks_deleted += 1;
                }
            }
        }
    }

    // Export .m3u8 playlist into /Documents/Music if requested
    if payload.sync_playlists && !synced_rel_paths.is_empty() && !SYNC_ABORT_REQUESTED.load(Ordering::SeqCst) {
        let pl_name = payload
            .playlist_name
            .as_deref()
            .unwrap_or("ClassiTunes Playlist");
        let safe_name: String = pl_name
            .chars()
            .map(|c| if c.is_alphanumeric() || c == ' ' || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let temp_pl = stage_dir.join(format!("{safe_name}.m3u8"));
        let mut content = String::from("#EXTM3U\n");
        for rel in &synced_rel_paths {
            content.push_str(rel.strip_prefix("Music/").unwrap_or(rel));
            content.push('\n');
        }
        if fs::write(&temp_pl, content).is_ok() {
            let remote_pl = format!("/Documents/Music/{safe_name}.m3u8");
            let _ = upload_local_file_to_afc(&mut afc, &temp_pl, &remote_pl).await;
            let _ = fs::remove_file(&temp_pl);
        }
    }

    let _ = fs::remove_dir_all(&stage_dir);

    let _ = app.emit(
        "device-sync-progress",
        SyncProgressEvent {
            current_index: total_tracks,
            total_tracks,
            current_title: "Sync completed".to_string(),
            bytes_copied: total_bytes_transferred,
            total_bytes: total_bytes_transferred,
            is_complete: true,
            synced_track: None,
        },
    );

    Ok(DeviceSyncResult {
        tracks_synced,
        tracks_skipped,
        tracks_updated,
        tracks_deleted,
        total_bytes_transferred,
        errors,
    })
}
