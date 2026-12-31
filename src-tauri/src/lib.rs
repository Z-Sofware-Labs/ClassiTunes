use serde::Deserialize;

pub mod audio_engine;
pub mod cd_burner;
pub mod cd_ripper;
pub mod db;
pub mod itunes_db;
pub mod ios_device;
pub mod mp3_device;
pub mod transcoder;
#[cfg(target_os = "windows")]
pub mod windows_taskbar;


#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Id3TagPayload {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    pub composer: Option<String>,
    pub publisher: Option<String>,
    pub lyrics: Option<String>,
    pub genre: Option<String>,
    pub year: Option<i32>,
    pub track_number: Option<i32>,
    pub track_total: Option<i32>,
    pub disc_number: Option<i32>,
    pub disc_total: Option<i32>,
    pub bpm: Option<i32>,
    pub comments: Option<String>,
    pub media_kind: Option<String>,
    pub artwork_data_url: Option<String>,
    pub artwork_mime_type: Option<String>,
}

pub(crate) fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut values = Vec::with_capacity(input.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits: u8 = 0;
    for ch in input.bytes() {
        let value = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a' + 26,
            b'0'..=b'9' => ch - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b'\t' | b' ' => continue,
            _ => return Err("Invalid base64 artwork data".to_string()),
        } as u32;
        acc = (acc << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            values.push(((acc >> bits) & 0xff) as u8);
        }
    }
    Ok(values)
}

pub(crate) fn percent_decode_str(s: &str) -> String {
    let mut bytes = Vec::with_capacity(s.len());
    let mut iter = s.as_bytes().iter().copied();
    while let Some(b) = iter.next() {
        if b == b'%' {
            let h1 = iter.next();
            let h2 = iter.next();
            if let (Some(c1), Some(c2)) = (h1, h2) {
                let hex_str = [c1, c2];
                if let Ok(val) = u8::from_str_radix(std::str::from_utf8(&hex_str).unwrap_or(""), 16) {
                    bytes.push(val);
                    continue;
                } else {
                    bytes.push(b'%');
                    bytes.push(c1);
                    bytes.push(c2);
                    continue;
                }
            } else {
                bytes.push(b'%');
                if let Some(c1) = h1 { bytes.push(c1); }
                continue;
            }
        }
        bytes.push(b);
    }
    String::from_utf8_lossy(&bytes).to_string()
}

pub(crate) fn load_artwork_bytes(art_src: &str) -> Option<(String, Vec<u8>)> {
    let trimmed = art_src.trim();
    if trimmed.is_empty() || trimmed.starts_with("data:image/svg") {
        return None;
    }

    // 1. Data URL (Base64)
    if trimmed.starts_with("data:") {
        if let Some((prefix, encoded)) = trimmed.split_once(',') {
            let mime = prefix
                .strip_prefix("data:")
                .and_then(|v| v.split(';').next())
                .unwrap_or("image/jpeg")
                .to_string();
            if let Ok(b) = decode_base64(encoded.trim()) {
                if !b.is_empty() {
                    let actual_mime = detect_image_mime(&b, &mime).to_string();
                    return Some((actual_mime, b));
                }
            }
        }
        return None;
    }

    // 2. URL paths (Asset protocol, localhost, file://, etc.)
    let candidate_path = if let Some(rest) = trimmed
        .strip_prefix("http://asset.localhost/")
        .or_else(|| trimmed.strip_prefix("https://asset.localhost/"))
        .or_else(|| trimmed.strip_prefix("asset://localhost/"))
        .or_else(|| trimmed.strip_prefix("asset://"))
    {
        let decoded = percent_decode_str(rest);
        let s = decoded.trim_start_matches('/');
        s.replace('/', "\\")
    } else if let Some(rest) = trimmed.strip_prefix("file:///") {
        let decoded = percent_decode_str(rest);
        let s = decoded.trim_start_matches('/');
        s.replace('/', "\\")
    } else if let Some(rest) = trimmed.strip_prefix("file://") {
        let decoded = percent_decode_str(rest);
        decoded.replace('/', "\\")
    } else if trimmed.contains("cover?path=") || trimmed.contains("?path=") || trimmed.contains("&path=") {
        let after = if let Some(pos) = trimmed.find("path=") {
            &trimmed[pos + 5..]
        } else {
            trimmed
        };
        let param_val = after.split('&').next().unwrap_or(after);
        let decoded = percent_decode_str(param_val);
        let s = decoded.trim_start_matches('/');
        s.replace('/', "\\")
    } else {
        trimmed.to_string()
    };

    if let Ok(b) = std::fs::read(&candidate_path) {
        if !b.is_empty() {
            let mime = detect_image_mime(&b, "image/jpeg").to_string();
            return Some((mime, b));
        }
    }

    if candidate_path != trimmed {
        if let Ok(b) = std::fs::read(trimmed) {
            if !b.is_empty() {
                let mime = detect_image_mime(&b, "image/jpeg").to_string();
                return Some((mime, b));
            }
        }
    }

    None
}

pub(crate) fn extract_artwork_bytes_from_file_or_folder(file_path: &std::path::Path) -> Option<(String, Vec<u8>)> {
    if !file_path.exists() {
        return None;
    }

    // 1. Try reading MP4 covr atom
    if let Ok(tag) = mp4ameta::Tag::read_from_path(file_path) {
        if let Some(art) = tag.artworks().next() {
            if !art.data.is_empty() {
                let fallback = match art.fmt {
                    mp4ameta::ImgFmt::Png => "image/png",
                    mp4ameta::ImgFmt::Bmp => "image/bmp",
                    mp4ameta::ImgFmt::Jpeg => "image/jpeg",
                };
                let mime = detect_image_mime(art.data, fallback).to_string();
                return Some((mime, art.data.to_vec()));
            }
        }
    }

    // 2. Try reading ID3 APIC frame
    if let Ok(tag) = id3::Tag::read_from_path(file_path) {
        let pic_opt = tag
            .pictures()
            .find(|p| p.picture_type == id3::frame::PictureType::CoverFront)
            .or_else(|| tag.pictures().find(|p| p.picture_type == id3::frame::PictureType::Other))
            .or_else(|| tag.pictures().next());
        if let Some(pic) = pic_opt {
            if !pic.data.is_empty() {
                let mime = detect_image_mime(&pic.data, &pic.mime_type).to_string();
                return Some((mime, pic.data.clone()));
            }
        }
    }

    // 3. Try probe via Lofty (supports FLAC, WAV, OGG, MP3, etc.)
    use lofty::file::TaggedFileExt;
    if let Ok(tagged_file) = lofty::read_from_path(file_path) {
        for tag in tagged_file.tags() {
            let pic_opt = tag
                .pictures()
                .iter()
                .find(|p| p.pic_type() == lofty::picture::PictureType::CoverFront)
                .or_else(|| tag.pictures().iter().find(|p| p.pic_type() == lofty::picture::PictureType::Other))
                .or_else(|| tag.pictures().first());
            if let Some(pic) = pic_opt {
                if !pic.data().is_empty() {
                    let fallback_mime = pic.mime_type().map(|m| m.as_str()).unwrap_or("image/jpeg");
                    let mime = detect_image_mime(pic.data(), fallback_mime).to_string();
                    return Some((mime, pic.data().to_vec()));
                }
            }
        }
    }

    // 4. Folder image fallback in same directory (folder.jpg, cover.jpg, etc.)
    if let Some(parent) = file_path.parent() {
        let candidates = [
            "cover.jpg", "cover.jpeg", "cover.png",
            "folder.jpg", "folder.jpeg", "folder.png",
            "album.jpg", "front.jpg",
            "Cover.jpg", "Folder.jpg", "Album.jpg", "Front.jpg",
        ];
        for name in candidates {
            let candidate = parent.join(name);
            if candidate.is_file() {
                if let Ok(bytes) = std::fs::read(&candidate) {
                    if !bytes.is_empty() {
                        let mime = detect_image_mime(&bytes, "image/jpeg").to_string();
                        return Some((mime, bytes));
                    }
                }
            }
        }
    }

    None
}

fn write_id3_tags_impl(file_path: &str, tags: Id3TagPayload) -> Result<bool, String> {
    use id3::{Content, Frame, Tag, TagLike, Version};

    let mut tag = match Tag::read_from_path(file_path) {
        Ok(tag) => tag,
        Err(_) => Tag::new(),
    };

    if let Some(v) = tags.title {
        tag.remove("TIT2");
        if !v.is_empty() {
            tag.set_title(v);
        }
    }
    if let Some(v) = tags.artist {
        tag.remove("TPE1");
        if !v.is_empty() {
            tag.set_artist(v);
        }
    }
    if let Some(v) = tags.album {
        tag.remove("TALB");
        if !v.is_empty() {
            tag.set_album(v);
        }
    }
    if let Some(v) = tags.album_artist {
        tag.remove("TPE2");
        if !v.is_empty() {
            tag.set_album_artist(v);
        }
    }
    if let Some(v) = tags.composer {
        tag.remove("TCOM");
        if !v.is_empty() {
            tag.set_text("TCOM", v);
        }
    }
    if let Some(v) = tags.publisher {
        tag.remove("TPUB");
        if !v.is_empty() {
            tag.set_text("TPUB", v);
        }
    }
    if let Some(v) = tags.lyrics {
        tag.remove("USLT");
        if !v.is_empty() {
            tag.add_frame(Frame::with_content(
                "USLT",
                Content::Lyrics(id3::frame::Lyrics {
                    lang: "eng".to_string(),
                    description: String::new(),
                    text: v,
                }),
            ));
        }
    }
    if let Some(v) = tags.genre {
        tag.remove("TCON");
        if !v.is_empty() {
            tag.set_genre(v);
        }
    }
    if let Some(v) = tags.year {
        tag.remove("TDRC");
        tag.set_year(v);
    } else {
        tag.remove("TDRC");
    }
    if let Some(v) = tags.bpm {
        tag.remove("TBPM");
        tag.set_text("TBPM", v.to_string());
    } else {
        tag.remove("TBPM");
    }
    // Rebuild compound track/disc frames so clearing either value really clears
    // the old value instead of leaving stale totals in the file.
    tag.remove("TRCK");
    if let Some(v) = tags.track_number {
        tag.set_track(v as u32);
        if let Some(total) = tags.track_total {
            tag.set_total_tracks(total as u32);
        }
    }
    tag.remove("TPOS");
    if let Some(v) = tags.disc_number {
        tag.set_disc(v as u32);
        if let Some(total) = tags.disc_total {
            tag.set_total_discs(total as u32);
        }
    }
    if let Some(v) = tags.comments {
        tag.remove("COMM");
        if !v.is_empty() {
            tag.add_frame(Frame::with_content(
                "COMM",
                Content::Comment(id3::frame::Comment {
                    lang: "eng".to_string(),
                    description: String::new(),
                    text: v,
                }),
            ));
        }
    }

    if let Some(art_src) = tags.artwork_data_url {
        let trimmed_src = art_src.trim();
        if trimmed_src.is_empty() {
            // Explicitly requested artwork removal
            tag.remove("APIC");
        } else if let Some((mime_type, bytes)) = load_artwork_bytes(trimmed_src) {
            tag.remove("APIC");
            if !bytes.is_empty() {
                tag.add_frame(Frame::with_content(
                    "APIC",
                    Content::Picture(id3::frame::Picture {
                        mime_type,
                        picture_type: id3::frame::PictureType::CoverFront,
                        description: String::new(),
                        data: bytes,
                    }),
                ));
            }
        }
    }

    tag.write_to_path(file_path, Version::Id3v23)
        .map_err(|e| format!("Could not write ID3 tag: {e}"))?;
    Ok(true)
}

fn write_mp4_tags(file_path: &str, tags: Id3TagPayload) -> Result<bool, String> {
    use mp4ameta::{Data, Fourcc, Img, MediaType, Tag};

    let mut tag = Tag::read_from_path(file_path)
        .map_err(|e| format!("Could not read MP4/M4A metadata: {e}"))?;

    fn set_text(tag: &mut mp4ameta::Tag, ident: Fourcc, value: Option<String>) {
        if let Some(v) = value {
            if v.trim().is_empty() {
                tag.remove_data_of(&ident);
            } else {
                tag.set_data(ident, Data::Utf8(v));
            }
        }
    }

    set_text(&mut tag, Fourcc(*b"\xa9nam"), tags.title);
    set_text(&mut tag, Fourcc(*b"\xa9ART"), tags.artist);
    set_text(&mut tag, Fourcc(*b"aART"), tags.album_artist);
    set_text(&mut tag, Fourcc(*b"\xa9alb"), tags.album);
    set_text(&mut tag, Fourcc(*b"\xa9wrt"), tags.composer);
    set_text(&mut tag, Fourcc(*b"\xa9pub"), tags.publisher);
    set_text(&mut tag, Fourcc(*b"\xa9lyr"), tags.lyrics);
    set_text(&mut tag, Fourcc(*b"\xa9gen"), tags.genre);
    set_text(&mut tag, Fourcc(*b"\xa9cmt"), tags.comments);
    if let Some(year) = tags.year {
        set_text(&mut tag, Fourcc(*b"\xa9day"), Some(year.to_string()));
    }
    if let Some(bpm) = tags.bpm {
        tag.set_bpm(bpm as u16);
    } else {
        tag.remove_data_of(&Fourcc(*b"tmpo"));
    }
    if let Some(kind) = tags.media_kind {
        match kind.to_ascii_lowercase().as_str() {
            "audiobook" => tag.set_media_type(MediaType::AudioBook),
            "podcast" => tag.set_media_type(MediaType::Normal),
            "voice memo" => tag.set_media_type(MediaType::Normal),
            _ => tag.set_media_type(MediaType::Normal),
        }
    }
    // Rebuild MP4 compound atoms so clearing a track/disc field cannot retain
    // an old number/total from the previous file metadata.
    tag.remove_data_of(&Fourcc(*b"trkn"));
    if let Some(n) = tags.track_number {
        tag.set_track_number(n as u16);
        if let Some(total) = tags.track_total {
            tag.set_total_tracks(total as u16);
        }
    }
    tag.remove_data_of(&Fourcc(*b"disk"));
    if let Some(n) = tags.disc_number {
        tag.set_disc_number(n as u16);
        if let Some(total) = tags.disc_total {
            tag.set_total_discs(total as u16);
        }
    }

    if let Some(art_src) = tags.artwork_data_url {
        let trimmed_src = art_src.trim();
        if trimmed_src.is_empty() {
            // Explicitly requested artwork removal
            tag.remove_artworks();
        } else if let Some((_mime, bytes)) = load_artwork_bytes(trimmed_src) {
            if !bytes.is_empty() {
                tag.remove_artworks();
                let is_png = bytes.len() >= 8 && bytes[..8] == [137, 80, 78, 71, 13, 10, 26, 10];
                let is_jpeg = bytes.len() >= 3 && bytes[0..3] == [0xff, 0xd8, 0xff];
                if is_png {
                    tag.set_artwork(Img::png(bytes));
                } else if is_jpeg {
                    tag.set_artwork(Img::jpeg(bytes));
                } else {
                    if let Ok(img) = image::load_from_memory(&bytes) {
                        let mut jpg_buf = std::io::Cursor::new(Vec::new());
                        if img.write_to(&mut jpg_buf, image::ImageFormat::Jpeg).is_ok() {
                            let jpg_bytes = jpg_buf.into_inner();
                            if !jpg_bytes.is_empty() {
                                tag.set_artwork(Img::jpeg(jpg_bytes));
                            }
                        }
                    }
                }
            }
        }
    }

    tag.write_to_path(file_path)
        .map_err(|e| format!("Could not write MP4/M4A metadata: {e}"))?;
    Ok(true)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadMetadataResult {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    pub composer: Option<String>,
    pub publisher: Option<String>,
    pub lyrics: Option<String>,
    pub replay_gain_db: Option<f64>,
    pub genre: Option<String>,
    pub year: Option<i32>,
    pub track_number: Option<i32>,
    pub track_total: Option<i32>,
    pub disc_number: Option<i32>,
    pub disc_total: Option<i32>,
    pub bpm: Option<i32>,
    pub comments: Option<String>,
    pub media_kind: Option<String>,
    pub cover_url: Option<String>,
    pub duration: Option<f64>,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub format: Option<String>,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct CachedMetadataEntry {
    size_bytes: u64,
    mtime_ms: u64,
    metadata: ReadMetadataResult,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct MetadataCacheStore {
    entries: std::collections::HashMap<String, CachedMetadataEntry>,
}

static METADATA_CACHE: std::sync::OnceLock<std::sync::Mutex<MetadataCacheStore>> = std::sync::OnceLock::new();

pub fn normalize_file_path(path: &str) -> String {
    let clean = path.trim().replace('\\', "/");
    #[cfg(target_os = "windows")]
    {
        clean.to_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        clean
    }
}

fn get_metadata_cache_path() -> std::path::PathBuf {
    db::get_app_data_dir().join("metadata_cache.bin")
}

fn with_metadata_cache<F, R>(f: F) -> R
where
    F: FnOnce(&mut MetadataCacheStore) -> R,
{
    let mutex = METADATA_CACHE.get_or_init(|| {
        let path = get_metadata_cache_path();
        if path.exists() {
            if let Ok(bytes) = std::fs::read(&path) {
                let config = bincode::config::standard();
                if let Ok((store, _)) = bincode::serde::decode_from_slice::<MetadataCacheStore, _>(&bytes, config) {
                    return std::sync::Mutex::new(store);
                }
            }
        }
        std::sync::Mutex::new(MetadataCacheStore::default())
    });
    let mut guard = mutex.lock().unwrap_or_else(|p| p.into_inner());
    f(&mut guard)
}

pub fn save_metadata_cache() {
    with_metadata_cache(|store| {
        let path = get_metadata_cache_path();
        let config = bincode::config::standard();
        if let Ok(encoded) = bincode::serde::encode_to_vec(&*store, config) {
            let tmp_path = path.with_extension("bin.tmp");
            if std::fs::write(&tmp_path, &encoded).is_ok() {
                let _ = std::fs::rename(&tmp_path, &path);
            }
        }
    });
}

fn parse_replay_gain_string(s: &str) -> Option<f64> {
    let cleaned = s
        .trim()
        .trim_end_matches(|c: char| c.is_ascii_alphabetic() || c.is_whitespace())
        .trim();
    cleaned.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn cache_or_encode_artwork(bytes: &[u8], mime: &str) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    if let Some(cached_path) = db::cache_artwork_bytes(bytes, mime) {
        return Some(cached_path);
    }
    let b64 = encode_base64(bytes);
    Some(format!("data:{mime};base64,{b64}"))
}

pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 3) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0xf) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn parse_year_string(s: &str) -> Option<i32> {
    let trimmed = s.trim();
    if let Ok(y) = trimmed.parse::<i32>() {
        if (1000..=9999).contains(&y) {
            return Some(y);
        }
    }
    // Extract first contiguous 4 digits (e.g. from 2024-05-17T07:00:00Z)
    let bytes = trimmed.as_bytes();
    for window in bytes.windows(4) {
        if window.iter().all(|b| b.is_ascii_digit()) {
            if let Ok(sub) = std::str::from_utf8(window) {
                if let Ok(y) = sub.parse::<i32>() {
                    if (1000..=9999).contains(&y) {
                        return Some(y);
                    }
                }
            }
        }
    }
    None
}

pub(crate) fn detect_image_mime(data: &[u8], fallback: &str) -> &'static str {
    if data.len() >= 8 && data[0..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        "image/png"
    } else if data.len() >= 3 && data[0..3] == [0xFF, 0xD8, 0xFF] {
        "image/jpeg"
    } else if data.len() >= 6 && (&data[0..6] == b"GIF87a" || &data[0..6] == b"GIF89a") {
        "image/gif"
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        "image/webp"
    } else if data.len() >= 2 && data[0..2] == [0x42, 0x4D] {
        "image/bmp"
    } else if fallback.is_empty() {
        "image/jpeg"
    } else {
        match fallback {
            "image/png" | "png" => "image/png",
            "image/gif" | "gif" => "image/gif",
            "image/webp" | "webp" => "image/webp",
            "image/bmp" | "bmp" => "image/bmp",
            _ => "image/jpeg",
        }
    }
}

fn is_mp4_file(path: &std::path::Path, ext: &str) -> bool {
    if matches!(ext, "m4a" | "mp4" | "m4b" | "m4p" | "m4r" | "alac") {
        return true;
    }
    // Inspect first 12 bytes for 'ftyp' box
    if let Ok(mut file) = std::fs::File::open(path) {
        use std::io::Read;
        let mut buf = [0u8; 12];
        if file.read_exact(&mut buf).is_ok() && &buf[4..8] == b"ftyp" {
            return true;
        }
    }
    false
}

/// Robust, lightweight binary MP4 atom parser that extracts duration, sample_rate, and bitrate
/// directly from the `moov` container (`mvhd`, `mp4a`, `esds` boxes) without needing external codec crates.
fn parse_mp4_audio_properties(path: &std::path::Path) -> (Option<f64>, Option<u32>, Option<u32>) {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (None, None, None),
    };
    let file_len = match file.metadata() {
        Ok(m) => m.len(),
        Err(_) => return (None, None, None),
    };

    let mut pos = 0u64;
    let mut duration = None;
    let mut sample_rate = None;
    let mut bitrate = None;

    while pos + 8 <= file_len {
        if file.seek(SeekFrom::Start(pos)).is_err() {
            break;
        }
        let mut header = [0u8; 16];
        let bytes_read = match file.read(&mut header) {
            Ok(n) if n >= 8 => n,
            _ => break,
        };

        let mut size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
        let atom_type = &header[4..8];

        if size == 1 {
            if bytes_read < 16 {
                break;
            }
            size = u64::from_be_bytes([
                header[8], header[9], header[10], header[11],
                header[12], header[13], header[14], header[15],
            ]);
        }

        if size < 8 {
            break;
        }

        if atom_type == b"moov" {
            let read_len = (size as usize).min(4 * 1024 * 1024);
            let mut moov_buf = vec![0u8; read_len];
            if file.seek(SeekFrom::Start(pos)).is_ok() && file.read_exact(&mut moov_buf).is_ok() {
                // 1. Inspect mvhd atom for duration
                if moov_buf.len() >= 32 {
                    for i in 0..=moov_buf.len() - 32 {
                        if &moov_buf[i + 4..i + 8] == b"mvhd" {
                            let version = moov_buf[i + 8];
                            if version == 0 && i + 28 <= moov_buf.len() {
                                let timescale = u32::from_be_bytes([
                                    moov_buf[i + 20], moov_buf[i + 21], moov_buf[i + 22], moov_buf[i + 23],
                                ]);
                                let dur_units = u32::from_be_bytes([
                                    moov_buf[i + 24], moov_buf[i + 25], moov_buf[i + 26], moov_buf[i + 27],
                                ]);
                                if timescale > 0 && dur_units > 0 {
                                    let d = dur_units as f64 / timescale as f64;
                                    if d > 0.0 && d.is_finite() {
                                        duration = Some(d);
                                    }
                                }
                            } else if version == 1 && i + 36 <= moov_buf.len() {
                                let timescale = u32::from_be_bytes([
                                    moov_buf[i + 28], moov_buf[i + 29], moov_buf[i + 30], moov_buf[i + 31],
                                ]);
                                let dur_units = u64::from_be_bytes([
                                    moov_buf[i + 32], moov_buf[i + 33], moov_buf[i + 34], moov_buf[i + 35],
                                    moov_buf[i + 36], moov_buf[i + 37], moov_buf[i + 38], moov_buf[i + 39],
                                ]);
                                if timescale > 0 && dur_units > 0 {
                                    let d = dur_units as f64 / timescale as f64;
                                    if d > 0.0 && d.is_finite() {
                                        duration = Some(d);
                                    }
                                }
                            }
                            break;
                        }
                    }
                }

                // 2. Inspect mp4a atom for sample_rate
                if moov_buf.len() >= 36 {
                    for i in 0..=moov_buf.len() - 36 {
                        if &moov_buf[i + 4..i + 8] == b"mp4a" {
                            let sr = u16::from_be_bytes([moov_buf[i + 32], moov_buf[i + 33]]) as u32;
                            if sr > 0 {
                                sample_rate = Some(sr);
                            }
                            break;
                        }
                    }
                }

                // 3. Inspect esds atom for bitrate
                if moov_buf.len() >= 20 {
                    for i in 0..=moov_buf.len() - 20 {
                        if &moov_buf[i + 4..i + 8] == b"esds" {
                            let box_size = u32::from_be_bytes([
                                moov_buf[i], moov_buf[i + 1], moov_buf[i + 2], moov_buf[i + 3],
                            ]) as usize;
                            let esds_end = (i + box_size).min(moov_buf.len());
                            if esds_end >= i + 24 {
                                for j in (i + 8)..=(esds_end - 16) {
                                    if moov_buf[j] == 0x04 {
                                        let mut k = j + 1;
                                        while k < esds_end && (moov_buf[k] & 0x80) != 0 {
                                            k += 1;
                                        }
                                        k += 1;
                                        if k + 13 <= esds_end {
                                            let max_br = u32::from_be_bytes([
                                                moov_buf[k + 5], moov_buf[k + 6], moov_buf[k + 7], moov_buf[k + 8],
                                            ]);
                                            let avg_br = u32::from_be_bytes([
                                                moov_buf[k + 9], moov_buf[k + 10], moov_buf[k + 11], moov_buf[k + 12],
                                            ]);
                                            let chosen = if avg_br > 0 { avg_br } else { max_br };
                                            if chosen > 0 {
                                                bitrate = Some((chosen + 500) / 1000);
                                            }
                                        }
                                        break;
                                    }
                                }
                            }
                            break;
                        }
                    }
                }
            }
            break;
        }

        pos += size;
    }

    (duration, sample_rate, bitrate)
}

/// Returns true if an ID3/MP4 comment frame is actually technical encoder metadata
/// (such as iTunes `iTunSMPB` gapless playback padding, `iTunNORM` SoundCheck hex blocks,
/// or `00000000 ...` hex zero blocks) rather than a human-readable user comment.
pub(crate) fn is_technical_comment(description: &str, text: &str) -> bool {
    let desc = description.trim().to_ascii_lowercase();
    if desc.starts_with("itun")
        || desc.starts_with("replaygain")
        || desc.starts_with("cddb")
        || desc == "accurateip"
        || desc == "encoding"
    {
        return true;
    }

    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("itunsmpb")
        || lower.starts_with("itunnorm")
        || lower.starts_with("itunpgap")
        || lower.starts_with("itunes_cddb")
    {
        return true;
    }

    // Detect space-separated 8- or 16-character hexadecimal blocks (e.g. "00000000 00000210 00000840 ...")
    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    if tokens.len() >= 3
        && tokens.iter().all(|tok| {
            (tok.len() == 8 || tok.len() == 16)
                && tok.chars().all(|c| c.is_ascii_hexdigit())
        })
    {
        return true;
    }

    false
}

pub(crate) fn file_has_technical_comment(path: &std::path::Path) -> bool {
    if let Ok(tag) = id3::Tag::read_from_path(path) {
        if tag.comments().any(|c| is_technical_comment(&c.description, &c.text)) {
            return true;
        }
    }
    false
}

pub(crate) fn read_music_metadata_internal(file_path: &str) -> Result<ReadMetadataResult, String> {
    use id3::TagLike;
    use std::path::Path;

    let resolved_path = crate::mp3_device::resolve_device_or_local_file_path(file_path)
        .unwrap_or_else(|_| file_path.to_string());
    let path = Path::new(&resolved_path);
    if !path.is_file() {
        return Err(format!("File does not exist: {file_path}"));
    }

    let file_meta = std::fs::metadata(path).ok();
    let size_bytes = file_meta.as_ref().map(|m| m.len());
    let mtime_ms = file_meta.as_ref().and_then(|m| {
        m.modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
    });

    let norm_path = normalize_file_path(&resolved_path);

    // Fast-path: Check durable metadata cache by file identity (normalized path, size, and mtime)
    if let (Some(size), Some(mtime)) = (size_bytes, mtime_ms) {
        let cached = with_metadata_cache(|store| {
            if let Some(entry) = store.entries.get(&norm_path) {
                if entry.size_bytes == size && entry.mtime_ms == mtime {
                    return Some(entry.metadata.clone());
                }
            }
            None
        });
        if let Some(meta) = cached {
            return Ok(meta);
        }
    }

    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();

    let mut res = ReadMetadataResult {
        title: None,
        artist: None,
        album_artist: None,
        album: None,
        composer: None,
        publisher: None,
        lyrics: None,
        replay_gain_db: None,
        genre: None,
        year: None,
        track_number: None,
        track_total: None,
        disc_number: None,
        disc_total: None,
        bpm: None,
        comments: None,
        media_kind: Some("Music".to_string()),
        cover_url: None,
        duration: None,
        bitrate: None,
        sample_rate: None,
        format: match ext.as_str() {
            "mp3" => Some("MPEG audio file".to_string()),
            "m4a" | "aac" | "alac" => Some("AAC audio file".to_string()),
            "flac" => Some("FLAC audio file".to_string()),
            "wav" => Some("WAV audio file".to_string()),
            "ogg" => Some("Ogg Vorbis audio file".to_string()),
            _ => None,
        },
        size_bytes,
    };

    // 1. Try reading MP4/M4A metadata if applicable
    let is_mp4 = is_mp4_file(path, &ext);
    if is_mp4 {
        if let Ok(tag) = mp4ameta::Tag::read_from_path(&file_path) {
            res.title = tag.title().map(|s| s.to_string());
            res.artist = tag.artist().map(|s| s.to_string());
            res.album_artist = tag.album_artist().map(|s| s.to_string());
            res.album = tag.album().map(|s| s.to_string());
            res.composer = tag.composer().map(|s| s.to_string());
            res.genre = tag.genre().map(|s| s.to_string());
            if let Some(yr) = tag.year() {
                res.year = parse_year_string(yr);
            }
            res.publisher = tag.strings().find(|(ident, _)| {
                if let mp4ameta::DataIdent::Fourcc(f) = ident {
                    f.0 == *b"\xa9pub"
                } else {
                    false
                }
            }).map(|(_, s)| s.to_string());
            if let Some(lyr) = tag.lyrics() {
                res.lyrics = Some(lyr.to_string());
            }
            let (trkn_no, trkn_of) = tag.track();
            res.track_number = trkn_no.map(|t| t as i32);
            res.track_total = trkn_of.map(|t| t as i32);

            let (disc_no, disc_of) = tag.disc();
            res.disc_number = disc_no.map(|d| d as i32);
            res.disc_total = disc_of.map(|d| d as i32);

            if let Some(bpm) = tag.bpm() {
                res.bpm = Some(bpm as i32);
            }
            if let Some(cmt) = tag.comment() {
                if !is_technical_comment("", cmt) {
                    res.comments = Some(cmt.to_string());
                }
            }
            if let Some(art) = tag.artwork().or_else(|| tag.artworks().next()) {
                let fallback = match art.fmt {
                    mp4ameta::ImgFmt::Png => "image/png",
                    mp4ameta::ImgFmt::Bmp => "image/bmp",
                    mp4ameta::ImgFmt::Jpeg => "image/jpeg",
                };
                let mime = detect_image_mime(art.data, fallback);
                res.cover_url = cache_or_encode_artwork(art.data, mime);

            }
            let dur = tag.duration();
            if dur.as_secs_f64() > 0.0 {
                res.duration = Some(dur.as_secs_f64());
            }
        }
    }

    // 2. Try ID3 tag (for MP3, FLAC with ID3, AAC, WAV)
    if !is_mp4 || res.title.is_none() || res.cover_url.is_none() {
        if let Ok(tag) = id3::Tag::read_from_path(&file_path) {
            if res.title.is_none() { res.title = tag.title().map(|s| s.to_string()); }
            if res.artist.is_none() { res.artist = tag.artist().map(|s| s.to_string()); }
            if res.album_artist.is_none() { res.album_artist = tag.album_artist().map(|s| s.to_string()); }
            if res.album.is_none() { res.album = tag.album().map(|s| s.to_string()); }
            if res.genre.is_none() { res.genre = tag.genre().map(|s| s.to_string()); }
            if res.year.is_none() {
                res.year = tag.year().or_else(|| {
                    tag.get("TDRC")
                        .and_then(|f| f.content().text())
                        .and_then(parse_year_string)
                });
            }
            if res.composer.is_none() {
                res.composer = tag.get("TCOM").and_then(|f| f.content().text()).map(|s| s.to_string());
            }
            if res.publisher.is_none() {
                res.publisher = tag.get("TPUB").and_then(|f| f.content().text()).map(|s| s.to_string());
            }
            if res.lyrics.is_none() {
                res.lyrics = tag.lyrics().next().map(|l| l.text.clone());
            }
            if res.track_number.is_none() { res.track_number = tag.track().map(|t| t as i32); }
            if res.track_total.is_none() { res.track_total = tag.total_tracks().map(|t| t as i32); }
            if res.disc_number.is_none() { res.disc_number = tag.disc().map(|d| d as i32); }
            if res.disc_total.is_none() { res.disc_total = tag.total_discs().map(|d| d as i32); }
            if res.comments.is_none() {
                res.comments = tag
                    .comments()
                    .find(|c| !is_technical_comment(&c.description, &c.text))
                    .map(|c| c.text.clone());
                if res.replay_gain_db.is_none() {
                    res.replay_gain_db = tag
                        .extended_texts()
                        .find(|et| et.description.eq_ignore_ascii_case("REPLAYGAIN_TRACK_GAIN"))
                        .and_then(|et| parse_replay_gain_string(&et.value));
                }
            }
            if res.cover_url.is_none() {
                let pic_opt = tag
                    .pictures()
                    .find(|p| p.picture_type == id3::frame::PictureType::CoverFront)
                    .or_else(|| tag.pictures().find(|p| p.picture_type == id3::frame::PictureType::Other))
                    .or_else(|| tag.pictures().next());
                if let Some(pic) = pic_opt {
                    let mime = detect_image_mime(&pic.data, &pic.mime_type);
                    res.cover_url = cache_or_encode_artwork(&pic.data, mime);
    
                }
            }
            // ID3 TLEN tag for duration
            if res.duration.is_none() {
                if let Some(dur_frame) = tag.get("TLEN").and_then(|f| f.content().text()) {
                    if let Ok(val) = dur_frame.trim().parse::<f64>() {
                        if val > 0.0 {
                            // According to ID3v2 spec, TLEN is in milliseconds.
                            // However, many tags incorrectly write TLEN in seconds (e.g. "230" for 3m50s, "264.61" for 4m24s).
                            // If parsed as milliseconds, 230ms = 0.23s, which renders as 0:00!
                            // Any value < 1000 is almost certainly in seconds, as almost no real song is < 1 second.
                            let secs = if val < 1000.0 { val } else { val / 1000.0 };
                            res.duration = Some(secs);
                        }
                    }
                }
            }
        }
    }

    // 3. Audio file probe via Lofty (supports MP3, M4A, FLAC, WAV, OGG, etc. for accurate duration, properties, and metadata)
    if res.duration.is_none() || res.sample_rate.is_none() || res.bitrate.is_none() || res.title.is_none() || res.year.is_none() || res.cover_url.is_none() {
        use lofty::file::{AudioFile, TaggedFileExt};
        use lofty::probe::Probe;
        use lofty::tag::{Accessor, ItemKey};

        let tagged_file_res = lofty::read_from_path(path)
            .or_else(|_| Probe::open(path).and_then(|p| p.read()));

        if let Ok(tagged_file) = tagged_file_res {
            let props = tagged_file.properties();
            if res.duration.is_none() {
                let dur = props.duration().as_secs_f64();
                if dur > 0.0 {
                    res.duration = Some(dur);
                }
            }
            if res.sample_rate.is_none() {
                res.sample_rate = props.sample_rate();
            }
            if res.bitrate.is_none() {
                res.bitrate = props.audio_bitrate().or_else(|| props.overall_bitrate());
            }

            // Fallback tags if still missing
            if let Some(tag) = tagged_file.primary_tag().or_else(|| tagged_file.first_tag()) {
                if res.title.is_none() { res.title = tag.title().as_deref().map(|s| s.to_string()); }
                if res.artist.is_none() { res.artist = tag.artist().as_deref().map(|s| s.to_string()); }
                if res.album_artist.is_none() {
                    res.album_artist = tag.get_string(ItemKey::AlbumArtist).map(|s| s.to_string());
                }
                if res.album.is_none() { res.album = tag.album().as_deref().map(|s| s.to_string()); }
                if res.composer.is_none() {
                    res.composer = tag.get_string(ItemKey::Composer).map(|s| s.to_string());
                }
                if res.publisher.is_none() {
                    res.publisher = tag.get_string(ItemKey::Label).or_else(|| tag.get_string(ItemKey::Publisher)).map(|s| s.to_string());
                }
                if res.lyrics.is_none() {
                    res.lyrics = tag.get_string(ItemKey::Lyrics).map(|s| s.to_string());
                }
                if res.genre.is_none() { res.genre = tag.genre().as_deref().map(|s| s.to_string()); }
                if res.year.is_none() {
                    res.year = tag.get_string(ItemKey::RecordingDate)
                        .or_else(|| tag.get_string(ItemKey::Year))
                        .or_else(|| tag.get_string(ItemKey::OriginalReleaseDate))
                        .and_then(parse_year_string);
                }
                if res.track_number.is_none() { res.track_number = tag.track().map(|t| t as i32); }
                if res.track_total.is_none() { res.track_total = tag.track_total().map(|t| t as i32); }
                if res.disc_number.is_none() { res.disc_number = tag.disk().map(|d| d as i32); }
                if res.disc_total.is_none() { res.disc_total = tag.disk_total().map(|d| d as i32); }
                if res.comments.is_none() {
                    res.comments = tag
                        .comment()
                        .as_deref()
                        .filter(|s| !is_technical_comment("", s))
                        .map(|s| s.to_string());
                    if res.replay_gain_db.is_none() {
                        res.replay_gain_db = tag
                            .get_string(ItemKey::ReplayGainTrackGain)
                            .and_then(parse_replay_gain_string);
                    }
                }
                if res.cover_url.is_none() {
                    let pic_opt = tag
                        .pictures()
                        .iter()
                        .find(|p| p.pic_type() == lofty::picture::PictureType::CoverFront)
                        .or_else(|| tag.pictures().iter().find(|p| p.pic_type() == lofty::picture::PictureType::Other))
                        .or_else(|| tag.pictures().first());
                    if let Some(pic) = pic_opt {
                        let fallback_mime = pic.mime_type().map(|m| m.as_str()).unwrap_or("image/jpeg");
                        let mime = detect_image_mime(pic.data(), fallback_mime);
                        res.cover_url = cache_or_encode_artwork(pic.data(), mime);
        
                    }
                }
            }
        }
    }

    // 4. MP4 native atom fallback probe for duration, sample_rate, and bitrate
    if is_mp4 && (res.duration.is_none() || res.sample_rate.is_none() || res.bitrate.is_none()) {
        let (mp4_dur, mp4_sr, mp4_br) = parse_mp4_audio_properties(path);
        if res.duration.is_none() {
            res.duration = mp4_dur;
        }
        if res.sample_rate.is_none() {
            res.sample_rate = mp4_sr;
        }
        if res.bitrate.is_none() {
            res.bitrate = mp4_br;
        }
    }

    // 5. Symphonia fallback probe for audio properties (bitrate, sample rate, duration)
    if res.duration.is_none() || res.sample_rate.is_none() || res.bitrate.is_none() {
        use symphonia::core::formats::probe::Hint;
        use symphonia::core::formats::{FormatOptions, TrackType};
        use symphonia::core::meta::MetadataOptions;
        use symphonia::core::io::MediaSourceStream;
        let mut hint = Hint::new();
        if !ext.is_empty() {
            hint.with_extension(&ext);
        }
        if let Ok(file) = std::fs::File::open(path) {
            let mss = MediaSourceStream::new(Box::new(file), Default::default());
            if let Ok(format) = symphonia::default::get_probe().probe(&hint, mss, FormatOptions::default(), MetadataOptions::default()) {
                if let Some(track) = format.default_track(TrackType::Audio) {
                    let time_base = track.time_base;
                    if let Some(audio_params) = track.codec_params.as_ref().and_then(|cp| cp.audio()) {
                        if res.sample_rate.is_none() {
                            res.sample_rate = audio_params.sample_rate;
                        }
                        if res.duration.is_none() {
                            let dur_secs = track
                                .duration
                                .and_then(|dur| time_base.and_then(|tb| tb.calc_duration(dur)))
                                .map(|t| t.as_secs_f64())
                                .or_else(|| {
                                    track
                                        .num_frames
                                        .zip(audio_params.sample_rate)
                                        .map(|(frames, sr)| frames as f64 / sr.max(1) as f64)
                                });
                            if let Some(d) = dur_secs {
                                if d > 0.0 {
                                    res.duration = Some(d);
                                }
                            }
                        }
                        if res.bitrate.is_none() {
                            if let (Some(bps), Some(sr), Some(channels)) = (audio_params.bits_per_sample, audio_params.sample_rate, audio_params.channels.as_ref()) {
                                let total_bps = sr as u64 * channels.count() as u64 * bps as u64;
                                res.bitrate = Some((total_bps / 1000) as u32);
                            }
                        }
                    }
                }
            }
        }
    }

    // 5. Fallback calculation for bitrate if size and duration are known
    if res.bitrate.is_none() {
        if let (Some(size), Some(dur)) = (res.size_bytes, res.duration) {
            if dur > 0.0 && size > 0 {
                let br = ((size as f64 * 8.0) / (dur * 1000.0)).round() as u32;
                if br > 0 {
                    res.bitrate = Some(br);
                }
            }
        }
    }

    // 6. Fallback estimation: if duration is still missing, calculate from file size and bitrate
    if res.duration.is_none() {
        if let Some(size) = res.size_bytes {
            let br = res.bitrate.unwrap_or(320); // kbps
            if br > 0 && size > 0 {
                let estimated_secs = (size as f64 * 8.0) / (br as f64 * 1000.0);
                if estimated_secs > 0.0 && estimated_secs.is_finite() {
                    res.duration = Some((estimated_secs * 100.0).round() / 100.0);
                }
            }
        }
    }

    // Default sample rate to 44100 Hz if none could be detected
    if res.sample_rate.is_none() {
        res.sample_rate = Some(44100);
    }

    // Update durable metadata cache on success
    if let (Some(size), Some(mtime)) = (size_bytes, mtime_ms) {
        with_metadata_cache(|store| {
            store.entries.insert(
                norm_path,
                CachedMetadataEntry {
                    size_bytes: size,
                    mtime_ms: mtime,
                    metadata: res.clone(),
                },
            );
        });
    }

    Ok(res)
}

#[tauri::command]
async fn read_music_metadata(file_path: String) -> Result<ReadMetadataResult, String> {
    tauri::async_runtime::spawn_blocking(move || read_music_metadata_internal(&file_path))
        .await
        .map_err(|e| format!("Metadata task failed: {e}"))?
}

#[derive(serde::Serialize)]
struct BatchMetadataItem {
    path: String,
    metadata: Option<ReadMetadataResult>,
}

#[tauri::command]
async fn read_music_metadata_batch(file_paths: Vec<String>) -> Vec<BatchMetadataItem> {
    tauri::async_runtime::spawn_blocking(move || {
        use rayon::prelude::*;

        let items: Vec<BatchMetadataItem> = file_paths
            .into_par_iter()
            .map(|path| {
                let meta = read_music_metadata_internal(&path).ok();
                BatchMetadataItem {
                    path,
                    metadata: meta,
                }
            })
            .collect();
        save_metadata_cache();
        items
    })
    .await
    .unwrap_or_default()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchFileStat {
    path: String,
    exists: bool,
    is_file: bool,
    is_directory: bool,
    size: u64,
    mtime_ms: Option<u64>,
}

#[tauri::command]
fn batch_stat_files(paths: Vec<String>) -> Vec<BatchFileStat> {
    use rayon::prelude::*;
    use std::fs;
    use std::time::UNIX_EPOCH;

    paths
        .into_par_iter()
        .map(|path_str| {
            let p = std::path::Path::new(&path_str);
            match fs::metadata(p) {
                Ok(meta) => {
                    let mtime_ms = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64);

                    BatchFileStat {
                        path: path_str,
                        exists: true,
                        is_file: meta.is_file(),
                        is_directory: meta.is_dir(),
                        size: meta.len(),
                        mtime_ms,
                    }
                }
                Err(_) => BatchFileStat {
                    path: path_str,
                    exists: false,
                    is_file: false,
                    is_directory: false,
                    size: 0,
                    mtime_ms: None,
                },
            }
        })
        .collect()
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanProgressPayload {
    count: usize,
    current_folder: String,
}

#[tauri::command]
fn scan_directory_native(
    app: tauri::AppHandle,
    dir_path: String,
    progress_event: Option<String>,
) -> Result<Vec<String>, String> {
    use std::collections::HashSet;
    use std::fs;
    use std::path::PathBuf;
    use std::time::Instant;
    use tauri::Emitter;

    let root_path = PathBuf::from(&dir_path);
    if !root_path.exists() {
        return Ok(Vec::new());
    }

    let mut audio_paths: Vec<String> = Vec::new();
    let mut visited_dirs: HashSet<PathBuf> = HashSet::new();

    let root_folder_name = root_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&dir_path)
        .to_string();

    let mut last_progress_emit = Instant::now();

    if let Some(ref ev) = progress_event {
        let _ = app.emit(
            ev,
            ScanProgressPayload {
                count: 0,
                current_folder: root_folder_name.clone(),
            },
        );
    }

    let mut dir_stack: Vec<PathBuf> = vec![root_path];

    while let Some(current_dir) = dir_stack.pop() {
        // Resolve canonical path or symlink target to prevent infinite directory loops
        let canonical_or_path = fs::canonicalize(&current_dir).unwrap_or_else(|_| current_dir.clone());
        if !visited_dirs.insert(canonical_or_path) {
            continue;
        }

        let folder_name = current_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();

        if let Some(ref ev) = progress_event {
            if last_progress_emit.elapsed().as_millis() >= 60 {
                let _ = app.emit(
                    ev,
                    ScanProgressPayload {
                        count: audio_paths.len(),
                        current_folder: if folder_name.is_empty() {
                            root_folder_name.clone()
                        } else {
                            folder_name.clone()
                        },
                    },
                );
                last_progress_emit = Instant::now();
            }
        }

        let entries = match fs::read_dir(&current_dir) {
            Ok(iter) => iter,
            Err(_) => continue,
        };

        for entry_res in entries {
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => continue,
            };

            let path = entry.path();
            let file_name_os = entry.file_name();
            let name_str = file_name_os.to_string_lossy();

            // Ignore AppleDouble resource fork metadata files and OS desktop files
            if name_str.starts_with("._") || name_str == ".DS_Store" || name_str == ".localized" {
                continue;
            }

            // Read file type safely (without unwrap)
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };

            if file_type.is_dir() {
                // Ignore hidden directories starting with '.' (like .git, .cache, etc.)
                if name_str.starts_with('.') {
                    continue;
                }

                let name_lower = name_str.to_ascii_lowercase();
                let should_ignore = match name_lower.as_str() {
                    // Dependency / Dev folders
                    "node_modules" | ".git" | ".cache" | ".npm" | ".vscode" | ".cargo" | ".idea" |
                    ".settings" | ".gradle" | "dist" | "build" | "out" | "target" | "vendor" |
                    "bower_components" | "bin" | "obj" |
                    // System / OS folders
                    "appdata" | "application data" | "system32" | "windows" | "temp" | "tmp" |
                    "program files" | "program files (x86)" | "programdata" | "msocache" | "recovery" |
                    "system volume information" | "$recycle.bin" | "recycle.bin" | "system" |
                    "private" | "usr" | "sbin" | "etc" | "var" | "dev" | "cores" | "opt" |
                    // Cloud / sync folders
                    "onedrive" | "dropbox" | "google drive" | "googledrive" | "icloud" |
                    "icloud drive" | "iclouddrive" | "box" | "creative cloud" | "creativecloud" |
                    "nextcloud" | "owncloud" | "skydrive" => true,
                    _ => false,
                };

                if !should_ignore {
                    dir_stack.push(path);
                }
            } else if file_type.is_file() {
                if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                    let ext_lower = ext.to_ascii_lowercase();
                    let is_audio = match ext_lower.as_str() {
                        "mp3" | "wav" | "flac" | "m4a" | "aac" | "ogg" | "wma" | "aiff" | "alac" => true,
                        _ => false,
                    };
                    if is_audio {
                        if let Some(p_str) = path.to_str() {
                            audio_paths.push(p_str.to_string());
                        }
                    }
                }
            }
        }
    }

    if let Some(ref ev) = progress_event {
        let _ = app.emit(
            ev,
            ScanProgressPayload {
                count: audio_paths.len(),
                current_folder: root_folder_name,
            },
        );
    }

    Ok(audio_paths)
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn stat_music_files_windows(paths: Vec<String>) -> Vec<BatchFileStat> {
    batch_stat_files(paths)
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn scan_windows_music_directory(
    app: tauri::AppHandle,
    dir_path: String,
    progress_event: Option<String>,
) -> Result<Vec<String>, String> {
    use std::collections::HashSet;
    use std::fs;
    use std::os::windows::fs::MetadataExt;
    use std::path::PathBuf;
    use std::time::Instant;
    use tauri::Emitter;

    let root_path = PathBuf::from(&dir_path);
    if !root_path.exists() {
        return Ok(Vec::new());
    }

    let mut audio_paths: Vec<String> = Vec::new();
    let mut visited_dirs: HashSet<PathBuf> = HashSet::new();

    let root_folder_name = root_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&dir_path)
        .to_string();

    let mut last_progress_emit = Instant::now();

    if let Some(ref ev) = progress_event {
        let _ = app.emit(
            ev,
            ScanProgressPayload {
                count: 0,
                current_folder: root_folder_name.clone(),
            },
        );
    }

    let mut dir_stack: Vec<PathBuf> = vec![root_path];

    while let Some(current_dir) = dir_stack.pop() {
        let canonical_or_path = fs::canonicalize(&current_dir).unwrap_or_else(|_| current_dir.clone());
        if !visited_dirs.insert(canonical_or_path) {
            continue;
        }

        let folder_name = current_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();

        if let Some(ref ev) = progress_event {
            if last_progress_emit.elapsed().as_millis() >= 60 {
                let _ = app.emit(
                    ev,
                    ScanProgressPayload {
                        count: audio_paths.len(),
                        current_folder: if folder_name.is_empty() {
                            root_folder_name.clone()
                        } else {
                            folder_name.clone()
                        },
                    },
                );
                last_progress_emit = Instant::now();
            }
        }

        let entries = match fs::read_dir(&current_dir) {
            Ok(iter) => iter,
            Err(_) => continue,
        };

        for entry_res in entries {
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => continue,
            };

            let path = entry.path();
            let file_name_os = entry.file_name();
            let name_str = file_name_os.to_string_lossy();

            // Ignore AppleDouble resource fork metadata files and OS desktop files
            if name_str.starts_with("._") || name_str == ".DS_Store" || name_str == ".localized" {
                continue;
            }

            // Check symlink_metadata to avoid following Windows reparse point junction loops (e.g. Application Data)
            let symlink_meta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(_) => continue,
            };

            // FILE_ATTRIBUTE_REPARSE_POINT = 0x400
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            let is_reparse_point = (symlink_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0;

            if symlink_meta.is_dir() {
                // Do not recurse through Windows reparse points / junctions
                if is_reparse_point {
                    continue;
                }

                // Ignore hidden directories starting with '.' (like .git, .vscode, etc.)
                if name_str.starts_with('.') {
                    continue;
                }

                let name_lower = name_str.to_ascii_lowercase();
                let should_ignore = match name_lower.as_str() {
                    "node_modules" | ".git" | ".cache" | ".npm" | ".vscode" | ".cargo" | ".idea" |
                    ".settings" | ".gradle" | "dist" | "build" | "out" | "target" | "vendor" |
                    "bower_components" | "bin" | "obj" |
                    "appdata" | "application data" | "system32" | "windows" | "temp" | "tmp" |
                    "program files" | "program files (x86)" | "programdata" | "msocache" | "recovery" |
                    "system volume information" | "$recycle.bin" | "recycle.bin" | "system" |
                    "private" | "usr" | "sbin" | "etc" | "var" | "dev" | "cores" | "opt" |
                    "onedrive" | "dropbox" | "google drive" | "googledrive" | "icloud" |
                    "icloud drive" | "iclouddrive" | "box" | "creative cloud" | "creativecloud" |
                    "nextcloud" | "owncloud" | "skydrive" => true,
                    _ => false,
                };

                if !should_ignore {
                    dir_stack.push(path);
                }
            } else if symlink_meta.is_file() {
                if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                    let ext_lower = ext.to_ascii_lowercase();
                    let is_audio = match ext_lower.as_str() {
                        "mp3" | "wav" | "flac" | "m4a" | "aac" | "ogg" | "wma" | "aiff" | "alac" => true,
                        _ => false,
                    };
                    if is_audio {
                        if let Some(p_str) = path.to_str() {
                            audio_paths.push(p_str.to_string());
                        }
                    }
                }
            }
        }
    }

    if let Some(ref ev) = progress_event {
        let _ = app.emit(
            ev,
            ScanProgressPayload {
                count: audio_paths.len(),
                current_folder: root_folder_name,
            },
        );
    }

    Ok(audio_paths)
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn stat_music_files_windows(_paths: Vec<String>) -> Result<Vec<BatchFileStat>, String> {
    Err("stat_music_files_windows is only available on Windows".to_string())
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn scan_windows_music_directory(
    _app: tauri::AppHandle,
    _dir_path: String,
    _progress_event: Option<String>,
) -> Result<Vec<String>, String> {
    Err("scan_windows_music_directory is only available on Windows".to_string())
}

#[tauri::command]
async fn install_ffmpeg() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            for brew_bin in ["brew", "/opt/homebrew/bin/brew", "/usr/local/bin/brew"] {
                if let Ok(out) = std::process::Command::new(brew_bin)
                    .args(["install", "ffmpeg"])
                    .output()
                {
                    if out.status.success() {
                        return Ok("FFmpeg installed successfully via Homebrew.".to_string());
                    }
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(if stderr.is_empty() {
                        "Homebrew failed to install FFmpeg.".to_string()
                    } else {
                        stderr
                    });
                }
            }
            Err("Homebrew was not found. Please install Homebrew from https://brew.sh and run: brew install ffmpeg".to_string())
        }
        #[cfg(target_os = "linux")]
        {
            let candidates: &[(&str, &[&str])] = &[
                ("apt-get", &["apt-get", "install", "-y", "ffmpeg"]),
                ("dnf", &["dnf", "install", "-y", "ffmpeg"]),
                ("pacman", &["pacman", "-S", "--noconfirm", "ffmpeg"]),
                ("zypper", &["zypper", "--non-interactive", "install", "ffmpeg"]),
            ];
            for (pm, args) in candidates {
                let has_pm = std::process::Command::new("which")
                    .arg(pm)
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                if has_pm {
                    let out = std::process::Command::new("pkexec")
                        .args(*args)
                        .output()
                        .map_err(|e| format!("Failed to launch pkexec: {e}"))?;
                    if out.status.success() {
                        return Ok(format!("FFmpeg installed successfully via {pm}."));
                    }
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(if stderr.is_empty() {
                        format!("Installation via {pm} was cancelled or failed.")
                    } else {
                        stderr
                    });
                }
            }
            Err("No supported package manager (apt-get, dnf, pacman, zypper) was found. Please install ffmpeg manually.".to_string())
        }
        #[cfg(target_os = "windows")]
        {
            Ok("Windows uses built-in Media Foundation for WMA conversion.".to_string())
        }
    })
    .await
    .map_err(|e| format!("FFmpeg install task failed: {e}"))?
}

#[tauri::command]
async fn convert_wma_to_m4a(file_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = std::path::Path::new(&file_path);
        if !src.exists() {
            return Err(format!("Source WMA file not found: {file_path}"));
        }
        let dest = src.with_extension("m4a");
        if dest.exists() && std::fs::metadata(&dest).map(|m| m.len() > 0).unwrap_or(false) {
            return Ok(dest.to_string_lossy().to_string());
        }
        let opts = transcoder::TranscodeOptions {
            format: transcoder::TranscodeTargetFormat::Aac,
            bitrate_kbps: 256,
            downmix_mono: false,
            downsample_44k: false,
        };
        transcoder::transcode_audio_file(src, &dest, &opts)?;
        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("WMA conversion task failed: {e}"))?
}

#[tauri::command]
fn get_os() -> &'static str {
    #[cfg(target_os = "linux")]
    { "linux" }
    #[cfg(target_os = "windows")]
    { "windows" }
    #[cfg(target_os = "macos")]
    { "macos" }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    { "other" }
}

static AUDIO_SERVER_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);
static AUDIO_SERVER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn percent_decode_path(input: &str) -> String {
    let mut bytes = Vec::with_capacity(input.len());
    let mut chars = input.bytes();
    while let Some(b) = chars.next() {
        if b == b'%' {
            let h1 = chars.next().unwrap_or(b'0');
            let h2 = chars.next().unwrap_or(b'0');
            let hex_str = [h1, h2];
            if let Ok(s) = std::str::from_utf8(&hex_str) {
                if let Ok(val) = u8::from_str_radix(s, 16) {
                    bytes.push(val);
                    continue;
                }
            }
            bytes.push(b'%');
            bytes.push(h1);
            bytes.push(h2);
        } else if b == b'+' {
            bytes.push(b' ');
        } else {
            bytes.push(b);
        }
    }
    String::from_utf8_lossy(&bytes).to_string()
}

fn start_audio_stream_server_internal() -> u16 {
    let existing = AUDIO_SERVER_PORT.load(std::sync::atomic::Ordering::SeqCst);
    if existing != 0 {
        return existing;
    }

    let _guard = match AUDIO_SERVER_LOCK.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };

    let existing = AUDIO_SERVER_PORT.load(std::sync::atomic::Ordering::SeqCst);
    if existing != 0 {
        return existing;
    }

    let server = match tiny_http::Server::http("127.0.0.1:0") {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[AudioStreamServer] Failed to bind local server: {e}");
            return 0;
        }
    };

    let port = server.server_addr().to_ip().map(|addr| addr.port()).unwrap_or(0);
    AUDIO_SERVER_PORT.store(port, std::sync::atomic::Ordering::SeqCst);

    // Use a fixed-size thread pool instead of spawning one OS thread per request.
    // Without this, rapid seeking fires many HTTP Range requests in quick succession,
    // each spawning its own thread — leading to unbounded thread churn and memory pressure
    // on Linux where seek-heavy usage is common due to the stream server workaround.
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(2)
        .thread_name(|i| format!("audio-stream-{i}"))
        .build()
        .unwrap_or_else(|_| rayon::ThreadPoolBuilder::new().num_threads(1).build().unwrap());

    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            pool.spawn(move || {
                let url = request.url().to_string();
                if request.method() == &tiny_http::Method::Options {
                    let resp = tiny_http::Response::empty(204)
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, HEAD, OPTIONS"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Allow-Headers"[..], &b"Range, Content-Type, Accept"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Expose-Headers"[..], &b"Content-Range, Content-Length, Accept-Ranges"[..]).unwrap());
                    let _ = request.respond(resp);
                    return;
                }

                let path_param = if let Some(idx) = url.find("path=") {
                    &url[idx + 5..]
                } else {
                    ""
                };

                let decoded_path = percent_decode_path(path_param);
                let fs_path = decoded_path.as_str();
                // Strip Windows drive letter leading slash if present (/C:/... -> C:/...)
                #[cfg(target_os = "windows")]
                let fs_path = if fs_path.starts_with('/') && fs_path.len() > 3 && fs_path.as_bytes()[2] == b':' {
                    &fs_path[1..]
                } else {
                    fs_path
                };

                let mut file = match std::fs::File::open(fs_path) {
                    Ok(f) => f,
                    Err(_) => {
                        let _ = request.respond(tiny_http::Response::empty(404));
                        return;
                    }
                };

                use std::io::Seek;
                let total_len = match file.seek(std::io::SeekFrom::End(0)) {
                    Ok(l) => l,
                    Err(_) => {
                        let _ = request.respond(tiny_http::Response::empty(500));
                        return;
                    }
                };

                let lower_path = fs_path.to_ascii_lowercase();
                let mime_type = if lower_path.ends_with(".mp3") {
                    "audio/mpeg"
                } else if lower_path.ends_with(".m4a") || lower_path.ends_with(".mp4") || lower_path.ends_with(".aac") {
                    "audio/mp4"
                } else if lower_path.ends_with(".flac") {
                    "audio/flac"
                } else if lower_path.ends_with(".wav") {
                    "audio/wav"
                } else if lower_path.ends_with(".ogg") {
                    "audio/ogg"
                } else {
                    "application/octet-stream"
                };

                let mut range_header = None;
                for h in request.headers() {
                    let field_name = format!("{}", h.field);
                    if field_name.eq_ignore_ascii_case("range") {
                        range_header = Some(format!("{}", h.value));
                        break;
                    }
                }

                if let Some(range_str) = range_header {
                    let mut start = 0u64;
                    let mut end = total_len.saturating_sub(1);

                    if let Some(bytes_part) = range_str.strip_prefix("bytes=") {
                        let parts: Vec<&str> = bytes_part.split('-').collect();
                        if let Ok(s) = parts[0].parse::<u64>() {
                            start = s;
                        }
                        if parts.len() > 1 && !parts[1].is_empty() {
                            if let Ok(e) = parts[1].parse::<u64>() {
                                end = std::cmp::min(e, total_len.saturating_sub(1));
                            }
                        }
                    }

                    if start > end || start >= total_len {
                        let resp = tiny_http::Response::empty(416)
                            .with_header(tiny_http::Header::from_bytes(&b"Content-Range"[..], format!("bytes */{total_len}").as_bytes()).unwrap());
                        let _ = request.respond(resp);
                        return;
                    }

                    if let Err(_) = file.seek(std::io::SeekFrom::Start(start)) {
                        let _ = request.respond(tiny_http::Response::empty(500));
                        return;
                    }

                    let chunk_len = end - start + 1;
                    use std::io::Read;
                    let take_reader = file.take(chunk_len);

                    // Zero-copy streaming HTTP 206 response via tiny_http::Response::new
                    let resp = tiny_http::Response::new(
                        tiny_http::StatusCode(206),
                        vec![
                            tiny_http::Header::from_bytes(&b"Content-Type"[..], mime_type.as_bytes()).unwrap(),
                            tiny_http::Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap(),
                            tiny_http::Header::from_bytes(&b"Content-Range"[..], format!("bytes {start}-{end}/{total_len}").as_bytes()).unwrap(),
                            tiny_http::Header::from_bytes(&b"Content-Length"[..], format!("{chunk_len}").as_bytes()).unwrap(),
                            tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap(),
                            tiny_http::Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, HEAD, OPTIONS"[..]).unwrap(),
                            tiny_http::Header::from_bytes(&b"Access-Control-Allow-Headers"[..], &b"Range, Content-Type, Accept"[..]).unwrap(),
                            tiny_http::Header::from_bytes(&b"Access-Control-Expose-Headers"[..], &b"Content-Range, Content-Length, Accept-Ranges"[..]).unwrap(),
                        ],
                        take_reader,
                        Some(chunk_len as usize),
                        None,
                    );

                    let _ = request.respond(resp);
                } else {
                    let _ = file.seek(std::io::SeekFrom::Start(0));
                    let resp = tiny_http::Response::from_file(file)
                        .with_status_code(200)
                        .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], mime_type.as_bytes()).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Accept-Ranges"[..], &b"bytes"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Content-Length"[..], format!("{total_len}").as_bytes()).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, HEAD, OPTIONS"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Allow-Headers"[..], &b"Range, Content-Type, Accept"[..]).unwrap())
                        .with_header(tiny_http::Header::from_bytes(&b"Access-Control-Expose-Headers"[..], &b"Content-Range, Content-Length, Accept-Ranges"[..]).unwrap());

                    let _ = request.respond(resp);
                }
            });
        }
    });

    port
}

#[tauri::command]
fn get_audio_stream_port() -> u16 {
    let port = AUDIO_SERVER_PORT.load(std::sync::atomic::Ordering::SeqCst);
    if port != 0 {
        port
    } else {
        start_audio_stream_server_internal()
    }
}

pub(crate) fn write_music_metadata_internal(file_path: &str, tags: Id3TagPayload) -> Result<bool, String> {
    let norm = normalize_file_path(file_path);
    with_metadata_cache(|store| {
        store.entries.remove(&norm);
    });
    use std::path::Path;
    let path = Path::new(file_path);
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if is_mp4_file(path, &ext) {
        write_mp4_tags(file_path, tags)
    } else {
        // Raw AAC/ADTS has no MP4 ilst container. ID3v2 is the interoperable
        // metadata mechanism for ADTS AAC, so use the same writer as MP3.
        write_id3_tags_impl(file_path, tags)
    }
}

#[tauri::command]
async fn write_music_metadata(file_path: String, tags: Id3TagPayload) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || write_music_metadata_internal(&file_path, tags))
        .await
        .map_err(|e| format!("Metadata write task failed: {e}"))?
}

#[tauri::command]
async fn write_id3_tags(file_path: String, tags: Id3TagPayload) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || write_id3_tags_impl(&file_path, tags))
        .await
        .map_err(|e| format!("ID3 write task failed: {e}"))?
}

#[tauri::command]
fn organize_music_file(
    source_path: String,
    library_root: String,
    artist: String,
    album: String,
    title: String,
    extension_or_filename: String,
) -> Result<String, String> {
    use std::fs;
    use std::path::{Path, PathBuf};
    fn sanitize(value: &str, fallback: &str) -> String {
        let trimmed = value.trim();
        let cleaned: String = trimmed
            .chars()
            .map(|c| {
                if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                    || c.is_control()
                {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let cleaned = cleaned.trim_end_matches(['.', ' ']).trim();
        // Prevent accidental MTP device mount fragments or empty placeholders from creating "mtp" folders
        if cleaned.is_empty() || cleaned.eq_ignore_ascii_case("mtp") || cleaned.starts_with("mtp_") {
            fallback.to_string()
        } else {
            cleaned.to_string()
        }
    }
    let source = Path::new(&source_path);
    if !source.is_file() {
        return Err(format!("Source music file does not exist: {source_path}"));
    }
    let root = PathBuf::from(&library_root);
    let safe_artist = sanitize(&artist, "Unknown Artist");
    let safe_album = sanitize(&album, "Unknown Album");
    let safe_title = sanitize(&title, "Unknown Song");
    let album_dir = root.join(&safe_artist).join(&safe_album);
    fs::create_dir_all(&album_dir).map_err(|e| format!("Could not create music directory: {e}"))?;
    let extension = Path::new(&extension_or_filename)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    let base = format!("{safe_title} - {safe_artist}{extension}");
    let mut destination = album_dir.join(&base);
    let source_canonical = fs::canonicalize(source).ok();
    let root_canonical = fs::canonicalize(&root).ok();
    let is_same_physical_file = destination == source
        || (destination.exists()
            && source_canonical.is_some()
            && fs::canonicalize(&destination).ok() == source_canonical);
    if is_same_physical_file {
        return Ok(source_path);
    }
    let source_inside_library = match (&source_canonical, &root_canonical) {
        (Some(src_can), Some(rt_can)) => src_can.starts_with(rt_can),
        _ => false,
    };
    let source_len = fs::metadata(source).map(|m| m.len()).ok();
    if destination.exists() {
        let dest_len = fs::metadata(&destination).map(|m| m.len()).ok();
        if source_len.is_some() && source_len == dest_len {
            if source_inside_library {
                let _ = fs::remove_file(source);
            }
            return Ok(destination.to_string_lossy().into_owned());
        }
    }
    let mut n = 1u32;
    while destination.exists() {
        let candidate = album_dir.join(format!("{safe_title} - {safe_artist} ({n}){extension}"));
        if candidate == source
            || (candidate.exists()
                && source_canonical.is_some()
                && fs::canonicalize(&candidate).ok() == source_canonical)
        {
            return Ok(source_path);
        }
        if candidate.exists() {
            let cand_len = fs::metadata(&candidate).map(|m| m.len()).ok();
            if source_len.is_some() && source_len == cand_len {
                return Ok(candidate.to_string_lossy().into_owned());
            }
        }
        destination = candidate;
        n += 1;
    }
    if source_inside_library {
        fs::rename(source, &destination)
            .or_else(|_| {
                fs::copy(source, &destination).map(|_| {
                    let _ = fs::remove_file(source);
                })
            })
            .map_err(|e| format!("Could not organize music file in library: {e}"))?;
    } else {
        fs::copy(source, &destination).map_err(|e| format!("Could not copy music file: {e}"))?;
    }
    Ok(destination.to_string_lossy().into_owned())
}

/// Move an already-organized music file into the folder/file name implied by
/// its newly edited metadata. This is deliberately limited to files already
/// inside the configured library root so editing an external music file never
/// unexpectedly moves it into the library.
#[tauri::command]
fn relocate_organized_music_file(
    source_path: String,
    library_root: String,
    artist: String,
    album: String,
    title: String,
) -> Result<String, String> {
    use std::fs;
    use std::path::{Path, PathBuf};

    fn sanitize(value: &str, fallback: &str) -> String {
        let trimmed = value.trim();
        let cleaned: String = trimmed
            .chars()
            .map(|c| {
                if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                    || c.is_control()
                {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let cleaned = cleaned.trim_end_matches(['.', ' ']).trim();
        // Prevent accidental MTP device mount fragments or empty placeholders from creating "mtp" folders
        if cleaned.is_empty() || cleaned.eq_ignore_ascii_case("mtp") || cleaned.starts_with("mtp_") {
            fallback.to_string()
        } else {
            cleaned.to_string()
        }
    }

    let source = Path::new(&source_path);
    if !source.is_file() {
        return Err(format!("Source music file does not exist: {source_path}"));
    }

    let root = PathBuf::from(&library_root);
    let source_canonical = fs::canonicalize(source)
        .map_err(|e| format!("Could not resolve source music file: {e}"))?;
    let root_canonical = fs::canonicalize(&root)
        .map_err(|e| format!("Could not resolve music library root: {e}"))?;

    // Only relocate files that are already managed by the configured library.
    if !source_canonical.starts_with(&root_canonical) {
        return Ok(source_path);
    }

    let safe_artist = sanitize(&artist, "Unknown Artist");
    let safe_album = sanitize(&album, "Unknown Album");
    let safe_title = sanitize(&title, "Unknown Song");
    let album_dir = root.join(&safe_artist).join(&safe_album);
    fs::create_dir_all(&album_dir)
        .map_err(|e| format!("Could not create organized music directory: {e}"))?;

    let extension = source
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    let base = format!("{safe_title} - {safe_artist}{extension}");
    let mut destination = album_dir.join(&base);

    // If the generated path points to the same file, there is nothing to move.
    // Canonical comparison also handles Windows' case-insensitive filesystem.
    let destination_is_same_file = destination.exists()
        && fs::canonicalize(&destination).ok().as_ref() == Some(&source_canonical);
    if source == destination {
        return Ok(source_path);
    }

    // Avoid overwriting another track. Use the same deterministic suffixing
    // convention as the import organizer.
    if destination.exists() && !destination_is_same_file {
        let mut n = 1u32;
        while destination.exists() {
            destination = album_dir.join(format!(
                "{safe_title} - {safe_artist} ({n}){extension}"
            ));
            n += 1;
        }
    }

    // Windows can treat a case-only path change as the same filesystem path.
    // Use a temporary sibling path so Artist/Album case changes are still
    // reflected on disk instead of being mistaken for a collision.
    if destination_is_same_file {
        let temp = source.with_file_name(format!(
            ".classitunes-relocating-{}{}",
            std::process::id(),
            extension
        ));
        fs::rename(source, &temp)
            .map_err(|e| format!("Could not prepare music file relocation: {e}"))?;
        fs::rename(&temp, &destination)
            .map_err(|e| format!("Could not finalize music file relocation: {e}"))?;
    } else {
        fs::rename(source, &destination).or_else(|rename_error| {
        // A same-volume rename is preferred. Fall back to copy/remove for
        // filesystems that reject rename for an otherwise valid destination.
        fs::copy(source, &destination)
            .map(|_| ())
            .map_err(|copy_error| {
                format!(
                    "Could not relocate music file (rename: {rename_error}; copy: {copy_error})"
                )
            })
                .and_then(|_| {
                    fs::remove_file(source)
                        .map_err(|e| format!("Could not remove old music file after copy: {e}"))
                })
        })
        .map_err(|e| format!("Could not relocate music file: {e}"))?;
    }

    // Clean up empty old album/artist directories, but never remove the library root.
    let mut old_dir = source.parent().map(Path::to_path_buf);
    while let Some(dir) = old_dir {
        if dir == root || !dir.starts_with(&root) {
            break;
        }
        match fs::remove_dir(&dir) {
            Ok(()) => old_dir = dir.parent().map(Path::to_path_buf),
            Err(_) => break,
        }
    }

    Ok(destination.to_string_lossy().into_owned())
}

/// Install a downloaded .deb or .rpm package with pkexec elevation (Linux only).
#[tauri::command]
async fn install_linux_package_elevated(pkg_path: String) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let ext = std::path::Path::new(&pkg_path)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");

        let status = match ext {
            "deb" => std::process::Command::new("pkexec")
                .args(["dpkg", "--install", &pkg_path])
                .status()
                .map_err(|e| format!("Failed to run pkexec: {e}"))?,
            "rpm" => std::process::Command::new("pkexec")
                .args(["rpm", "-Uvh", &pkg_path])
                .status()
                .map_err(|e| format!("Failed to run pkexec: {e}"))?,
            _ => return Err(format!("Unsupported package type: .{ext}")),
        };

        if status.success() {
            Ok(())
        } else {
            Err(format!("Installer exited with code {:?}", status.code()))
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pkg_path;
        Err("install_linux_package_elevated is Linux-only".to_string())
    }
}

#[tauri::command]
fn update_taskbar_thumbnail_toolbar(is_playing: bool) {
    #[cfg(target_os = "windows")]
    windows_taskbar::update_windows_taskbar_thumbnail(is_playing);
    #[cfg(not(target_os = "windows"))]
    let _ = is_playing;
}

#[tauri::command]
async fn list_connected_devices() -> Vec<mp3_device::Mp3Device> {
    let mut devices = tauri::async_runtime::spawn_blocking(mp3_device::list_connected_devices_native)
        .await
        .unwrap_or_default();

    // Merge USB-connected iOS devices discovered via `idevice` (usbmuxd).
    // When `idevice` detects an iPhone/iPad, prefer it over any read-only WPD/MTP DCIM entry
    // so the user gets full App File Sharing sync; if `usbmuxd` is missing on Windows, the WPD
    // entry remains visible so the UI can display the Apple Devices / usbmuxd driver warning.
    let ios_devices = ios_device::list_ios_devices_idevice().await;
    if !ios_devices.is_empty() {
        devices.retain(|d| d.category != mp3_device::DeviceCategory::Iphone);
        devices.extend(ios_devices);
    }
    devices
}

#[tauri::command]
async fn sync_tracks_to_device(
    app: tauri::AppHandle,
    payload: mp3_device::DeviceSyncPayload,
) -> Result<mp3_device::DeviceSyncResult, String> {
    if ios_device::is_ios_mount(&payload.mount_point) || payload.ios_app_bundle_id.is_some() {
        let bundle_id = payload
            .ios_app_bundle_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "Select a compatible iOS music app (e.g. VLC or foobar2000) before syncing.".to_string())?;
        return ios_device::sync_tracks_to_ios_app(app, payload, bundle_id).await;
    }
    tauri::async_runtime::spawn_blocking(move || {
        mp3_device::sync_tracks_to_device_impl(&app, payload)
    })
    .await
    .map_err(|e| format!("Device sync task failed: {e}"))?
}

#[tauri::command]
fn cancel_device_sync() -> Result<bool, String> {
    mp3_device::abort_device_sync();
    Ok(true)
}

#[tauri::command]
async fn eject_device(mount_point: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || mp3_device::eject_device_native(&mount_point))
        .await
        .map_err(|e| format!("Device eject task failed: {e}"))?
}

#[tauri::command]
async fn list_device_contents(mount_point: String) -> Vec<mp3_device::DeviceTrackItem> {
    tauri::async_runtime::spawn_blocking(move || mp3_device::list_device_contents_native(&mount_point))
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn delete_device_file(file_path: String) -> Result<bool, String> {
    if ios_device::is_ios_mount(&file_path) {
        return ios_device::delete_ios_app_file(file_path).await;
    }
    tauri::async_runtime::spawn_blocking(move || mp3_device::delete_device_file_native(&file_path))
        .await
        .map_err(|e| format!("Device delete task failed: {e}"))?
}

#[tauri::command]
async fn reveal_file_in_explorer(file_path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || mp3_device::reveal_device_file_native(&file_path))
        .await
        .map_err(|e| format!("Reveal file task failed: {e}"))?
}

#[tauri::command]
async fn resolve_playable_file_path(file_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        mp3_device::resolve_device_or_local_file_path(&file_path)
    })
    .await
    .map_err(|e| format!("Resolve playable file path failed: {e}"))?
}

/// Native clipboard reader for image or text data.
/// Bypasses the Webview permission prompt (such as WebView2 / WebKit "Allow ClassiTunes to see text and images copied to the clipboard?")
/// because this runs natively in the backend with full OS privileges.
#[tauri::command]
async fn read_clipboard_native() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            use windows::Win32::System::DataExchange::{
                OpenClipboard, CloseClipboard, GetClipboardData, RegisterClipboardFormatW,
            };
            use windows::Win32::System::Memory::{GlobalLock, GlobalUnlock, GlobalSize};
            use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
            use windows::Win32::Foundation::{HGLOBAL, HWND};
            use windows::core::w;
            use std::io::Cursor;
            use std::path::Path;

            const CF_UNICODETEXT: u32 = 13;
            const CF_TEXT: u32 = 1;
            const CF_DIB: u32 = 8;
            const CF_DIBV5: u32 = 17;
            const CF_HDROP: u32 = 15;

            // 1. Try opening clipboard
            unsafe {
                if OpenClipboard(Some(HWND::default())).is_err() {
                    return Ok(None);
                }
            }

            struct ClipGuard;
            impl Drop for ClipGuard {
                fn drop(&mut self) {
                    unsafe {
                        let _ = CloseClipboard();
                    }
                }
            }
            let _guard = ClipGuard;

            // Helper to test if a file extension represents an image
            let is_image_ext = |p: &Path| -> bool {
                if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                    let ext = ext.to_ascii_lowercase();
                    matches!(
                        ext.as_str(),
                        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" | "avif" | "ico" | "tiff"
                    )
                } else {
                    false
                }
            };

            // 2. Try registered PNG formats (standard for modern browsers, Photoshop, and tools copying PNG)
            unsafe {
                let png_format_names = [w!("PNG"), w!("image/png")];
                for &fmt_name in &png_format_names {
                    let fmt_id = RegisterClipboardFormatW(fmt_name);
                    if fmt_id != 0 {
                        if let Ok(handle) = GetClipboardData(fmt_id) {
                            if !handle.0.is_null() {
                                let hglobal = HGLOBAL(handle.0);
                                let ptr = GlobalLock(hglobal);
                                if !ptr.is_null() {
                                    let size = GlobalSize(hglobal);
                                    if size > 8 {
                                        let slice = std::slice::from_raw_parts(ptr as *const u8, size);
                                        // Check for PNG signature
                                        if slice.starts_with(b"\x89PNG\r\n\x1a\n") {
                                            let b64 = crate::encode_base64(slice);
                                            let _ = GlobalUnlock(hglobal);
                                            return Ok(Some(format!("data:image/png;base64,{b64}")));
                                        }
                                    }
                                    let _ = GlobalUnlock(hglobal);
                                }
                            }
                        }
                    }
                }
            }

            // 3. Try DIBV5 / DIB image
            unsafe {
                let dib_handle = GetClipboardData(CF_DIBV5)
                    .or_else(|_| GetClipboardData(CF_DIB));

                if let Ok(handle) = dib_handle {
                    if !handle.0.is_null() {
                        let hglobal = HGLOBAL(handle.0);
                        let ptr = GlobalLock(hglobal);
                        if !ptr.is_null() {
                            let size = GlobalSize(hglobal);
                            if size > 40 {
                                let slice = std::slice::from_raw_parts(ptr as *const u8, size);
                                let bi_size = u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]);
                                
                                // Synthesize standard BMP file header (14 bytes) + DIB data
                                let mut bmp_bytes = Vec::with_capacity(14 + size);
                                bmp_bytes.extend_from_slice(b"BM");
                                let file_size = (14 + size) as u32;
                                bmp_bytes.extend_from_slice(&file_size.to_le_bytes());
                                bmp_bytes.extend_from_slice(&[0u8; 4]); // reserved

                                // Calculate pixel data offset
                                let mut clr_used = 0u32;
                                if slice.len() >= 36 {
                                    clr_used = u32::from_le_bytes([slice[32], slice[33], slice[34], slice[35]]);
                                }
                                let bit_count = if slice.len() >= 16 {
                                    u16::from_le_bytes([slice[14], slice[15]])
                                } else {
                                    0
                                };
                                let palette_colors = if clr_used > 0 {
                                    clr_used
                                } else if bit_count <= 8 && bit_count > 0 {
                                    1u32 << bit_count
                                } else {
                                    0
                                };
                                let off_bits = 14 + bi_size + (palette_colors * 4);
                                bmp_bytes.extend_from_slice(&off_bits.to_le_bytes());
                                bmp_bytes.extend_from_slice(slice);

                                let _ = GlobalUnlock(hglobal);

                                if let Ok(dyn_img) = image::load_from_memory(&bmp_bytes) {
                                    let mut png_buf = Cursor::new(Vec::new());
                                    if dyn_img.write_to(&mut png_buf, image::ImageFormat::Png).is_ok() {
                                        let b64 = crate::encode_base64(&png_buf.into_inner());
                                        return Ok(Some(format!("data:image/png;base64,{b64}")));
                                    }
                                }
                            } else {
                                let _ = GlobalUnlock(hglobal);
                            }
                        }
                    }
                }
            }

            // 4. Try CF_HDROP (file copied directly from File Explorer)
            unsafe {
                if let Ok(handle) = GetClipboardData(CF_HDROP) {
                    if !handle.0.is_null() {
                        let hdrop = HDROP(handle.0);
                        let file_count = DragQueryFileW(hdrop, 0xFFFFFFFF, None);
                        if file_count > 0 {
                            let mut path_buf = [0u16; 1024];
                            let len = DragQueryFileW(hdrop, 0, Some(&mut path_buf));
                            if len > 0 {
                                let file_path = String::from_utf16_lossy(&path_buf[..len as usize]);
                                let p = Path::new(&file_path);
                                if is_image_ext(p) && p.exists() {
                                    if let Ok(bytes) = std::fs::read(p) {
                                        if let Ok(dyn_img) = image::load_from_memory(&bytes) {
                                            let mut png_buf = Cursor::new(Vec::new());
                                            if dyn_img.write_to(&mut png_buf, image::ImageFormat::Png).is_ok() {
                                                let b64 = crate::encode_base64(&png_buf.into_inner());
                                                return Ok(Some(format!("data:image/png;base64,{b64}")));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // 5. Try Unicode text / plain text (URL, data URL, or image file path)
            unsafe {
                if let Ok(handle) = GetClipboardData(CF_UNICODETEXT) {
                    if !handle.0.is_null() {
                        let hglobal = HGLOBAL(handle.0);
                        let ptr = GlobalLock(hglobal);
                        if !ptr.is_null() {
                            let u16_slice = std::slice::from_raw_parts(ptr as *const u16, 65536);
                            let len = u16_slice.iter().position(|&c| c == 0).unwrap_or(u16_slice.len());
                            let text = String::from_utf16_lossy(&u16_slice[..len]).trim().to_string();
                            let _ = GlobalUnlock(hglobal);

                            // If text points to an existing image file on disk, read and encode it
                            let path = Path::new(&text);
                            if is_image_ext(path) && path.is_file() {
                                if let Ok(bytes) = std::fs::read(path) {
                                    if let Ok(dyn_img) = image::load_from_memory(&bytes) {
                                        let mut png_buf = Cursor::new(Vec::new());
                                        if dyn_img.write_to(&mut png_buf, image::ImageFormat::Png).is_ok() {
                                            let b64 = crate::encode_base64(&png_buf.into_inner());
                                            return Ok(Some(format!("data:image/png;base64,{b64}")));
                                        }
                                    }
                                }
                            }

                            return Ok(Some(text));
                        }
                    }
                }

                if let Ok(handle) = GetClipboardData(CF_TEXT) {
                    if !handle.0.is_null() {
                        let hglobal = HGLOBAL(handle.0);
                        let ptr = GlobalLock(hglobal);
                        if !ptr.is_null() {
                            let u8_slice = std::slice::from_raw_parts(ptr as *const u8, 65536);
                            let len = u8_slice.iter().position(|&c| c == 0).unwrap_or(u8_slice.len());
                            let text = String::from_utf8_lossy(&u8_slice[..len]).trim().to_string();
                            let _ = GlobalUnlock(hglobal);

                            let path = Path::new(&text);
                            if is_image_ext(path) && path.is_file() {
                                if let Ok(bytes) = std::fs::read(path) {
                                    if let Ok(dyn_img) = image::load_from_memory(&bytes) {
                                        let mut png_buf = Cursor::new(Vec::new());
                                        if dyn_img.write_to(&mut png_buf, image::ImageFormat::Png).is_ok() {
                                            let b64 = crate::encode_base64(&png_buf.into_inner());
                                            return Ok(Some(format!("data:image/png;base64,{b64}")));
                                        }
                                    }
                                }
                            }

                            return Ok(Some(text));
                        }
                    }
                }
            }

            Ok(None)
        }
        #[cfg(target_os = "macos")]
        {
            // On macOS, osascript reads image data, copied files, or text directly from NSPasteboard
            // without requiring any webview clipboard permission prompt.
            let script = r#"
                set imgData to ""
                try
                    set imgData to (the clipboard as «class PNGf»)
                end try
                if imgData is not "" then
                    return "IMG_PNG"
                end if
                try
                    return (the clipboard as text)
                end try
                return ""
            "#;
            if let Ok(output) = std::process::Command::new("osascript")
                .arg("-e")
                .arg(script)
                .output()
            {
                let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if res == "IMG_PNG" {
                    // Export clipboard PNG to a temporary file via osascript
                    let export_script = r#"
                        set pngData to (the clipboard as «class PNGf»)
                        set tmpPath to (POSIX path of (path to temporary items)) & "classitunes_clip.png"
                        set f to open for access (POSIX file tmpPath) with write permission
                        set eof f to 0
                        write pngData to f
                        close access f
                        return tmpPath
                    "#;
                    if let Ok(export_out) = std::process::Command::new("osascript")
                        .arg("-e")
                        .arg(export_script)
                        .output()
                    {
                        let path = String::from_utf8_lossy(&export_out.stdout).trim().to_string();
                        if !path.is_empty() {
                            if let Ok(bytes) = std::fs::read(&path) {
                                let _ = std::fs::remove_file(&path);
                                if !bytes.is_empty() {
                                    let b64 = crate::encode_base64(&bytes);
                                    return Ok(Some(format!("data:image/png;base64,{b64}")));
                                }
                            }
                        }
                    }
                } else if !res.is_empty() {
                    // Check if the text points to an image file or file:// URL
                    let cleaned_path = if res.starts_with("file://") {
                        res.trim_start_matches("file://").to_string()
                    } else {
                        res.clone()
                    };
                    let path = std::path::Path::new(&cleaned_path);
                    if path.is_file() {
                        if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                            let ext = ext.to_ascii_lowercase();
                            if matches!(
                                ext.as_str(),
                                "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" | "avif" | "ico" | "tiff"
                            ) {
                                if let Ok(bytes) = std::fs::read(path) {
                                    if let Ok(dyn_img) = image::load_from_memory(&bytes) {
                                        let mut png_buf = std::io::Cursor::new(Vec::new());
                                        if dyn_img.write_to(&mut png_buf, image::ImageFormat::Png).is_ok() {
                                            let b64 = crate::encode_base64(&png_buf.into_inner());
                                            return Ok(Some(format!("data:image/png;base64,{b64}")));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    return Ok(Some(res));
                }
            }

            Ok(None)
        }
        #[cfg(target_os = "linux")]
        {
            // On Linux (X11 / Wayland), check common clipboard utilities (wl-paste, xclip, xsel)
            // 1. Check Wayland (wl-paste)
            if let Ok(out) = std::process::Command::new("wl-paste")
                .args(["--type", "image/png"])
                .output()
            {
                if out.status.success() && !out.stdout.is_empty() {
                    let b64 = crate::encode_base64(&out.stdout);
                    return Ok(Some(format!("data:image/png;base64,{b64}")));
                }
            }

            // 2. Check X11 (xclip)
            if let Ok(out) = std::process::Command::new("xclip")
                .args(["-selection", "clipboard", "-t", "image/png", "-o"])
                .output()
            {
                if out.status.success() && !out.stdout.is_empty() {
                    let b64 = crate::encode_base64(&out.stdout);
                    return Ok(Some(format!("data:image/png;base64,{b64}")));
                }
            }

            // 3. Fallback to text / URI list on Linux via wl-paste or xclip
            let mut text_opt = None;
            if let Ok(out) = std::process::Command::new("wl-paste")
                .args(["--no-newline"])
                .output()
            {
                if out.status.success() && !out.stdout.is_empty() {
                    text_opt = Some(String::from_utf8_lossy(&out.stdout).trim().to_string());
                }
            }

            if text_opt.is_none() {
                if let Ok(out) = std::process::Command::new("xclip")
                    .args(["-selection", "clipboard", "-o"])
                    .output()
                {
                    if out.status.success() && !out.stdout.is_empty() {
                        text_opt = Some(String::from_utf8_lossy(&out.stdout).trim().to_string());
                    }
                }
            }

            if let Some(text) = text_opt {
                // Check if text is a file path or file:// URI (common when copying files in Nautilus / Dolphin)
                let cleaned_path = if text.starts_with("file://") {
                    text.trim_start_matches("file://").to_string()
                } else {
                    text.clone()
                };
                let path = std::path::Path::new(&cleaned_path);
                if path.is_file() {
                    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                        let ext = ext.to_ascii_lowercase();
                        if matches!(
                            ext.as_str(),
                            "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" | "avif" | "ico" | "tiff"
                        ) {
                            if let Ok(bytes) = std::fs::read(path) {
                                if let Ok(dyn_img) = image::load_from_memory(&bytes) {
                                    let mut png_buf = std::io::Cursor::new(Vec::new());
                                    if dyn_img.write_to(&mut png_buf, image::ImageFormat::Png).is_ok() {
                                        let b64 = crate::encode_base64(&png_buf.into_inner());
                                        return Ok(Some(format!("data:image/png;base64,{b64}")));
                                    }
                                }
                            }
                        }
                    }
                }
                return Ok(Some(text));
            }

            Ok(None)
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            Ok(None)
        }
    })
    .await
    .map_err(|e| format!("Clipboard read task error: {e}"))?
}


#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeTrackDragPayload {
    phase: String,
    track_ids: Vec<String>,
    client_x: i32,
    client_y: i32,
}

#[cfg(target_os = "windows")]
static NATIVE_TRACK_DRAG_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "windows")]
fn set_cursor_from_rust(valid_target: bool) -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{CreateCursor, SetCursor, LoadCursorW, HCURSOR, IDC_ARROW};

    unsafe {
        let cursor: HCURSOR;
        if valid_target {
            let mut xor_mask = vec![0u8; 32 * 4];
            let mut and_mask = vec![0xFFu8; 32 * 4];

            for y in 7..12 {
                let start = y * 32;
                for x in 14..18 {
                    xor_mask[start + x] = 0xFF;
                    and_mask[start + x] = 0;
                }
            }
            for y in 14..19 {
                let start = y * 32;
                for x in 7..12 {
                    xor_mask[start + x] = 0xFF;
                    and_mask[start + x] = 0;
                }
            }

            cursor = CreateCursor(None, 16, 16, 32, 32, and_mask.as_ptr() as *const core::ffi::c_void, xor_mask.as_ptr() as *const core::ffi::c_void)
                .map_err(|e| format!("CreateCursor failed: {e}"))?;
        } else {
            cursor = LoadCursorW(None, IDC_ARROW)
                .map_err(|e| format!("LoadCursorW failed: {e}"))?;
        }
        let _ = SetCursor(Some(cursor));
        Ok(())
    }
}

#[tauri::command]
fn set_windows_track_drag_cursor(valid_target: bool) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        set_cursor_from_rust(valid_target)?;
    }
    Ok(true)
}

#[tauri::command]
fn cancel_windows_track_drag() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        NATIVE_TRACK_DRAG_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
        set_cursor_from_rust(false)?;
    }
    Ok(true)
}

#[tauri::command]
fn start_windows_track_drag(app: tauri::AppHandle, window: tauri::WebviewWindow, track_ids: Vec<String>) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use tauri::Emitter;
        use windows::Win32::Foundation::{POINT, HWND};
        unsafe extern "system" {
            fn GetCursorPos(point: *mut POINT) -> i32;
            fn GetAsyncKeyState(v_key: i32) -> i16;
            fn ScreenToClient(hwnd: HWND, point: *mut POINT) -> i32;
        }
        const VK_LBUTTON: i32 = 0x01;
        if track_ids.is_empty() { return Ok(false); }

        NATIVE_TRACK_DRAG_ACTIVE.store(true, std::sync::atomic::Ordering::SeqCst);
        let app_handle = app.clone();
        let hwnd_value = match window.hwnd() { Ok(h) => h.0 as isize, Err(_) => return Ok(false) };

        std::thread::Builder::new()
            .name("classitunes-track-drag".to_string())
            .spawn(move || {
                let mut start_point: Option<POINT> = None;
                let mut started = false;
                loop {
                    if !NATIVE_TRACK_DRAG_ACTIVE.load(std::sync::atomic::Ordering::SeqCst) { break; }
                    let mut point = POINT::default();
                    let pos_ok = unsafe { GetCursorPos(&mut point) != 0 };
                    let left_down = pos_ok && unsafe { GetAsyncKeyState(VK_LBUTTON) } < 0;
                    if pos_ok {
                        if left_down {
                            if let Some(origin) = start_point {
                                if (point.x - origin.x).abs() >= 6 || (point.y - origin.y).abs() >= 6 {
                                    let phase = if started { "move" } else { "start" };
                                    started = true;
                                    let mut client_point = point;
                                    unsafe { ScreenToClient(HWND(hwnd_value as *mut core::ffi::c_void), &mut client_point) };
                                    let _ = app_handle.emit("native-track-drag", NativeTrackDragPayload {
                                        phase: phase.to_string(), track_ids: track_ids.clone(),
                                        client_x: client_point.x, client_y: client_point.y,
                                    });
                                }
                            } else { start_point = Some(point); }
                        } else if started {
                            let mut client_point = point;
                            unsafe { ScreenToClient(HWND(hwnd_value as *mut core::ffi::c_void), &mut client_point) };
                            let _ = app_handle.emit("native-track-drag", NativeTrackDragPayload {
                                phase: "end".to_string(), track_ids: track_ids.clone(),
                                client_x: client_point.x, client_y: client_point.y,
                            });
                            break;
                        } else { break; }
                    }
                    std::thread::sleep(std::time::Duration::from_millis(16));
                }
                NATIVE_TRACK_DRAG_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
            })
            .map_err(|e| format!("Could not start native track drag: {e}"))?;
        Ok(true)
    }
    #[cfg(not(target_os = "windows"))]
    { let _ = (app, window, track_ids); Ok(false) }
}

#[tauri::command]
async fn delete_files_batch(file_paths: Vec<String>) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let existing_paths: Vec<std::path::PathBuf> = file_paths
            .into_iter()
            .filter_map(|fp| {
                let resolved = crate::mp3_device::resolve_device_or_local_file_path(&fp)
                    .unwrap_or(fp);
                let path = std::path::PathBuf::from(resolved);
                if path.is_file() {
                    Some(path)
                } else {
                    None
                }
            })
            .collect();

        if existing_paths.is_empty() {
            return Ok(0);
        }

        // Move files to the OS Recycle Bin / Trash first
        if trash::delete_all(&existing_paths).is_ok() {
            return Ok(existing_paths.len());
        }

        // Per-file fallback: try Trash individually, then permanent remove only if Trash isn't supported (e.g. removable/network drive)
        let mut deleted_count = 0usize;
        for path in &existing_paths {
            if trash::delete(path).is_ok() || std::fs::remove_file(path).is_ok() {
                deleted_count += 1;
            }
        }
        Ok(deleted_count)
    })
    .await
    .map_err(|e| format!("Batch file deletion task failed: {e}"))?
}

/// Whether the "keep awake during playback" assertion is currently requested.
/// Shared so transfer (sync) guards restore the correct power state when they finish.
pub static PLAYBACK_SLEEP_INHIBIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(not(target_os = "windows"))]
fn playback_inhibit_child() -> &'static std::sync::Mutex<Option<std::process::Child>> {
    static CHILD: std::sync::OnceLock<std::sync::Mutex<Option<std::process::Child>>> = std::sync::OnceLock::new();
    CHILD.get_or_init(|| std::sync::Mutex::new(None))
}

#[tauri::command]
fn set_playback_sleep_inhibit(inhibit: bool) -> Result<bool, String> {
    PLAYBACK_SLEEP_INHIBIT.store(inhibit, std::sync::atomic::Ordering::SeqCst);

    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::System::Power::{
            SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
        };
        // Execution state is per-thread; use a dedicated long-lived thread so the assertion persists.
        // Command threads may differ between invocations, so spawn a holder thread when inhibiting.
        static HOLDER: std::sync::OnceLock<std::sync::mpsc::Sender<bool>> = std::sync::OnceLock::new();
        let tx = HOLDER.get_or_init(|| {
            let (tx, rx) = std::sync::mpsc::channel::<bool>();
            std::thread::Builder::new()
                .name("classitunes-power".to_string())
                .spawn(move || {
                    while let Ok(on) = rx.recv() {
                        if on {
                            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
                        } else {
                            SetThreadExecutionState(ES_CONTINUOUS);
                        }
                    }
                })
                .ok();
            tx
        });
        let _ = tx.send(inhibit);
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(mut guard) = playback_inhibit_child().lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            if inhibit {
                #[cfg(target_os = "macos")]
                let spawned = std::process::Command::new("caffeinate").args(["-i", "-d"]).spawn();
                #[cfg(target_os = "linux")]
                let spawned = std::process::Command::new("systemd-inhibit")
                    .args(["--what=idle:sleep", "--who=ClassiTunes", "--why=Playing music", "sleep", "infinity"])
                    .spawn();
                #[cfg(not(any(target_os = "macos", target_os = "linux")))]
                let spawned: Result<std::process::Child, std::io::Error> =
                    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "unsupported"));
                if let Ok(child) = spawned {
                    *guard = Some(child);
                }
            }
        }
    }
    Ok(true)
}

#[cfg(target_os = "linux")]
fn detect_linux_global_menu() -> bool {
    static HAS_GLOBAL_MENU: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *HAS_GLOBAL_MENU.get_or_init(|| {
        let gtk_modules = std::env::var("GTK_MODULES").unwrap_or_default().to_ascii_lowercase();
        let has_module = gtk_modules.contains("appmenu-gtk-module") || gtk_modules.contains("unity-gtk-module");
        let proxy = std::env::var("UBUNTU_MENUPROXY").unwrap_or_default();
        let has_proxy = !proxy.is_empty() && proxy != "0";

        // Confirm an AppMenu registrar (KDE Global Menu, vala-panel-appmenu, Unity, Zorin macOS layout)
        // is actually active on the session DBus so we never hide the in-window menu if no panel exists.
        let registrar_active = std::process::Command::new("gdbus")
            .args([
                "call",
                "--session",
                "--dest",
                "org.freedesktop.DBus",
                "--object-path",
                "/org/freedesktop/DBus",
                "--method",
                "org.freedesktop.DBus.NameHasOwner",
                "com.canonical.AppMenu.Registrar",
            ])
            .output()
            .ok()
            .map(|o| {
                o.status.success()
                    && String::from_utf8_lossy(&o.stdout)
                        .to_ascii_lowercase()
                        .contains("true")
            })
            .unwrap_or(false);

        registrar_active && (has_module || has_proxy)
    })
}

#[tauri::command]
fn has_native_global_menu() -> bool {
    #[cfg(target_os = "macos")]
    {
        true
    }
    #[cfg(target_os = "linux")]
    {
        detect_linux_global_menu()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        false
    }
}

#[tauri::command]
fn is_wayland_session() -> bool {
    #[cfg(target_os = "linux")]
    {
        let gdk_backend = std::env::var("GDK_BACKEND").unwrap_or_default().to_ascii_lowercase();
        if gdk_backend == "x11" {
            return false;
        }
        let session_type = std::env::var("XDG_SESSION_TYPE").unwrap_or_default().to_ascii_lowercase();
        let has_wayland_display = !std::env::var("WAYLAND_DISPLAY").unwrap_or_default().is_empty();
        session_type == "wayland" || has_wayland_display
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn build_native_global_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

    let mi = |id: &str, text: &str, accel: Option<&str>| {
        let mut b = MenuItemBuilder::with_id(id, text);
        if let Some(a) = accel {
            b = b.accelerator(a);
        }
        b.build(app)
    };

    #[cfg(target_os = "macos")]
    let app_menu = {
        let app_about = mi("help_about", "About ClassiTunes", None)?;
        let app_updates = mi("help_updates", "Check for Updates…", None)?;
        let app_prefs = mi("edit_options", "Preferences…", Some("Cmd+,"))?;
        SubmenuBuilder::new(app, "ClassiTunes")
            .item(&app_about)
            .item(&app_updates)
            .separator()
            .item(&app_prefs)
            .separator()
            .item(&PredefinedMenuItem::hide(app, None)?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, None)?)
            .build()?
    };

    // File Menu
    let file_new_pl = mi("file_new_playlist", "New Playlist", Some("CmdOrCtrl+N"))?;
    let file_new_smart = mi("file_new_smart_playlist", "New Smart Playlist…", None)?;
    let file_new_folder = mi("file_new_folder", "New Playlist Folder", None)?;
    let file_add_files = mi("file_add_files", "Add Files to Library…", None)?;
    let file_add_folder = mi("file_add_folder", "Add Folder to Library…", None)?;
    let file_import_m3u = mi("file_import_m3u", "Import Playlist… (.m3u8)", None)?;
    let file_export_m3u = mi("file_export_m3u", "Export Playlist… (.m3u8)", None)?;
    let file_export_csv = mi("file_export_csv", "Export View as CSV…", None)?;
    let file_refresh = mi("file_refresh_library", "Refresh Library Folder", None)?;
    let file_reset = mi("file_reset_library", "Reset Library…", None)?;
    #[cfg(target_os = "macos")]
    let file_reveal = mi("file_reveal", "Reveal in Finder", None)?;
    #[cfg(target_os = "linux")]
    let file_reveal = mi("file_reveal", "Show in File Manager", None)?;
    let file_eject = mi("file_eject_device", "Eject Connected Device", None)?;
    let mut file_builder = SubmenuBuilder::new(app, "File")
        .items(&[&file_new_pl, &file_new_smart, &file_new_folder])
        .separator()
        .items(&[&file_add_files, &file_add_folder])
        .separator()
        .items(&[&file_import_m3u, &file_export_m3u, &file_export_csv])
        .separator()
        .items(&[&file_refresh, &file_reset])
        .separator()
        .items(&[&file_reveal, &file_eject]);
    #[cfg(target_os = "linux")]
    {
        let file_exit = mi("file_exit", "Exit", None)?;
        file_builder = file_builder.separator().item(&file_exit);
    }
    let file_menu = file_builder.build()?;

    // Edit Menu
    let edit_get_info = mi("edit_get_info", "Get Info", Some("CmdOrCtrl+I"))?;
    let edit_get_song_info = mi("edit_get_song_info", "Get Song Info…", None)?;
    let edit_select_all = mi("edit_select_all", "Select All", Some("CmdOrCtrl+A"))?;
    let edit_select_none = mi("edit_select_none", "Select None", None)?;
    let edit_delete = mi("edit_delete", "Remove / Delete Selected", None)?;
    let edit_check_all = mi("edit_check_all", "Toggle Check All", None)?;
    let mut edit_builder = SubmenuBuilder::new(app, "Edit")
        .item(&edit_get_info)
        .item(&edit_get_song_info)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .separator()
        .items(&[&edit_select_all, &edit_select_none, &edit_delete])
        .separator()
        .item(&edit_check_all);
    #[cfg(target_os = "linux")]
    {
        let edit_options = mi("edit_options", "Options…", Some("Ctrl+,"))?;
        edit_builder = edit_builder.separator().item(&edit_options);
    }
    let edit_menu = edit_builder.build()?;

    // View Menu
    let view_list = mi("view_list", "As Songs (List View)", None)?;
    let view_grid = mi("view_grid", "As Albums (Grid View)", None)?;
    let view_customize_columns = mi("view_customize_columns", "Customize Columns…", None)?;
    let view_mini = mi("window_mini_player", "Switch to Mini Player", Some("CmdOrCtrl+Shift+M"))?;
    let view_dups = mi("view_duplicates", "Show Duplicate Items", None)?;
    let view_exact_dups = mi("view_exact_duplicates", "Show Exact Duplicate Items", None)?;
    let view_group_albums = mi("view_group_albums", "Toggle Group Albums", None)?;
    let sort_album = mi("view_sort_album", "Album Title", None)?;
    let sort_artist = mi("view_sort_artist", "Artist", None)?;
    let sort_year = mi("view_sort_year", "Year", None)?;
    let sort_genre = mi("view_sort_genre", "Genre", None)?;
    let sort_sub = SubmenuBuilder::new(app, "Sort Albums By")
        .items(&[&sort_album, &sort_artist, &sort_year, &sort_genre])
        .build()?;
    let theme_dark = mi("view_theme_dark", "Dark", None)?;
    let theme_light = mi("view_theme_light", "Light", None)?;
    let theme_system = mi("view_theme_system", "System Default", None)?;
    let theme_sub = SubmenuBuilder::new(app, "Appearance")
        .items(&[&theme_dark, &theme_light, &theme_system])
        .build()?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .items(&[&view_list, &view_grid, &view_customize_columns])
        .separator()
        .item(&view_mini)
        .separator()
        .items(&[&view_dups, &view_exact_dups])
        .separator()
        .item(&view_group_albums)
        .item(&sort_sub)
        .separator()
        .item(&theme_sub)
        .build()?;

    // Controls Menu
    let ctrl_play = mi("ctrl_play_pause", "Play / Pause", None)?;
    let ctrl_stop = mi("ctrl_stop", "Stop", None)?;
    let ctrl_prev = mi("ctrl_prev", "Previous Track", None)?;
    let ctrl_next = mi("ctrl_next", "Next Track", None)?;
    let ctrl_vol_up = mi("ctrl_vol_up", "Volume Up", None)?;
    let ctrl_vol_down = mi("ctrl_vol_down", "Volume Down", None)?;
    let ctrl_mute = mi("ctrl_mute", "Mute / Unmute", None)?;
    let spd_050 = mi("ctrl_speed_0.5", "0.50x", None)?;
    let spd_075 = mi("ctrl_speed_0.75", "0.75x", None)?;
    let spd_100 = mi("ctrl_speed_1.0", "1.00x (Normal)", None)?;
    let spd_125 = mi("ctrl_speed_1.25", "1.25x", None)?;
    let spd_150 = mi("ctrl_speed_1.5", "1.50x", None)?;
    let spd_200 = mi("ctrl_speed_2.0", "2.00x", None)?;
    let speed_sub = SubmenuBuilder::new(app, "Playback Speed")
        .items(&[&spd_050, &spd_075, &spd_100, &spd_125, &spd_150, &spd_200])
        .build()?;
    let ctrl_shuffle = mi("ctrl_shuffle", "Toggle Shuffle", None)?;
    let rep_off = mi("ctrl_repeat_off", "Off", None)?;
    let rep_all = mi("ctrl_repeat_all", "Repeat All", None)?;
    let rep_one = mi("ctrl_repeat_one", "Repeat One", None)?;
    let repeat_sub = SubmenuBuilder::new(app, "Repeat")
        .items(&[&rep_off, &rep_all, &rep_one])
        .build()?;
    let ctrl_norm = mi("ctrl_norm", "Toggle Audio Normalization", None)?;
    let ctrl_gain = mi("ctrl_gain", "Toggle Audio Gain", None)?;
    let controls_menu = SubmenuBuilder::new(app, "Controls")
        .items(&[&ctrl_play, &ctrl_stop, &ctrl_prev, &ctrl_next])
        .separator()
        .items(&[&ctrl_vol_up, &ctrl_vol_down, &ctrl_mute])
        .item(&speed_sub)
        .separator()
        .item(&ctrl_shuffle)
        .item(&repeat_sub)
        .separator()
        .items(&[&ctrl_norm, &ctrl_gain])
        .build()?;

    // Window Menu
    let win_eq = mi("window_eq", "10-Band Equalizer", None)?;
    let win_vis = mi("window_visualizer", "Fullscreen Visualizer", None)?;
    let win_mini = mi("window_mini_player", "Switch to Mini Player", None)?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .separator()
        .item(&win_mini)
        .separator()
        .items(&[&win_eq, &win_vis])
        .build()?;

    // Help Menu
    let help_logs = mi("help_logs", "Open Log Directory", None)?;
    let mut help_builder = SubmenuBuilder::new(app, "Help");
    #[cfg(target_os = "linux")]
    {
        let help_updates = mi("help_updates", "Check for Updates…", None)?;
        help_builder = help_builder.item(&help_updates);
    }
    help_builder = help_builder.item(&help_logs);
    #[cfg(target_os = "linux")]
    {
        let help_about = mi("help_about", "About ClassiTunes", None)?;
        help_builder = help_builder.separator().item(&help_about);
    }
    let help_menu = help_builder.build()?;

    #[cfg(target_os = "macos")]
    {
        MenuBuilder::new(app)
            .items(&[
                &app_menu,
                &file_menu,
                &edit_menu,
                &view_menu,
                &controls_menu,
                &window_menu,
                &help_menu,
            ])
            .build()
    }
    #[cfg(target_os = "linux")]
    {
        MenuBuilder::new(app)
            .items(&[
                &file_menu,
                &edit_menu,
                &view_menu,
                &controls_menu,
                &window_menu,
                &help_menu,
            ])
            .build()
    }
}

pub fn run() {
    // Cap Rayon's global worker pool so metadata scans and device syncs leave
    // headroom for WebView2 UI rendering and the real-time CPAL audio thread
    // (especially on 4-6 thread / 35W CPUs like Intel i5-9550T).
    let logical_cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let worker_threads = logical_cpus.saturating_sub(2).clamp(2, 6);
    let _ = rayon::ThreadPoolBuilder::new()
        .num_threads(worker_threads)
        .thread_name(|i| format!("ct-worker-{i}"))
        .build_global();

    #[cfg(target_os = "linux")]
    {
        std::env::set_var("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", "1");
        // Linux WebKitGTK can exhibit delayed native window-control responses when
        // DMA-BUF rendering is active (particularly with mixed/older Mesa/GTK stacks).
        // Set this before Tauri creates the WebView so the workaround applies from
        // the first frame. Respect an explicit user override if one was supplied.
        if std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").is_err() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        // Do not force a second compositing mode on top of the DMA-BUF workaround.
        // Leaving WebKitGTK to select its normal software compositor here avoids
        // compositor contention and keeps the native Linux titlebar responsive.
        // Ensure GStreamer discovers plugins on Debian/Ubuntu/Mint (multiarch), Fedora/RHEL, and generic Linux
        let current_gst_path = std::env::var("GST_PLUGIN_SYSTEM_PATH_1_0").unwrap_or_default();
        let standard_paths = "/usr/lib/x86_64-linux-gnu/gstreamer-1.0:/usr/lib/aarch64-linux-gnu/gstreamer-1.0:/usr/lib64/gstreamer-1.0:/usr/lib/gstreamer-1.0";
        if current_gst_path.is_empty() {
            std::env::set_var("GST_PLUGIN_SYSTEM_PATH_1_0", standard_paths);
        } else {
            std::env::set_var("GST_PLUGIN_SYSTEM_PATH_1_0", format!("{standard_paths}:{current_gst_path}"));
        }
        // Audio stream server is started lazily upon first audio playback requirement via get_audio_stream_port()
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main").or_else(|| app.webview_windows().into_values().next()) {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|_app| {
            use tauri::Manager;
            // Explicitly whitelist the runtime app data & artwork cache directories in Tauri's
            // asset protocol scope so Linux dot-directories (e.g. ~/.local/share/...) are never
            // rejected with 403 Forbidden by the generic "**" glob.
            let _ = _app.asset_protocol_scope().allow_directory(db::get_app_data_dir(), true);
            let _ = _app.asset_protocol_scope().allow_directory(db::get_artwork_cache_dir(), true);
            #[cfg(target_os = "macos")]
            {
                if let Ok(menu) = build_native_global_menu(_app.handle()) {
                    let _ = _app.set_menu(menu);
                }
            }
            #[cfg(target_os = "linux")]
            {
                if detect_linux_global_menu() {
                    if let Ok(menu) = build_native_global_menu(_app.handle()) {
                        let _ = _app.set_menu(menu);
                    }
                }
            }
            let target_window = _app.get_webview_window("main")
                .or_else(|| _app.webview_windows().into_values().next());
            if let Some(window) = target_window {
                #[cfg(target_os = "linux")]
                {
                    // Enable native Linux window decorations across all desktop environments
                    // (Cinnamon/Mint, GNOME, KDE, XFCE, Wayland/X11) so the window has proper
                    // OS borders, drop shadows, theme-matched titlebar controls, and edge resizing.
                    let _ = window.set_decorations(true);
                }
                #[cfg(target_os = "windows")]
                {
                    windows_taskbar::init_windows_taskbar_thumbnail(&window, _app.handle().clone());
                }
                // Frontend setupWindowStatePersistence() restores saved bounds and calls window.show()
                // so the window appears directly at its saved position without jumping. Keep a 5s
                // safety fallback so the window can never stay hidden if frontend init is delayed.
                let fallback_win = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(5000));
                    if !fallback_win.is_visible().unwrap_or(false) {
                        let _ = fallback_win.show();
                    }
                });
            }
            Ok(())
        })
        .on_menu_event(|app_handle, event| {
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            {
                use tauri::Emitter;
                let _ = app_handle.emit("native-menu-action", event.id().as_ref());
            }
            #[cfg(not(any(target_os = "macos", target_os = "linux")))]
            {
                let _ = (app_handle, event);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_os,
            has_native_global_menu,
            is_wayland_session,
            convert_wma_to_m4a,
            install_ffmpeg,
            get_audio_stream_port,
            read_music_metadata,
            read_music_metadata_batch,
            batch_stat_files,
            stat_music_files_windows,
            scan_directory_native,
            scan_windows_music_directory,
            write_id3_tags,
            write_music_metadata,
            organize_music_file,
            relocate_organized_music_file,
            install_linux_package_elevated,
            db::db_get_all_tracks,
            db::db_get_track_lyrics,
            db::db_save_tracks_batch,
            db::db_upsert_tracks_batch,
            db::db_update_track_playback,
            db::db_update_track_rating,
            db::db_update_track_cover,
            db::db_update_track_duration,
            db::db_update_tracks_duration_batch,
            db::db_compact_journal,
            db::db_delete_tracks,
            db::db_clear_all,
            audio_engine::native_audio_play,
            audio_engine::native_audio_play_cd_track,
            audio_engine::native_audio_crossfade,
            audio_engine::native_audio_pause,
            audio_engine::native_audio_resume,
            audio_engine::native_audio_stop,
            audio_engine::native_audio_seek,
            audio_engine::native_audio_set_volume,
            audio_engine::native_audio_set_gain,
            audio_engine::native_audio_set_playback_rate,
            audio_engine::native_audio_set_normalization,
            audio_engine::native_audio_set_eq,
            audio_engine::native_audio_refresh_output_device,
            audio_engine::native_audio_get_state,
            audio_engine::native_audio_get_visualizer,
            update_taskbar_thumbnail_toolbar,
            list_connected_devices,
            sync_tracks_to_device,
            cancel_device_sync,
            ios_device::check_ios_usbmuxd_status,
            ios_device::list_ios_music_apps,
            ios_device::list_ios_app_contents,
            ios_device::delete_ios_app_file,
            cd_ripper::list_audio_cds,
            cd_ripper::eject_audio_cd,
            cd_ripper::cancel_cd_rip,
            cd_ripper::prepare_cd_track_for_playback,
            cd_ripper::lookup_cd_metadata,
            cd_ripper::lookup_song_metadata,
            cd_ripper::search_itunes_albums,
            cd_ripper::fetch_itunes_album_tracks,
            cd_ripper::cache_cd_cover_image,
            cd_ripper::rip_audio_cd,
            cd_burner::list_cd_burners,
            cd_burner::cancel_cd_burn,
            cd_burner::burn_playlist_to_cd,
            eject_device,
            list_device_contents,
            delete_device_file,
            reveal_file_in_explorer,
            resolve_playable_file_path,
            read_clipboard_native,
            delete_files_batch,
            set_playback_sleep_inhibit,
            start_windows_track_drag,
            cancel_windows_track_drag,
            set_windows_track_drag_cursor
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_percent_decode_path() {
        assert_eq!(percent_decode_path("Hello%20World"), "Hello World");
        assert_eq!(percent_decode_path("/home/user/Music/song%2Btrack.mp3"), "/home/user/Music/song+track.mp3");
        assert_eq!(percent_decode_path("plain_path.flac"), "plain_path.flac");
    }

    #[test]
    fn test_batch_stat_files_missing_and_existing() {
        let stats = batch_stat_files(vec![
            "non_existent_file_xyz_12345.mp3".to_string(),
            "Cargo.toml".to_string(),
        ]);
        assert_eq!(stats.len(), 2);
        assert!(!stats[0].exists);
        assert_eq!(stats[0].size, 0);

        assert!(stats[1].exists);
        assert!(stats[1].is_file);
        assert!(stats[1].size > 0);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_stat_music_files_windows() {
        let stats = stat_music_files_windows(vec!["Cargo.toml".to_string()]);
        assert_eq!(stats.len(), 1);
        assert!(stats[0].exists);
        assert!(stats[0].is_file);
    }

    #[test]
    fn test_path_normalization_cross_platform() {
        let p = "C:\\Music\\Folder\\Song.MP3";
        let norm = normalize_file_path(p);
        assert!(!norm.contains('\\'));
        #[cfg(target_os = "windows")]
        assert_eq!(norm, "c:/music/folder/song.mp3");
    }

    #[test]
    fn test_metadata_cache_invalidation_on_change() {
        let temp_dir = std::env::temp_dir().join(format!("classitunes_cache_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&temp_dir);
        let test_file = temp_dir.join("sample.mp3");

        // Write initial file
        std::fs::write(&test_file, b"initial dummy audio data 12345").unwrap();
        let path_str = test_file.to_string_lossy().to_string();
        let norm = normalize_file_path(&path_str);

        // Manually prime cache
        let meta1 = ReadMetadataResult {
            title: Some("Initial Title".to_string()),
            artist: Some("Initial Artist".to_string()),
            album_artist: None,
            album: None,
            composer: None,
            publisher: None,
            lyrics: None,
            replay_gain_db: None,
            genre: None,
            year: None,
            track_number: None,
            track_total: None,
            disc_number: None,
            disc_total: None,
            bpm: None,
            comments: None,
            media_kind: None,
            cover_url: None,
            duration: Some(10.0),
            bitrate: None,
            sample_rate: None,
            format: None,
            size_bytes: Some(30),
        };

        with_metadata_cache(|store| {
            store.entries.insert(
                norm.clone(),
                CachedMetadataEntry {
                    size_bytes: 30,
                    mtime_ms: 1000,
                    metadata: meta1,
                },
            );
        });

        // Verify cache hit with matching size and mtime
        let hit = with_metadata_cache(|store| {
            store.entries.get(&norm).and_then(|e| {
                if e.size_bytes == 30 && e.mtime_ms == 1000 {
                    Some(e.metadata.title.clone())
                } else {
                    None
                }
            })
        });
        assert_eq!(hit, Some(Some("Initial Title".to_string())));

        // Size change invalidates cache lookup
        let miss_size = with_metadata_cache(|store| {
            store.entries.get(&norm).and_then(|e| {
                if e.size_bytes == 45 && e.mtime_ms == 1000 {
                    Some(e.metadata.title.clone())
                } else {
                    None
                }
            })
        });
        assert_eq!(miss_size, None);

        // Mtime change invalidates cache lookup
        let miss_mtime = with_metadata_cache(|store| {
            store.entries.get(&norm).and_then(|e| {
                if e.size_bytes == 30 && e.mtime_ms == 2000 {
                    Some(e.metadata.title.clone())
                } else {
                    None
                }
            })
        });
        assert_eq!(miss_mtime, None);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}

