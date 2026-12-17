use crate::{artifacts, config::Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr,
};
use windows_sys::Win32::{
    Foundation::HWND,
    Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    },
    Storage::FileSystem::{
        GetDriveTypeW, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
    },
    UI::{
        Controls::Dialogs::{
            CommDlgExtendedError, GetOpenFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST,
            OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST, OPENFILENAMEW,
        },
        WindowsAndMessaging::{DestroyIcon, DrawIconEx, PrivateExtractIconsW, DI_NORMAL, HICON},
    },
};

const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
const ICON_SIZE: i32 = 64;
const PIXEL_BYTES: usize = (ICON_SIZE * ICON_SIZE * 4) as usize;

fn local_file_path(path: &Path) -> Result<()> {
    let mut parts = path.components();
    let drive = match parts.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
            _ => return Err("请选择本机文件的绝对路径".into()),
        },
        _ => return Err("请选择本机文件的绝对路径".into()),
    };
    if parts.next() != Some(Component::RootDir)
        || parts.any(|part| match part {
            Component::Normal(name) => name.to_string_lossy().contains([':', '\0']),
            _ => true,
        })
    {
        return Err("请选择本机文件的绝对路径".into());
    }
    // DRIVE_REMOTE = 4.
    let root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    if unsafe { GetDriveTypeW(root.as_ptr()) } == 4 {
        return Err("请选择本机文件，头像不支持网络驱动器".into());
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum AvatarFormat {
    Png,
    Jpeg,
    Webp,
    Ico,
}

impl AvatarFormat {
    fn from_path(path: &Path) -> Result<Self> {
        match path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("png") => Ok(Self::Png),
            Some("jpg" | "jpeg") => Ok(Self::Jpeg),
            Some("webp") => Ok(Self::Webp),
            Some("ico") => Ok(Self::Ico),
            _ => Err("头像须为 PNG、JPG、WebP 或 ICO 图片".into()),
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
            Self::Webp => "webp",
            Self::Ico => "ico",
        }
    }

    fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Ico => "image/x-icon",
        }
    }

    fn matches(self, bytes: &[u8]) -> bool {
        match self {
            Self::Png => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            Self::Jpeg => bytes.starts_with(b"\xff\xd8\xff"),
            Self::Webp => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
            Self::Ico => {
                bytes.starts_with(b"\0\0\x01\0") && bytes.get(4..6).is_some_and(|n| n != [0, 0])
            }
        }
    }
}

fn read_image(file: File, format: AvatarFormat) -> Result<Vec<u8>> {
    let info = file.metadata().map_err(|err| err.to_string())?;
    if !info.is_file() {
        return Err("头像路径须指向普通文件".into());
    }
    if info.len() > MAX_AVATAR_BYTES as u64 {
        return Err("头像不能超过 2 MB".into());
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    file.take((MAX_AVATAR_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if bytes.len() > MAX_AVATAR_BYTES {
        return Err("头像不能超过 2 MB".into());
    }
    if !format.matches(&bytes) {
        return Err("头像内容与扩展名不匹配".into());
    }
    Ok(bytes)
}

fn icon_directory(config: &Path, create: bool) -> Result<(PathBuf, File)> {
    let config = config.canonicalize().map_err(|err| err.to_string())?;
    let root = config.join("icons");
    local_file_path(&root)?;
    if create {
        match fs::create_dir(&root) {
            Ok(()) => (),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => (),
            Err(err) => return Err(err.to_string()),
        }
    }
    // Hold the directory open without delete sharing while using its verified path.
    let directory = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(&root)
        .map_err(|err| err.to_string())?;
    if artifacts::final_path(&directory)? != root
        || !directory.metadata().is_ok_and(|metadata| metadata.is_dir())
    {
        return Err("头像目录必须位于配置目录内".into());
    }
    Ok((root, directory))
}

pub fn read(config: &Path, path: &Path) -> Result<String> {
    let format = AvatarFormat::from_path(path)?;
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .ok_or("无效的头像扩展名")?;
    let (root, _directory) = icon_directory(config, false)?;
    let bytes = read_image(artifacts::open_artifact_in(&root, path, extension)?, format)?;
    Ok(format!(
        "data:{};base64,{}",
        format.mime(),
        STANDARD.encode(bytes)
    ))
}

fn safe_stem(id: &str) -> String {
    let stem: String = id
        .chars()
        .take(64)
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "" | "CON" | "PRN" | "AUX" | "NUL")
        || ((upper.starts_with("COM") || upper.starts_with("LPT"))
            && matches!(
                &upper[3..],
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            ))
    {
        return format!("step_{stem}");
    }
    stem
}

fn cache_file(config: &Path, id: &str, format: AvatarFormat, bytes: &[u8]) -> Result<String> {
    let (root, _directory) = icon_directory(config, true)?;
    let stem = safe_stem(id);
    let target = root.join(format!("{stem}.{}", format.extension()));
    let mut temp = tempfile::Builder::new()
        .prefix(&format!("{stem}_"))
        .suffix(&format!(".{}", format.extension()))
        .tempfile_in(&root)
        .map_err(|err| err.to_string())?;
    temp.write_all(bytes).map_err(|err| err.to_string())?;
    let path = match temp.persist_noclobber(&target) {
        Ok(_) => target,
        Err(err) if err.error.kind() == io::ErrorKind::AlreadyExists => {
            // Existing configurations can still refer to the previous image.
            let (_, path) = err.file.keep().map_err(|err| err.to_string())?;
            path
        }
        Err(err) => return Err(err.to_string()),
    };
    Ok(path
        .into_os_string()
        .into_string()
        .map_err(|_| "头像路径不是有效的 Unicode")?)
}

pub fn import(config: &Path, path: &Path, step_id: &str) -> Result<String> {
    local_file_path(path)?;
    let format = AvatarFormat::from_path(path)?;
    let file = File::open(path).map_err(|err| format!("无法打开头像：{err}"))?;
    local_file_path(&artifacts::final_path(&file)?)?;
    let bytes = read_image(file, format)?;
    cache_file(config, step_id, format, &bytes)
}

pub fn pick(owner: HWND) -> Result<Option<String>> {
    pick_file(
        owner,
        "选择步骤头像",
        "头像图片 (*.png;*.jpg;*.jpeg;*.webp;*.ico)\0*.png;*.jpg;*.jpeg;*.webp;*.ico\0\0",
    )
}

pub fn pick_file(owner: HWND, title: &str, filter: &str) -> Result<Option<String>> {
    let filter: Vec<u16> = filter.encode_utf16().collect();
    let title: Vec<u16> = title.encode_utf16().chain([0]).collect();
    let mut path = vec![0u16; 32_768];
    let mut dialog = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner,
        lpstrFilter: filter.as_ptr(),
        lpstrFile: path.as_mut_ptr(),
        nMaxFile: path.len() as u32,
        lpstrTitle: title.as_ptr(),
        Flags: OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        ..Default::default()
    };
    if unsafe { GetOpenFileNameW(&mut dialog) } == 0 {
        let error = unsafe { CommDlgExtendedError() };
        return if error == 0 {
            Ok(None)
        } else {
            Err(format!("无法打开文件选择窗口（{error:#x}）"))
        };
    }
    let end = path
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(path.len());
    std::ffi::OsString::from_wide(&path[..end])
        .into_string()
        .map(Some)
        .map_err(|_| "头像路径不是有效的 Unicode".into())
}

struct Icon(HICON);

impl Drop for Icon {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { DestroyIcon(self.0) };
        }
    }
}

fn render_icon(icon: &Icon, background: u8) -> Result<Vec<u8>> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: ICON_SIZE,
            biHeight: -ICON_SIZE,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        },
        ..Default::default()
    };
    // Draw into a top-down 32-bit DIB whose bytes GDI exposes directly.
    unsafe {
        let dc = CreateCompatibleDC(ptr::null_mut());
        if dc.is_null() {
            return Err("无法创建图标绘图设备".into());
        }
        let mut pixels = ptr::null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut pixels, ptr::null_mut(), 0);
        let mut result = Err("无法绘制程序图标".into());
        if !bitmap.is_null() {
            let previous = SelectObject(dc, bitmap);
            if !previous.is_null() {
                if !pixels.is_null() {
                    ptr::write_bytes(pixels.cast::<u8>(), background, PIXEL_BYTES);
                    let drawn = DrawIconEx(
                        dc,
                        0,
                        0,
                        icon.0,
                        ICON_SIZE,
                        ICON_SIZE,
                        0,
                        ptr::null_mut(),
                        DI_NORMAL,
                    );
                    GdiFlush();
                    if drawn != 0 {
                        result =
                            Ok(std::slice::from_raw_parts(pixels.cast::<u8>(), PIXEL_BYTES)
                                .to_vec());
                    }
                }
                SelectObject(dc, previous);
            }
            DeleteObject(bitmap);
        }
        DeleteDC(dc);
        result
    }
}

pub fn extract(root: &Path, exe: &Path, step_id: &str) -> Result<String> {
    local_file_path(exe)?;
    let canonical = exe
        .canonicalize()
        .map_err(|err| format!("无法打开执行程序：{err}"))?;
    local_file_path(&canonical)?;
    if !canonical.is_file()
        || !canonical
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("请选择本机的 .exe 文件".into());
    }
    let wide: Vec<u16> = canonical.as_os_str().encode_wide().chain([0]).collect();
    let mut icon = Icon(ptr::null_mut());
    let extracted = unsafe {
        PrivateExtractIconsW(
            wide.as_ptr(),
            0,
            ICON_SIZE,
            ICON_SIZE,
            &mut icon.0,
            ptr::null_mut(),
            1,
            0,
        )
    };
    if extracted != 1 || icon.0.is_null() {
        return Err("执行程序里没有可提取的图标".into());
    }
    let black = render_icon(&icon, 0)?;
    let white = render_icon(&icon, 255)?;
    let mut rgba = Vec::with_capacity(PIXEL_BYTES);
    for (dark, light) in black
        .as_chunks::<4>()
        .0
        .iter()
        .zip(white.as_chunks::<4>().0)
    {
        // Recover straight alpha from the black/white composites, including legacy AND masks.
        let alpha = 255 - u16::from(light[1].saturating_sub(dark[1]));
        for channel in [2, 1, 0] {
            let color = (u16::from(dark[channel]) * 255 + alpha / 2)
                .checked_div(alpha)
                .unwrap_or(0)
                .min(255);
            rgba.push(color as u8);
        }
        rgba.push(alpha as u8);
    }
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, ICON_SIZE as u32, ICON_SIZE as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder
        .write_header()
        .and_then(|mut png| png.write_image_data(&rgba))
        .map_err(|err| err.to_string())?;
    cache_file(root, step_id, AvatarFormat::Png, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_avatar_extensions_signatures_and_the_size_limit() {
        let config = tempfile::tempdir().unwrap();
        let dir = config.path().join("icons");
        fs::create_dir(&dir).unwrap();
        for (ext, signature, mime) in [
            ("PNG", &b"\x89PNG\r\n\x1a\n"[..], "image/png"),
            ("jpg", &b"\xff\xd8\xff"[..], "image/jpeg"),
            ("jpeg", &b"\xff\xd8\xff"[..], "image/jpeg"),
            ("webp", &b"RIFF\0\0\0\0WEBP"[..], "image/webp"),
            ("ico", &b"\0\0\x01\0\x01\0"[..], "image/x-icon"),
        ] {
            let path = dir.join(format!("avatar.{ext}"));
            fs::write(&path, signature).unwrap();
            assert_eq!(
                read(config.path(), &path).unwrap(),
                format!("data:{mime};base64,{}", STANDARD.encode(signature))
            );
        }
        let unsupported = dir.join("avatar.svg");
        fs::write(&unsupported, b"<svg/>").unwrap();
        assert!(read(config.path(), &unsupported)
            .unwrap_err()
            .contains("PNG"));
        let png = dir.join("large.png");
        let mut bytes = vec![0; MAX_AVATAR_BYTES];
        bytes[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        fs::write(&png, &bytes).unwrap();
        assert!(read(config.path(), &png).is_ok());
        bytes.push(0);
        fs::write(&png, bytes).unwrap();
        assert!(read(config.path(), &png).unwrap_err().contains("2 MB"));
        fs::write(&png, b"<svg/>").unwrap();
        assert!(read(config.path(), &png).unwrap_err().contains("不匹配"));
        assert!(read(config.path(), Path::new("relative.png")).is_err());
    }

    #[test]
    fn refuses_avatars_outside_icons_and_hard_links_inside() {
        let config = tempfile::tempdir().unwrap();
        let outside = config.path().join("private.png");
        fs::write(&outside, b"\x89PNG\r\n\x1a\n").unwrap();
        let icons = config.path().join("icons");
        fs::create_dir(&icons).unwrap();
        let alias = icons.join("alias.png");
        fs::hard_link(&outside, &alias).unwrap();
        assert!(read(config.path(), &outside).is_err());
        assert!(read(config.path(), &icons.join("..").join("private.png")).is_err());
        assert!(read(config.path(), &alias).is_err());
    }

    #[test]
    fn imports_images_into_cache_without_overwriting_saved_avatars() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("image.png");
        let cache = dir.path().join("icons");
        let original = b"\x89PNG\r\n\x1a\noriginal";
        let replacement = b"\x89PNG\r\n\x1a\nreplacement";
        fs::write(&source, original).unwrap();
        let first = import(dir.path(), &source, "../step").unwrap();
        assert!(Path::new(&first).starts_with(cache.canonicalize().unwrap()));
        assert!(read(dir.path(), first.as_ref()).is_ok());
        fs::write(&source, replacement).unwrap();
        let second = import(dir.path(), &source, "../step").unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read(first).unwrap(), original);
        assert_eq!(fs::read(second).unwrap(), replacement);
        assert_eq!(safe_stem("NUL"), "step_NUL");
    }

    #[test]
    fn extracts_a_64px_png_from_a_local_program_without_running_it() {
        let dir = tempfile::tempdir().unwrap();
        let exe = std::env::current_exe().unwrap();
        let path = extract(dir.path(), &exe, "sample").unwrap();
        assert_eq!(Path::new(&path).file_name().unwrap(), "sample.png");
        let png = png::Decoder::new(io::BufReader::new(File::open(path).unwrap()));
        let mut reader = png.read_info().unwrap();
        let mut frame = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut frame).unwrap();
        assert_eq!(
            (info.width, info.height, info.color_type),
            (64, 64, png::ColorType::Rgba)
        );
        assert!(frame.as_chunks::<4>().0.iter().any(|pixel| pixel[3] != 0));
    }
}
