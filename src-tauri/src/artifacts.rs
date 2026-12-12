use crate::{config::Result, env_guard};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{Days, NaiveDate};
use std::{
    collections::VecDeque,
    ffi::OsString,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read},
    os::windows::{ffi::OsStringExt, fs::MetadataExt, io::AsRawHandle},
    path::{Component, Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_REPARSE_POINT,
};

fn checked_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
}

pub fn open_artifact(root: &Path, path: &Path, extension: &str) -> Result<File> {
    let root = root.canonicalize().map_err(|err| err.to_string())?;
    open_artifact_in(&root, path, extension)
}

pub(crate) fn open_artifact_in(root: &Path, path: &Path, extension: &str) -> Result<File> {
    if !path.is_absolute()
        || path.components().any(|part| match part {
            Component::ParentDir => true,
            Component::Normal(part) => part.to_string_lossy().contains(':'),
            _ => false,
        })
        || !checked_extension(path, extension)
    {
        return Err("文件路径无效".into());
    }
    let path = path.canonicalize().map_err(|err| err.to_string())?;
    if !path.starts_with(root) || !checked_extension(&path, extension) || !path.is_file() {
        return Err("文件不在允许的目录内".into());
    }
    let file = File::open(&path).map_err(|err| err.to_string())?;
    // Check the opened handle before reading, in case a junction changed between lookup and open.
    let handle = file.as_raw_handle();
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return Err("无法校验文件位置".into());
    }
    let final_path = final_path(&file)?;
    if !final_path.starts_with(root)
        || !checked_extension(&final_path, extension)
        || info.nNumberOfLinks != 1
        || !file.metadata().is_ok_and(|meta| meta.is_file())
    {
        return Err("文件不在允许的目录内".into());
    }
    Ok(file)
}

pub(crate) fn final_path(file: &File) -> Result<PathBuf> {
    let mut name = vec![0; 32_768];
    let len = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            name.as_mut_ptr(),
            name.len() as u32,
            0,
        )
    };
    if len == 0 || len as usize >= name.len() {
        return Err("无法校验文件位置".into());
    }
    Ok(PathBuf::from(OsString::from_wide(&name[..len as usize])))
}

pub fn read_screenshot(root: &Path, path: &Path) -> Result<String> {
    let mut bytes = Vec::new();
    open_artifact(root, path, "png")?
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("文件不是 PNG 截图".into());
    }
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
}

pub fn read_log(root: &Path, path: &Path, tail_lines: Option<usize>) -> Result<String> {
    let file = open_artifact(root, path, "log")?;
    let mut reader = BufReader::new(file);
    let mut text = String::new();
    match tail_lines {
        Some(0) => (),
        Some(count) => {
            let mut tail = VecDeque::new();
            while reader.read_line(&mut text).map_err(|err| err.to_string())? != 0 {
                if tail.len() == count {
                    tail.pop_front();
                }
                tail.push_back(std::mem::take(&mut text));
            }
            text = tail.into_iter().collect();
        }
        None => {
            reader
                .read_to_string(&mut text)
                .map_err(|err| err.to_string())?;
        }
    }
    Ok(text)
}

pub fn prune_screenshots(root: &Path, today: NaiveDate, days: u32) -> io::Result<()> {
    let cutoff = today
        .checked_sub_days(Days::new(u64::from(days.saturating_sub(1))))
        .unwrap_or(NaiveDate::MIN);
    let dirs = match fs::read_dir(root) {
        Ok(dirs) => dirs,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if is_reparse_point(root)? {
        return Err(io::Error::other("截图目录不能是链接"));
    }
    for dir in dirs {
        let dir = dir?;
        let name = dir.file_name();
        let Some(date) = name
            .to_str()
            .and_then(|name| NaiveDate::parse_from_str(name, "%Y-%m-%d").ok())
        else {
            continue;
        };
        if date >= cutoff
            || name != date.format("%Y-%m-%d").to_string().as_str()
            || !dir.file_type()?.is_dir()
            || is_reparse_point(&dir.path())?
        {
            continue;
        }
        for entry in fs::read_dir(dir.path())? {
            let entry = entry?;
            if entry.file_type()?.is_file()
                && checked_extension(&entry.path(), "png")
                && !is_reparse_point(&entry.path())?
            {
                fs::remove_file(entry.path())?;
            }
        }
        if fs::read_dir(dir.path())?.next().is_none() {
            fs::remove_dir(dir.path())?;
        }
    }
    Ok(())
}

fn is_reparse_point(path: &Path) -> io::Result<bool> {
    Ok(fs::symlink_metadata(path)?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

pub fn save_screenshot(root: &Path, run_id: &str, step_id: &str, index: usize) -> Result<PathBuf> {
    let today = crate::scheduler::beijing_now().date_naive();
    fs::create_dir_all(root).map_err(|err| err.to_string())?;
    if is_reparse_point(root).map_err(|err| err.to_string())? {
        return Err("截图目录不能是链接".into());
    }
    let directory = root.join(today.format("%Y-%m-%d").to_string());
    fs::create_dir_all(&directory).map_err(|err| err.to_string())?;
    if is_reparse_point(&directory).map_err(|err| err.to_string())? {
        return Err("截图日期目录不能是链接".into());
    }
    let fallback = format!("~{index}");
    let safe_id = if !step_id.is_empty()
        && step_id.len() <= 64
        && step_id
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
    {
        step_id
    } else {
        &fallback
    };
    let path = directory.join(format!("{run_id}_{safe_id}.png"));
    let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(|err| err.to_string())?;
    env_guard::capture_png(temp.as_file_mut())?;
    temp.persist_noclobber(&path)
        .map_err(|err| err.to_string())?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn artifact_reads_accept_internal_paths_and_reject_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let logs = tmp.path().join("logs");
        let screenshots = tmp.path().join("screenshots");
        let sibling = tmp.path().join("logs-other");
        for dir in [&logs, &screenshots, &sibling] {
            fs::create_dir(dir).unwrap();
        }
        let log = logs.join("step.log");
        fs::write(&log, "first\n第二行\nlast\n").unwrap();
        assert_eq!(read_log(&logs, &log, Some(2)).unwrap(), "第二行\nlast\n");
        assert_eq!(
            read_log(&logs, &log, None).unwrap(),
            "first\n第二行\nlast\n"
        );
        let png = screenshots.join("step.png");
        let file = File::create(&png).unwrap();
        let mut writer = png::Encoder::new(file, 1, 1).write_header().unwrap();
        writer.write_image_data(&[127]).unwrap();
        writer.finish().unwrap();
        let data = read_screenshot(&screenshots, &png).unwrap();
        assert_eq!(
            STANDARD
                .decode(data.strip_prefix("data:image/png;base64,").unwrap())
                .unwrap(),
            fs::read(&png).unwrap()
        );

        let private_log = sibling.join("private.log");
        fs::write(&private_log, "private").unwrap();
        let private_png = tmp.path().join("private.png");
        fs::copy(&png, &private_png).unwrap();
        assert!(read_log(&logs, &private_log, None).is_err());
        assert!(read_log(&logs, &logs.join(r"..\logs-other\private.log"), None).is_err());
        assert!(read_log(&logs, &logs.join("step.log:private.log"), None).is_err());
        assert!(read_screenshot(&screenshots, &private_png).is_err());
        assert!(read_screenshot(&screenshots, &screenshots.join(r"..\private.png")).is_err());
        let hardlink = screenshots.join("linked.png");
        fs::hard_link(&private_png, &hardlink).unwrap();
        assert!(read_screenshot(&screenshots, &hardlink).is_err());
        let log_link = logs.join("linked.log");
        fs::hard_link(&private_log, &log_link).unwrap();
        assert!(read_log(&logs, &log_link, None).is_err());
    }

    #[test]
    fn retention_keeps_today_and_thirteen_prior_dates_and_preserves_other_files() {
        let tmp = tempfile::tempdir().unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        for day in [
            "2026-11-25",
            "2026-11-26",
            "2026-11-27",
            "2026-12-10",
            "other",
        ] {
            let dir = tmp.path().join(day);
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("shot.png"), []).unwrap();
        }
        fs::write(tmp.path().join("2026-11-26").join("keep.txt"), []).unwrap();
        prune_screenshots(tmp.path(), today, 14).unwrap();
        assert!(!tmp.path().join("2026-11-25").exists());
        assert!(!tmp.path().join("2026-11-26").join("shot.png").exists());
        assert!(tmp.path().join("2026-11-26").join("keep.txt").exists());
        for day in ["2026-11-27", "2026-12-10", "other"] {
            assert!(tmp.path().join(day).join("shot.png").exists());
        }
        prune_screenshots(tmp.path(), today, 0).unwrap();
        assert!(tmp.path().join("2026-12-10").join("shot.png").exists());
    }
}
