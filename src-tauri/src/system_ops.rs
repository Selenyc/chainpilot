use crate::{
    config::{NotificationConfig, PostAction, Result},
    env_guard::ComApartment,
    job_runner::{quote_arg, system_program, wide},
};
use chrono::{NaiveDate, NaiveDateTime, NaiveTime};
use reqwest::{
    blocking::Client,
    header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE},
    redirect::Policy,
    Url,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    mem::size_of,
    os::windows::{
        ffi::OsStringExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::Command,
    ptr::null_mut,
    sync::Mutex,
    time::Duration,
};
use windows::{
    core::{Interface, BSTR},
    Win32::{
        Foundation::{SYSTEMTIME, VARIANT_BOOL},
        System::{
            Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER},
            TaskScheduler::{
                IDailyTrigger, IExecAction, ITaskService, IWeeklyTrigger, TaskScheduler,
                TASK_INSTANCES_IGNORE_NEW, TASK_LOGON_INTERACTIVE_TOKEN, TASK_RUNLEVEL_HIGHEST,
                TASK_RUNLEVEL_LUA,
            },
            Variant::{VariantTimeToSystemTime, VARIANT},
        },
    },
};
use windows_sys::Win32::{
    Foundation::{LocalFree, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Security::{
        Authorization::ConvertSidToStringSidW, EqualSid, GetTokenInformation, LookupAccountNameW,
        TokenElevation, TokenUser, TOKEN_ELEVATION, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::FILE_SHARE_READ,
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
const WAKE_TASK: &str = r"\ChainPilot\DailyWake";
const WEEKDAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];
static WAKE_TASK_EDIT: Mutex<()> = Mutex::new(());

#[derive(Default, Serialize)]
pub struct WakeTaskStatus {
    pub exists: bool,
    pub current_install: bool,
    enabled: bool,
    wake_to_run: bool,
    pub run_level: Option<&'static str>,
    requires_update: bool,
    time: Option<String>,
    days_of_week: Vec<u8>,
    next_run: Option<NaiveDateTime>,
}

pub fn wake_level(elevated: bool) -> &'static str {
    if elevated {
        "HighestAvailable"
    } else {
        "LeastPrivilege"
    }
}

impl WakeTaskStatus {
    #[cfg(test)]
    pub(crate) fn fixture() -> Self {
        Self {
            exists: true,
            enabled: true,
            current_install: true,
            wake_to_run: true,
            run_level: Some("HighestAvailable"),
            time: Some("05:29".into()),
            next_run: NaiveDate::from_ymd_opt(2026, 12, 10)
                .unwrap()
                .and_hms_opt(5, 29, 0),
            ..Default::default()
        }
    }
    pub fn matches(&self, time: &str, days: &[u8], elevated: bool) -> bool {
        self.exists
            && self.run_level == Some(wake_level(elevated))
            && self.enabled
            && self.wake_to_run
            && self.current_install
            && !self.requires_update
            && self.next_run.is_some()
            && NaiveTime::parse_from_str(time, "%H:%M").is_ok()
            && self.time.as_deref() == Some(wake_time(time).format("%H:%M").to_string().as_str())
            && wake_mask(days, time).is_ok_and(|mask| weekday_mask(&self.days_of_week) == Ok(mask))
    }
}

fn task_service() -> windows::core::Result<ITaskService> {
    let empty = VARIANT::default();
    unsafe {
        let service: ITaskService = CoCreateInstance(&TaskScheduler, None, CLSCTX_INPROC_SERVER)?;
        service.Connect(&empty, &empty, &empty, &empty)?;
        Ok(service)
    }
}

pub fn get_wake_task_status() -> Result<WakeTaskStatus> {
    let result = || -> windows::core::Result<WakeTaskStatus> {
        let _com = ComApartment::enter()?;
        let service = task_service()?;
        // A missing folder or task is normal on a fresh installation.
        let task = unsafe {
            service
                .GetFolder(&BSTR::from(r"\ChainPilot"))
                .and_then(|folder| folder.GetTask(&BSTR::from("DailyWake")))
        };
        let task = match task {
            Err(err) if matches!(err.code().0 as u32, 0x80070002 | 0x80070003) => {
                return Ok(WakeTaskStatus::default())
            }
            result => result?,
        };
        unsafe {
            let definition = task.Definition()?;
            let mut wake = VARIANT_BOOL::default();
            let settings = definition.Settings()?;
            settings.WakeToRun(&mut wake)?;
            let mut run_level = Default::default();
            definition.Principal()?.RunLevel(&mut run_level)?;
            let mut instances = Default::default();
            settings.MultipleInstances(&mut instances)?;
            let actions = definition.Actions()?;
            let mut action_count = 0;
            actions.Count(&mut action_count)?;
            let mut current_install = false;
            let mut valid_args = false;
            if action_count == 1 {
                if let Ok(exec) = actions.get_Item(1)?.cast::<IExecAction>() {
                    let (mut path, mut args, mut cwd) = (BSTR::new(), BSTR::new(), BSTR::new());
                    exec.Path(&mut path)?;
                    exec.Arguments(&mut args)?;
                    exec.WorkingDirectory(&mut cwd)?;
                    if let Ok(exe) = std::env::current_exe() {
                        current_install = path
                            .to_string()
                            .eq_ignore_ascii_case(&exe.to_string_lossy());
                        valid_args = args == "--auto-wake"
                            && exe.parent().is_some_and(|p| {
                                cwd.to_string().eq_ignore_ascii_case(&p.to_string_lossy())
                            });
                    }
                }
            }
            let mut late = VARIANT_BOOL::default();
            settings.StartWhenAvailable(&mut late)?;
            let mut logon = Default::default();
            definition.Principal()?.LogonType(&mut logon)?;
            let mut account = BSTR::new();
            definition.Principal()?.UserId(&mut account)?;
            current_install &= is_current_user(&account.to_string());
            let mut status = WakeTaskStatus {
                current_install,
                exists: true,
                enabled: task.Enabled()?.0 != 0,
                wake_to_run: wake.0 != 0,
                run_level: match run_level {
                    TASK_RUNLEVEL_LUA => Some(wake_level(false)),
                    TASK_RUNLEVEL_HIGHEST => Some(wake_level(true)),
                    _ => None,
                },
                requires_update: !valid_args
                    || !current_install
                    || late.0 != 0
                    || logon != TASK_LOGON_INTERACTIVE_TOKEN
                    || instances != TASK_INSTANCES_IGNORE_NEW,
                next_run: task.NextRunTime().ok().and_then(task_date),
                ..Default::default()
            };
            let triggers = definition.Triggers()?;
            let mut count = 0;
            triggers.Count(&mut count)?;
            status.requires_update |= count != 1;
            if count > 0 {
                let trigger = triggers.get_Item(1)?;
                let mut enabled = VARIANT_BOOL::default();
                trigger.Enabled(&mut enabled)?;
                let mut end = BSTR::new();
                trigger.EndBoundary(&mut end)?;
                let mut repeat = BSTR::new();
                trigger.Repetition()?.Interval(&mut repeat)?;
                status.requires_update |= enabled.0 == 0 || !end.is_empty() || !repeat.is_empty();
                let mut start = BSTR::new();
                trigger.StartBoundary(&mut start)?;
                let boundary = start.to_string();
                if let Ok(t) = chrono::DateTime::parse_from_rfc3339(&boundary) {
                    status.requires_update |= t.offset() != &crate::scheduler::beijing_offset()
                        || t.timestamp() % 60 != 0;
                    status.time = Some(
                        t.with_timezone(&crate::scheduler::beijing_offset())
                            .format("%H:%M")
                            .to_string(),
                    );
                } else {
                    status.requires_update = true;
                    status.time = boundary
                        .split_once('T')
                        .and_then(|(_, t)| t.get(..5))
                        .map(str::to_owned);
                }
                if let Ok(weekly) = trigger.cast::<IWeeklyTrigger>() {
                    let mut weeks = 0;
                    weekly.WeeksInterval(&mut weeks)?;
                    status.requires_update |= weeks != 1;
                    let mut mask = 0;
                    weekly.DaysOfWeek(&mut mask)?;
                    status.days_of_week =
                        (1..=7).filter(|day| mask & (1 << (day % 7)) != 0).collect();
                    status.requires_update |= mask == 0;
                } else if let Ok(daily) = trigger.cast::<IDailyTrigger>() {
                    let mut interval = 0;
                    daily.DaysInterval(&mut interval)?;
                    status.requires_update |= interval != 1;
                } else {
                    status.requires_update = true;
                }
            }
            Ok(status)
        }
    };
    result().map_err(|err| format!("无法读取唤醒计划任务：{err}"))
}

fn task_date(date: f64) -> Option<NaiveDateTime> {
    let mut value = SYSTEMTIME::default();
    if date == 0.0 || unsafe { VariantTimeToSystemTime(date, &mut value) } == 0 {
        return None;
    }
    NaiveDate::from_ymd_opt(value.wYear.into(), value.wMonth.into(), value.wDay.into())?
        .and_hms_opt(
            value.wHour.into(),
            value.wMinute.into(),
            value.wSecond.into(),
        )
}

fn weekday_mask(days: &[u8]) -> Result<u8> {
    days.iter().try_fold(0, |mask, day| {
        if !(1..=7).contains(day) {
            return Err("星期编号须为 1（周一）至 7（周日）".into());
        }
        Ok(mask | (1 << (day % 7)))
    })
}

fn xml_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn wake_mask(days: &[u8], time: &str) -> Result<u8> {
    let mask = weekday_mask(days)?;
    Ok(if time == "00:00" {
        (mask >> 1) | ((mask & 1) << 6)
    } else {
        mask
    })
}

fn wake_time(time: &str) -> chrono::NaiveTime {
    chrono::NaiveTime::parse_from_str(time, "%H:%M").unwrap() - chrono::Duration::minutes(1)
}

fn wake_task_xml(
    time: &str,
    days: &[u8],
    date: NaiveDate,
    exe: &Path,
    sid: &str,
    elevated: bool,
) -> Result<String> {
    if time.len() != 5 || NaiveTime::parse_from_str(time, "%H:%M").is_err() {
        return Err("唤醒时间须使用 HH:MM".into());
    }
    let mask = wake_mask(days, time)?;
    let date = if time == "00:00" {
        date.pred_opt().unwrap()
    } else {
        date
    };
    let wake = wake_time(time);
    let time = wake.format("%H:%M");
    let schedule = if mask == 0 {
        "<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>".into()
    } else {
        let days: String = WEEKDAYS
            .iter()
            .enumerate()
            .filter(|(bit, _)| mask & (1 << bit) != 0)
            .map(|(_, day)| format!("<{day}/>"))
            .collect();
        format!("<ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek>{days}</DaysOfWeek></ScheduleByWeek>")
    };
    let path_text = |path: &Path| {
        path.to_str()
            .map(xml_text)
            .ok_or_else(|| "程序路径无法编码为 XML".to_owned())
    };
    let command = path_text(exe)?;
    let directory = path_text(exe.parent().ok_or("缺少程序目录")?)?;
    let sid = xml_text(sid);
    let level = wake_level(elevated);
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><URI>{WAKE_TASK}</URI></RegistrationInfo>
  <Triggers><CalendarTrigger>
    <StartBoundary>{date}T{time}:00+08:00</StartBoundary><Enabled>true</Enabled>{schedule}
  </CalendarTrigger></Triggers>
  <Principals><Principal id="User">
    <UserId>{sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>{level}</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>false</StartWhenAvailable><WakeToRun>true</WakeToRun>
  </Settings>
  <Actions Context="User"><Exec>
    <Command>{command}</Command><Arguments>--auto-wake</Arguments><WorkingDirectory>{directory}</WorkingDirectory>
  </Exec></Actions>
</Task>"#
    ))
}

pub fn current_user_sid() -> Result<String> {
    let data = token_user(unsafe { GetCurrentProcess() }).ok_or("无法读取当前登录用户")?;
    let user = unsafe { &*data.as_ptr().cast::<TOKEN_USER>() };
    let mut text = null_mut();
    if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    let sid = unsafe { windows::core::PCWSTR(text).to_string() };
    unsafe { LocalFree(text.cast()) };
    sid.map_err(|err| err.to_string())
}

fn is_current_user(account: &str) -> bool {
    if account.starts_with("S-1-") {
        return current_user_sid().is_ok_and(|sid| sid == account);
    }
    let Some(data) = token_user(unsafe { GetCurrentProcess() }) else {
        return false;
    };
    let user = unsafe { &*data.as_ptr().cast::<TOKEN_USER>() };
    let mut sid = [0u64; 12];
    let mut domain = [0u16; 256];
    let (mut len, mut chars, mut kind) = (size_of::<[u64; 12]>() as u32, domain.len() as u32, 0);
    !account.is_empty()
        && unsafe {
            LookupAccountNameW(
                std::ptr::null(),
                wide(account).as_ptr(),
                sid.as_mut_ptr().cast(),
                &mut len,
                domain.as_mut_ptr(),
                &mut chars,
                &mut kind,
            ) != 0
                && EqualSid(user.User.Sid, sid.as_mut_ptr().cast()) != 0
        }
}

pub fn can_elevate() -> bool {
    use windows_sys::Win32::Security::{
        TokenElevationType, TokenElevationTypeLimited, TOKEN_ELEVATION_TYPE,
    };
    if !is_standard_process() {
        return true;
    }
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return false;
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut kind: TOKEN_ELEVATION_TYPE = 0;
    let mut size = 0;
    let ok = unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenElevationType,
            (&mut kind as *mut TOKEN_ELEVATION_TYPE).cast(),
            size_of::<TOKEN_ELEVATION_TYPE>() as u32,
            &mut size,
        )
    };
    ok != 0 && kind == TokenElevationTypeLimited
}

pub fn is_standard_process() -> bool {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return true;
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut elevation = TOKEN_ELEVATION::default();
    let mut returned = 0;
    let ok = unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenElevation,
            (&mut elevation as *mut TOKEN_ELEVATION).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
    };
    ok == 0 || elevation.TokenIsElevated == 0
}

pub fn register_wake_task(
    time: &str,
    days: &[u8],
    replace_existing: bool,
    elevated: bool,
) -> Result<WakeTaskStatus> {
    let _edit = WAKE_TASK_EDIT.lock().unwrap();
    let status = get_wake_task_status()?;
    if status.matches(time, days, elevated) {
        return Ok(status);
    }
    if status.exists && !status.current_install && !replace_existing {
        return Err("现有任务指向其他程序或账户，请刷新后核对再申请替换".into());
    }
    let exe = std::env::current_exe().map_err(|err| err.to_string())?;
    let xml = wake_task_xml(
        time,
        days,
        crate::scheduler::beijing_now().date_naive(),
        &exe,
        &current_user_sid()?,
        elevated,
    )?;
    let bytes: Vec<u8> = std::iter::once(0xfeff)
        .chain(xml.encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect();
    let mut temp = tempfile::Builder::new()
        .prefix("chainpilot-wake-")
        .suffix(".xml")
        .tempfile()
        .map_err(|err| err.to_string())?;
    temp.write_all(&bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|err| err.to_string())?;
    let temp = temp.into_temp_path();
    // Keep a verified read handle open without write/delete sharing while the elevated process reads it.
    let mut locked: File = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&temp)
        .map_err(|err| err.to_string())?;
    let mut verified = Vec::new();
    Read::by_ref(&mut locked)
        .take(bytes.len() as u64 + 1)
        .read_to_end(&mut verified)
        .map_err(|err| err.to_string())?;
    if verified != bytes {
        return Err("计划任务临时 XML 已改变".into());
    }
    let xml_path = temp.to_str().ok_or("计划任务临时文件路径无法编码")?;
    elevated_schtasks(&format!(
        r#"/Create /TN "{WAKE_TASK}" /XML {} /F"#,
        quote_arg(xml_path)
    ))?;
    drop(locked);
    temp.close().map_err(|err| err.to_string())?;
    let status = get_wake_task_status()?;
    if !status.matches(time, days, elevated) {
        return Err("计划任务的实际设置与提交的时间、唤醒规则或运行权限不符".into());
    }
    Ok(status)
}

pub fn remove_wake_task() -> Result<WakeTaskStatus> {
    let _edit = WAKE_TASK_EDIT.lock().unwrap();
    let status = get_wake_task_status()?;
    if !status.exists {
        return Ok(status);
    }
    if !status.current_install {
        return Err("不能移除其他程序或账户的唤醒任务".into());
    }
    elevated_schtasks(&format!(r#"/Delete /TN "{WAKE_TASK}" /F"#))?;
    let status = get_wake_task_status()?;
    if status.exists {
        return Err("计划任务仍存在".into());
    }
    Ok(status)
}

fn request_uac(
    program: &Path,
    parameters: &str,
    visible: bool,
    cwd: Option<&Path>,
) -> io::Result<OwnedHandle> {
    let _com = ComApartment::enter().map_err(io::Error::other)?;
    let verb = wide("runas");
    let file = wide(program);
    let directory = wide(
        cwd.or_else(|| program.parent())
            .ok_or_else(|| io::Error::other("缺少程序目录"))?,
    );
    let arguments = wide(parameters);
    let mut request = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: verb.as_ptr(),
        lpFile: file.as_ptr(),
        lpDirectory: directory.as_ptr(),
        lpParameters: arguments.as_ptr(),
        nShow: if visible { SW_SHOWNORMAL } else { SW_HIDE },
        ..Default::default()
    };
    if unsafe { ShellExecuteExW(&mut request) } == 0 {
        let error = io::Error::last_os_error();
        return Err(if error.raw_os_error() == Some(1223) {
            io::Error::other("已取消 Windows 授权，可稍后重试")
        } else {
            error
        });
    }
    if request.hProcess.is_null() {
        return Err(io::Error::other("无法跟踪已启动的程序"));
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(request.hProcess) })
}

// A user-confirmed manual run never changes the scheduled task or the UI token.
pub fn run_once(parameters: &str, mut observe: impl FnMut()) -> Result<()> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let process = request_uac(&exe, parameters, false, None).map_err(|e| e.to_string())?;
    loop {
        match unsafe { WaitForSingleObject(process.as_raw_handle(), 150) } {
            WAIT_TIMEOUT => observe(),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                if unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut code) } == 0 {
                    return Err("无法读取本次运行结果，请查看今天的记录。".into());
                }
                return match code {
                    0 => Ok(()),
                    2 => Err(
                        "Windows 使用了其他账户或设置已经改变。请用当前管理员账户重新打开ChainPilot。"
                            .into(),
                    ),
                    3 => Err("本次任务没有启动。另一项任务可能正在运行，请稍后再试。".into()),
                    _ => Err("后台运行意外结束，请先查看今天的记录，避免重复运行。".into()),
                };
            }
            _ => return Err("无法跟踪本次任务，请先查看今天的记录。".into()),
        }
    }
}

pub fn interactive_trial(
    step: &crate::config::StepConfig,
    timeout: Duration,
    cancel: &std::sync::atomic::AtomicBool,
) -> io::Result<crate::job_runner::Outcome> {
    use crate::job_runner::Outcome;
    let args = step
        .args
        .iter()
        .map(|arg| quote_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    let process = request_uac(
        Path::new(&step.command),
        &args,
        true,
        step.working_dir.as_deref().map(Path::new),
    )?;
    let start = std::time::Instant::now();
    loop {
        match unsafe { WaitForSingleObject(process.as_raw_handle(), 250) } {
            WAIT_OBJECT_0 => {
                let mut code = 0;
                if unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut code) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                return Ok(Outcome::Exit(code));
            }
            WAIT_TIMEOUT if cancel.load(std::sync::atomic::Ordering::Acquire) => {
                return Ok(Outcome::Aborted)
            }
            WAIT_TIMEOUT if start.elapsed() >= timeout => return Ok(Outcome::Timeout),
            WAIT_TIMEOUT => (),
            _ => return Err(io::Error::last_os_error()),
        }
    }
}

fn elevated_schtasks(parameters: &str) -> Result<()> {
    let process = request_uac(&system_program("schtasks.exe"), parameters, false, None)
        .map_err(|e| format!("无法完成 Windows 授权：{e}"))?;
    match unsafe { WaitForSingleObject(process.as_raw_handle(), 60_000) } {
        WAIT_OBJECT_0 => (),
        WAIT_TIMEOUT => return Err("等待 schtasks 结束超时".into()),
        _ => return Err(io::Error::last_os_error().to_string()),
    }
    let mut code = 0;
    if unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut code) } == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    if code != 0 {
        return Err(format!("schtasks 执行失败（退出码 {code}）"));
    }
    Ok(())
}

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

pub fn open_assistant(path: &Path) -> Result<()> {
    let dir = wide(path.parent().ok_or("找不到助手目录")?);
    let code = unsafe {
        ShellExecuteW(
            null_mut(),
            wide("open").as_ptr(),
            wide(path).as_ptr(),
            std::ptr::null(),
            dir.as_ptr(),
            SW_SHOWNORMAL,
        )
    };
    if code as isize <= 32 {
        return Err("助手没有打开。请再次点击并确认 Windows 提示。".into());
    }
    Ok(())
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

pub fn reveal_file(path: &Path) -> Result<()> {
    let _com = ComApartment::enter().map_err(|err| err.to_string())?;
    let path = wide(path);
    let mut item = null_mut();
    unsafe {
        windows::core::HRESULT(SHParseDisplayName(
            path.as_ptr(),
            null_mut(),
            &mut item,
            0,
            null_mut(),
        ))
        .ok()
        .map_err(|err| err.to_string())?;
        let result = SHOpenFolderAndSelectItems(item, 0, std::ptr::null(), 0);
        CoTaskMemFree(Some(item.cast()));
        windows::core::HRESULT(result)
            .ok()
            .map_err(|err| err.to_string())
    }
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
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd as _,
        uID: 0x4350,
        ..Default::default()
    }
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

pub fn cleanup(names: &[String], working_dir: Option<&Path>, emit: impl Fn(&str)) {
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
                if handle.is_null() {
                    let error = io::Error::last_os_error();
                    emit(&format!(
                        "清理 {name}（PID {pid}）失败：OpenProcess {error}"
                    ));
                } else {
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
                        let image_allowed = if name.eq_ignore_ascii_case("Client-Win64-Shipping.exe") {
                            working_dir.is_some_and(|dir| image.starts_with(dir))
                        } else {
                            true
                        };
                        if image_allowed
                            && image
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
                                    let exited = if killed {
                                        (unsafe { WaitForSingleObject(process.as_raw_handle(), 5_000) })
                                            == WAIT_OBJECT_0
                                    } else {
                                        false
                                    };
                                    emit(&format!(
                                        "清理 {name}（PID {pid}）{}",
                                        if exited { "成功" } else { "失败" }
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
    #[test]
    fn wake_task_xml_escapes_paths_and_uses_windows_weekday_mask() {
        let date = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        let exe = Path::new(r"C:\Games & Tools'\ChainPilot\chainpilot.exe");
        let xml = wake_task_xml("05:30", &[1, 3, 7, 3], date, exe, "S-1-5-21-1000", false).unwrap();
        assert_eq!(weekday_mask(&[1, 3, 7, 3]).unwrap(), 0b0001011);
        assert_eq!(weekday_mask(&[1, 2, 3, 4, 5, 6, 7]).unwrap(), 0b1111111);
        assert!(xml.contains("<WakeToRun>true</WakeToRun>"));
        assert!(xml.contains("<StartWhenAvailable>false</StartWhenAvailable>"));
        assert!(xml.contains("<StartBoundary>2026-12-10T05:29:00+08:00</StartBoundary>"));
        assert!(xml.contains("<DaysOfWeek><Sunday/><Monday/><Wednesday/></DaysOfWeek>"));
        assert!(xml.contains(r"<Command>C:\Games &amp; Tools&apos;\ChainPilot\chainpilot.exe</Command>"));
        assert!(
            xml.contains(r"<WorkingDirectory>C:\Games &amp; Tools&apos;\ChainPilot</WorkingDirectory>")
        );
        assert!(xml.contains("<Arguments>--auto-wake</Arguments>"));
        assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(wake_task_xml("05:30", &[], date, exe, "sid", false)
            .unwrap()
            .contains("<DaysInterval>1</DaysInterval>"));
        assert!(wake_task_xml("25:00", &[], date, exe, "sid", false).is_err());
        assert!(wake_task_xml("05:30", &[0, 8], date, exe, "sid", false).is_err());
    }

    #[test]
    fn midnight_wakes_on_previous_weekday() {
        let date = NaiveDate::from_ymd_opt(2026, 12, 7).unwrap();
        let xml = wake_task_xml(
            "00:00",
            &[1, 7],
            date,
            Path::new(r"C:\app.exe"),
            "sid",
            false,
        )
        .unwrap();
        assert!(xml.contains("2026-12-06T23:59:00+08:00"));
        assert!(xml.contains("<DaysOfWeek><Sunday/><Saturday/></DaysOfWeek>"));
    }

    #[test]
    fn wake_task_xml_uses_least_privilege_and_ignores_duplicates() {
        let date = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        let exe = Path::new(r"C:\ChainPilot\chainpilot.exe");
        let xml = wake_task_xml("05:30", &[], date, exe, "sid", false).unwrap();
        assert!(xml.contains("<RunLevel>LeastPrivilege</RunLevel>"));
        let elevated = wake_task_xml("05:30", &[], date, exe, "sid", true).unwrap();
        assert!(elevated.contains("<RunLevel>HighestAvailable</RunLevel>"));
        let task = WakeTaskStatus {
            exists: true,
            enabled: true,
            current_install: true,
            wake_to_run: true,
            run_level: Some("HighestAvailable"),
            time: Some("05:29".into()),
            next_run: date.and_hms_opt(5, 29, 0),
            ..Default::default()
        };
        assert!(task.matches("05:30", &[], true));
        assert!(!task.matches("05:30", &[], false));
        assert!(xml.contains("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"));
    }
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
