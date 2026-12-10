use crate::{
    config::{NotificationConfig, PostAction, Result},
    job_runner::{system_program, wide},
};
use reqwest::{
    blocking::Client,
    header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE},
    redirect::Policy,
    Url,
};
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    io,
    mem::size_of,
    os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::PathBuf,
    process::Command,
    ptr::null_mut,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE},
    Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
    System::{
        Diagnostics::ToolHelp::*, Power::SetSuspendState, RemoteDesktop::ProcessIdToSessionId,
        Shutdown::LockWorkStation, Threading::*,
    },
    UI::{Shell::*, WindowsAndMessaging::*},
};
use winreg::{
    enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE},
    RegKey,
};

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

pub fn set_autostart(enabled: bool) -> Result<()> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let set = || -> io::Result<()> {
        if enabled {
            let (key, _) = hkcu.create_subkey_with_flags(RUN_KEY, KEY_SET_VALUE)?;
            let exe = std::env::current_exe()?;
            let mut command = OsString::from("\"");
            command.push(exe);
            command.push("\" --minimized");
            key.set_value("ChainPilot", &command)
        } else {
            match hkcu.open_subkey_with_flags(RUN_KEY, KEY_SET_VALUE) {
                Ok(key) => match key.delete_value("ChainPilot") {
                    Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
                    result => result,
                },
                Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(err) => Err(err),
            }
        }
    };
    set().map_err(|err| format!("更新开机自启失败：{err}"))
}

pub fn autostart_enabled() -> Result<bool> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let result = hkcu
        .open_subkey_with_flags(RUN_KEY, KEY_QUERY_VALUE)
        .and_then(|key| key.get_value::<OsString, _>("ChainPilot"));
    match result {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.to_string()),
    }
}

pub fn open_path(path: &std::path::Path) -> Result<()> {
    let open = wide("open");
    let file = wide(path);
    let code = unsafe {
        ShellExecuteW(
            null_mut(),
            open.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if code as isize <= 32 {
        return Err(format!("无法打开路径（Windows 错误 {}）", code as isize));
    }
    Ok(())
}

pub fn execute_post_action(action: PostAction) -> Result<()> {
    let success = match action {
        PostAction::None => return Ok(()),
        PostAction::Lock => unsafe { LockWorkStation() != 0 },
        PostAction::DisplayOff => unsafe {
            SendNotifyMessageW(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER as usize, 2) != 0
        },
        PostAction::Sleep => unsafe { SetSuspendState(true, false, false) },
        PostAction::Shutdown => {
            return Command::new(system_program("shutdown.exe"))
                .args(["/s", "/t", "0"])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|err| err.to_string())
                .and_then(|status| {
                    if status.success() {
                        Ok(())
                    } else {
                        Err(format!("Windows 拒绝关机：{status}"))
                    }
                });
        }
    };
    if success {
        Ok(())
    } else {
        Err(io::Error::last_os_error().to_string())
    }
}

pub fn alert_data(hwnd: usize) -> NOTIFYICONDATAW {
    let mut data = NOTIFYICONDATAW::default();
    data.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
    data.hWnd = hwnd as _;
    data.uID = 0x4350;
    data
}

pub fn remove_alert(hwnd: usize) {
    unsafe {
        Shell_NotifyIconW(NIM_DELETE, &alert_data(hwnd));
    }
}

pub fn desktop_alert(hwnd: usize, title: &str, message: &str) -> Result<()> {
    fn copy(text: &str, target: &mut [u16]) {
        let length = target.len() - 1;
        for (slot, unit) in target[..length].iter_mut().zip(text.encode_utf16()) {
            *slot = unit;
        }
        if (0xd800..=0xdbff).contains(&target[length - 1]) {
            target[length - 1] = 0;
        }
    }
    let mut data = alert_data(hwnd);
    data.uFlags = NIF_ICON | NIF_TIP;
    data.hIcon = unsafe { LoadIconW(null_mut(), IDI_INFORMATION) };
    copy("ChainPilot", &mut data.szTip);
    unsafe {
        Shell_NotifyIconW(NIM_ADD, &data);
    }
    data.uFlags = NIF_INFO;
    data.dwInfoFlags = NIIF_INFO;
    copy(title, &mut data.szInfoTitle);
    copy(message, &mut data.szInfo);
    if unsafe { Shell_NotifyIconW(NIM_MODIFY, &data) } == 0 {
        remove_alert(hwnd);
        return Err("Windows 通知区域无法显示提示".into());
    }
    Ok(())
}

fn token_user(process: HANDLE) -> Option<Vec<usize>> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut len = 0;
    unsafe {
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut len);
    }
    if len == 0 {
        return None;
    }
    let mut data = vec![0usize; (len as usize).div_ceil(size_of::<usize>())];
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            data.as_mut_ptr().cast(),
            len,
            &mut len,
        )
    } == 0
    {
        return None;
    }
    Some(data)
}

pub fn cleanup(names: &[String], emit: impl Fn(&str)) {
    if names.is_empty() {
        return;
    }
    let mut session = 0;
    if unsafe { ProcessIdToSessionId(std::process::id(), &mut session) } == 0 || session == 0 {
        return;
    }
    let Some(user) = token_user(unsafe { GetCurrentProcess() }) else {
        return;
    };
    let mut windows = [0u16; 32768];
    let count = unsafe {
        windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW(
            windows.as_mut_ptr(),
            windows.len() as u32,
        )
    } as usize;
    if count == 0 || count >= windows.len() {
        return;
    }
    let windows = format!(
        "{}\\",
        String::from_utf16_lossy(&windows[..count]).to_lowercase()
    );
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        emit("无法枚举残留进程");
        return;
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        let pid = entry.th32ProcessID;
        let end = entry
            .szExeFile
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(entry.szExeFile.len());
        let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
        if pid != std::process::id()
            && names.iter().any(|n| n.eq_ignore_ascii_case(&name))
            && ![
                "chainpilot.exe",
                "system.exe",
                "registry.exe",
                "csrss.exe",
                "wininit.exe",
                "lsass.exe",
                "services.exe",
                "smss.exe",
                "winlogon.exe",
                "svchost.exe",
                "explorer.exe",
                "dwm.exe",
            ]
            .iter()
            .any(|n| n.eq_ignore_ascii_case(&name))
        {
            let mut target_session = 0;
            if unsafe { ProcessIdToSessionId(pid, &mut target_session) } != 0
                && target_session == session
            {
                let handle = unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                        0,
                        pid,
                    )
                };
                if !handle.is_null() {
                    let process = unsafe { OwnedHandle::from_raw_handle(handle) };
                    let mut critical = 1;
                    let mut image = [0u16; 32768];
                    let mut len = image.len() as u32;
                    if unsafe { IsProcessCritical(process.as_raw_handle(), &mut critical) } != 0
                        && critical == 0
                        && unsafe {
                            QueryFullProcessImageNameW(
                                process.as_raw_handle(),
                                0,
                                image.as_mut_ptr(),
                                &mut len,
                            )
                        } != 0
                    {
                        let image = PathBuf::from(OsString::from_wide(&image[..len as usize]));
                        if image
                            .file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.eq_ignore_ascii_case(&name))
                            && !image.to_string_lossy().to_lowercase().starts_with(&windows)
                        {
                            if let Some(other) = token_user(process.as_raw_handle()) {
                                let left =
                                    unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
                                let right =
                                    unsafe { (*other.as_ptr().cast::<TOKEN_USER>()).User.Sid };
                                if unsafe { EqualSid(left, right) } != 0 {
                                    let killed =
                                        unsafe { TerminateProcess(process.as_raw_handle(), 1) }
                                            != 0;
                                    emit(&format!(
                                        "清理 {name}（PID {pid}）{}",
                                        if killed { "成功" } else { "失败" }
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }
        found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
}

#[derive(Clone)]
pub struct Notification {
    pub status: String,
    pub summary: String,
    pub duration: String,
    pub succeeded: usize,
    pub failed: usize,
    pub failed_steps: String,
}

impl Notification {
    pub fn sample() -> Self {
        Self {
            status: "test".into(),
            summary: "ChainPilot 测试通知".into(),
            duration: "0s".into(),
            succeeded: 1,
            failed: 0,
            failed_steps: String::new(),
        }
    }
}

fn webhook_body(template: &str, n: &Notification) -> Result<String> {
    let template = if template.trim().is_empty() {
        r#"{"status": "{{status}}", "summary": "{{summary}}", "duration": "{{duration}}", "succeeded": {{succeeded}}, "failed": {{failed}}, "failed_steps": "{{failed_steps}}"}"#
    } else {
        template
    };
    let mut output = String::new();
    let mut rest = template;
    let (mut quoted, mut escaped) = (false, false);
    while let Some(ch) = rest.chars().next() {
        if !escaped {
            if let Some((key, suffix)) = rest.strip_prefix("{{").and_then(|s| s.split_once("}}")) {
                let value: Value = match key.trim() {
                    "status" => json!(n.status),
                    "summary" => json!(n.summary),
                    "duration" => json!(n.duration),
                    "succeeded" => json!(n.succeeded),
                    "failed" => json!(n.failed),
                    "failed_steps" => json!(n.failed_steps),
                    key => return Err(format!("Webhook 模板含未知变量 {key}")),
                };
                let encoded = value.to_string();
                if quoted && value.is_string() {
                    output.push_str(&encoded[1..encoded.len() - 1]);
                } else {
                    output.push_str(&encoded);
                }
                rest = suffix;
                continue;
            }
            if ch == '"' {
                quoted = !quoted;
            }
        }
        escaped = quoted && !escaped && ch == '\\';
        output.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    serde_json::from_str::<Value>(&output)
        .map_err(|err| format!("Webhook 模板须生成有效 JSON：{err}"))?;
    Ok(output)
}

fn webhook_parts(
    config: &NotificationConfig,
    notification: &Notification,
) -> Result<(Url, HeaderMap, String)> {
    let url = Url::parse(config.webhook_url.trim()).map_err(|_| "Webhook URL 无效".to_owned())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Webhook 须使用不含登录信息的 HTTP 或 HTTPS URL".into());
    }
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    for (key, value) in &config.webhook_headers {
        headers.insert(
            HeaderName::from_bytes(key.as_bytes()).map_err(|_| "Webhook 请求头名称无效")?,
            HeaderValue::from_str(value).map_err(|_| "Webhook 请求头值无效")?,
        );
    }
    Ok((
        url,
        headers,
        webhook_body(&config.webhook_body_template, notification)?,
    ))
}

pub fn validate_webhook(config: &NotificationConfig) -> Result<()> {
    if !config.webhook_url.trim().is_empty() {
        webhook_parts(config, &Notification::sample())?;
    }
    Ok(())
}

pub fn send_webhook(config: &NotificationConfig, notification: &Notification) -> Result<()> {
    if config.webhook_url.trim().is_empty() {
        return Ok(());
    }
    let (url, headers, body) = webhook_parts(config, notification)?;
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(Policy::none())
        .build()
        .map_err(|err| err.without_url().to_string())?;
    let response = client
        .post(url)
        .headers(headers)
        .body(body)
        .send()
        .map_err(|err| err.without_url().to_string())?;
    if !response.status().is_success() {
        return Err(format!("Webhook 返回 HTTP {}", response.status().as_u16()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    #[test]
    fn renders_values_and_escapes_json_strings() {
        let mut n = Notification::sample();
        n.summary = "带\"引号\"\n换行".into();
        let value: Value = serde_json::from_str(
            &webhook_body(
                r#"{"text":"结果：{{summary}}","count":{{succeeded}},"state":{{status}}}"#,
                &n,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            value,
            json!({"text": format!("结果：{}", n.summary), "count": 1, "state": "test"})
        );
        assert!(webhook_body(r#""{{unknown}}""#, &n).is_err());
    }

    #[test]
    fn sends_a_real_post_to_loopback() {
        let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}/hook", server.local_addr().unwrap());
        server.set_nonblocking(true).unwrap();
        let reader = thread::spawn(move || {
            let start = std::time::Instant::now();
            let mut stream = loop {
                match server.accept() {
                    Ok((stream, _)) => break stream,
                    Err(err)
                        if err.kind() == io::ErrorKind::WouldBlock
                            && start.elapsed() < Duration::from_secs(10) =>
                    {
                        thread::sleep(Duration::from_millis(20))
                    }
                    Err(err) => panic!("{err}"),
                }
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut request).unwrap() > 0);
            }
            assert!(request.starts_with("POST /hook HTTP/1.1"));
            let lower = request.to_ascii_lowercase();
            assert!(lower.contains("x-chainpilot: mock"));
            let count: usize = lower
                .lines()
                .find_map(|s| s.strip_prefix("content-length: "))
                .unwrap()
                .parse()
                .unwrap();
            let mut body = vec![0; count];
            reader.read_exact(&mut body).unwrap();
            let value: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["status"], "test");
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        let config = NotificationConfig {
            webhook_url: url,
            webhook_headers: [("X-ChainPilot".into(), "mock".into())].into(),
            ..Default::default()
        };
        send_webhook(&config, &Notification::sample()).unwrap();
        reader.join().unwrap();
    }
}
