use crate::{
    config::{EnvironmentGuardConfig, Result},
    job_runner::{self, Invocation, Outcome},
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::{
    collections::HashSet,
    io::{self, Write},
    mem::size_of,
    ptr::{null, null_mut},
    sync::{atomic::AtomicBool, Mutex},
    time::Duration,
};
use windows::{
    core::HRESULT,
    Win32::{
        Media::Audio::{
            eMultimedia, eRender, Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator,
            MMDeviceEnumerator,
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
        },
    },
};
use windows_sys::Win32::{
    Devices::Display::*,
    Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, LUID},
    Graphics::Gdi::*,
};

// COM initialization and interface release both happen on the calling thread.
pub(crate) struct ComApartment(bool);

impl ComApartment {
    pub(crate) fn enter() -> windows::core::Result<Self> {
        let result = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if result == HRESULT(0x80010106_u32 as i32) {
            // RPC_E_CHANGED_MODE: already initialized.
            return Ok(Self(false));
        }
        result.ok()?;
        Ok(Self(true))
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

struct AudioEndpoint {
    volume: IAudioEndpointVolume,
    _com: ComApartment,
}

impl AudioEndpoint {
    fn open() -> windows::core::Result<Self> {
        let com = ComApartment::enter()?;
        let volume = unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            enumerator
                .GetDefaultAudioEndpoint(eRender, eMultimedia)?
                .Activate(CLSCTX_ALL, None)?
        };
        Ok(Self { volume, _com: com })
    }

    fn muted(&self) -> windows::core::Result<bool> {
        unsafe { self.volume.GetMute().map(|muted| muted.as_bool()) }
    }

    fn set_muted(&self, muted: bool) -> Result<()> {
        unsafe { self.volume.SetMute(muted, null()) }.map_err(|err| err.to_string())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Resolution {
    pub width: u32,
    pub height: u32,
}

pub fn primary_resolution() -> Result<Resolution> {
    let mut mode = DEVMODEW {
        dmSize: size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    if unsafe { EnumDisplaySettingsW(null(), ENUM_CURRENT_SETTINGS, &mut mode) } == 0
        || mode.dmPelsWidth == 0
        || mode.dmPelsHeight == 0
    {
        return Err("无法读取主屏物理分辨率".into());
    }
    Ok(Resolution {
        width: mode.dmPelsWidth,
        height: mode.dmPelsHeight,
    })
}

fn check_resolution(
    config: &EnvironmentGuardConfig,
    actual: Result<Resolution>,
    log: &dyn Fn(&str, &str),
) -> Result<()> {
    let expected = Resolution {
        width: config.expected_width,
        height: config.expected_height,
    };
    let message = match actual {
        Ok(actual) if actual == expected => return Ok(()),
        Ok(actual) => format!(
            "主屏分辨率为 {}×{}，预期 {}×{}",
            actual.width, actual.height, expected.width, expected.height
        ),
        Err(err) => err,
    };
    if config.resolution_mismatch_policy == "abort" {
        return Err(message);
    }
    log("warning", &message);
    Ok(())
}

#[derive(Clone, Copy)]
struct HdrTarget {
    adapter: LUID,
    id: u32,
    modern: bool,
    supported: bool,
    enabled: bool,
}

// Windows SDK additions for HDR/WCG separation, absent from windows-sys 0.61.
const GET_ADVANCED_COLOR_INFO_2: i32 = 15;
const SET_HDR_STATE: i32 = 16;
#[repr(C)]
#[derive(Default)]
struct AdvancedColorInfo2 {
    header: DISPLAYCONFIG_DEVICE_INFO_HEADER,
    flags: u32,
    color_encoding: u32,
    bits_per_channel: u32,
    active_color_mode: u32,
}

fn display_header(
    kind: i32,
    size: usize,
    adapter: LUID,
    id: u32,
) -> DISPLAYCONFIG_DEVICE_INFO_HEADER {
    DISPLAYCONFIG_DEVICE_INFO_HEADER {
        r#type: kind,
        size: size as u32,
        adapterId: adapter,
        id,
    }
}

fn hdr_targets() -> Result<(Vec<HdrTarget>, Vec<String>)> {
    let flags = QDC_ONLY_ACTIVE_PATHS;
    let mut paths;
    let mut attempt = 0;
    loop {
        let (mut path_count, mut mode_count) = (0, 0);
        let result =
            unsafe { GetDisplayConfigBufferSizes(flags, &mut path_count, &mut mode_count) };
        if result != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(result as i32).to_string());
        }
        if path_count == 0 || mode_count == 0 {
            return Ok((Vec::new(), Vec::new()));
        }
        paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
        let result = unsafe {
            QueryDisplayConfig(
                flags,
                &mut path_count,
                paths.as_mut_ptr(),
                &mut mode_count,
                modes.as_mut_ptr(),
                null_mut(),
            )
        };
        if result == ERROR_SUCCESS {
            paths.truncate(path_count as usize);
            break;
        }
        attempt += 1;
        if result != ERROR_INSUFFICIENT_BUFFER || attempt >= 3 {
            return Err(io::Error::from_raw_os_error(result as i32).to_string());
        }
    }
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    let mut errors = Vec::new();
    for path in paths {
        let adapter = path.targetInfo.adapterId;
        let id = path.targetInfo.id;
        if !seen.insert((adapter.HighPart, adapter.LowPart, id)) {
            continue;
        }
        let mut modern = AdvancedColorInfo2 {
            header: display_header(
                GET_ADVANCED_COLOR_INFO_2,
                size_of::<AdvancedColorInfo2>(),
                adapter,
                id,
            ),
            ..Default::default()
        };
        if unsafe { DisplayConfigGetDeviceInfo(&mut modern.header) } == 0 {
            targets.push(HdrTarget {
                adapter,
                id,
                modern: true,
                supported: modern.flags & (1 << 4) != 0,
                enabled: modern.flags & (1 << 5) != 0 || modern.active_color_mode == 2,
            });
            continue;
        }
        let mut legacy = DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO {
            header: display_header(
                DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
                size_of::<DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO>(),
                adapter,
                id,
            ),
            ..Default::default()
        };
        let result = unsafe { DisplayConfigGetDeviceInfo(&mut legacy.header) };
        if result == 0 {
            let flags = unsafe { legacy.Anonymous.value };
            targets.push(HdrTarget {
                adapter,
                id,
                modern: false,
                supported: flags & 1 != 0,
                enabled: flags & 2 != 0 && flags & 4 == 0,
            });
        } else {
            errors.push(format!(
                "显示目标 {id}：{}",
                io::Error::from_raw_os_error(result)
            ));
        }
    }
    Ok((targets, errors))
}

impl HdrTarget {
    fn set(self, enabled: bool) -> Result<()> {
        let kind = if self.modern {
            SET_HDR_STATE
        } else {
            DISPLAYCONFIG_DEVICE_INFO_SET_ADVANCED_COLOR_STATE
        };
        // Both setters use the same header followed by a 32-bit value with bit 0 as the switch.
        let request = DISPLAYCONFIG_SET_ADVANCED_COLOR_STATE {
            header: display_header(
                kind,
                size_of::<DISPLAYCONFIG_SET_ADVANCED_COLOR_STATE>(),
                self.adapter,
                self.id,
            ),
            Anonymous: DISPLAYCONFIG_SET_ADVANCED_COLOR_STATE_0 {
                value: u32::from(enabled),
            },
        };
        let result = unsafe { DisplayConfigSetDeviceInfo(&request.header) };
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(result).to_string())
        }
    }
}

const RADIO_PREAMBLE: &str = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$radioType = [Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType=WindowsRuntime]
$accessType = [Windows.Devices.Radios.RadioAccessStatus, Windows.System.Devices, ContentType=WindowsRuntime]
$deviceType = [Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType=WindowsRuntime]
$collectionType = [Windows.Devices.Enumeration.DeviceInformationCollection, Windows.Devices.Enumeration, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods().Where({
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Length -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($operation, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}
"#;

fn run_radio(script: &str) -> Result<Vec<String>> {
    // Windows PowerShell 5.1 supplies the .NET Framework WinRT projection.
    let encoded = STANDARD.encode(
        format!("{RADIO_PREAMBLE}\n{script}")
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    let args = [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Sta",
        "-OutputFormat",
        "Text",
        "-EncodedCommand",
        &encoded,
    ]
    .map(str::to_owned);
    let program = job_runner::system_program(r"WindowsPowerShell\v1.0\powershell.exe");
    let output = Mutex::new((Vec::new(), Vec::new()));
    let outcome = job_runner::run(
        Invocation::Direct(&program.to_string_lossy(), &args),
        None,
        Duration::from_secs(12),
        false,
        &AtomicBool::new(false),
        |level, line| {
            let mut output = output.lock().unwrap();
            if level == "stdout" {
                output.0.push(line.to_owned());
            } else {
                output.1.push(line.to_owned());
            }
        },
    )
    .map_err(|err| err.to_string())?;
    let (stdout, stderr) = output.into_inner().unwrap();
    match outcome {
        Outcome::Exit(0) => Ok(stdout),
        Outcome::Timeout => Err("查询或切换蓝牙超时".into()),
        _ => Err(format!(
            "蓝牙操作失败：{}",
            stderr.join(" ").chars().take(500).collect::<String>()
        )),
    }
}

fn active_bluetooth() -> Result<Vec<String>> {
    let lines = run_radio(
        r#"
$devices = Await ($deviceType::FindAllAsync($radioType::GetDeviceSelector())) $collectionType
foreach ($device in $devices) {
    $radio = Await ($radioType::FromIdAsync($device.Id)) $radioType
    if ($radio.Kind -eq 'Bluetooth' -and $radio.State -eq 'On') {
        'RADIO:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($device.Id))
    }
}
"#,
    )?;
    Ok(lines
        .iter()
        .filter_map(|line| line.strip_prefix("RADIO:"))
        .filter(|id| STANDARD.decode(id).is_ok())
        .map(str::to_owned)
        .collect())
}

fn set_bluetooth(id: &str, on: bool) -> Result<()> {
    let state = if on { "On" } else { "Off" };
    run_radio(&format!(r#"
if ((Await ($radioType::RequestAccessAsync()) $accessType) -ne 'Allowed') {{ throw 'Radio access denied' }}
$id = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{id}'))
$radio = Await ($radioType::FromIdAsync($id)) $radioType
if (!$radio -or $radio.Kind -ne 'Bluetooth') {{ throw 'Bluetooth radio unavailable' }}
if ($radio.State -ne '{state}') {{
    if ((Await ($radio.SetStateAsync('{state}')) $accessType) -ne 'Allowed') {{ throw 'Radio change denied' }}
    for ($i = 0; $i -lt 20 -and $radio.State -ne '{state}'; $i++) {{ Start-Sleep -Milliseconds 100 }}
    if ($radio.State -ne '{state}') {{ throw 'Bluetooth did not reach requested state' }}
}}
"#)).map(|_| ())
}

type Undo = (&'static str, Box<dyn FnOnce() -> Result<()>>);

pub struct EnvironmentSession<'a> {
    undo: Vec<Undo>,
    log: &'a dyn Fn(&str, &str),
}

impl<'a> EnvironmentSession<'a> {
    pub fn enter(config: &EnvironmentGuardConfig, log: &'a dyn Fn(&str, &str)) -> Result<Self> {
        if config.check_resolution {
            check_resolution(config, primary_resolution(), log)?;
        }
        let mut session = Self {
            undo: Vec::new(),
            log,
        };
        if config.mute_during_run {
            match AudioEndpoint::open().and_then(|endpoint| Ok((endpoint.muted()?, endpoint))) {
                Ok((muted, endpoint)) => {
                    let result = if muted {
                        Ok(())
                    } else {
                        endpoint.set_muted(true)
                    };
                    session
                        .undo
                        .push(("系统静音", Box::new(move || endpoint.set_muted(muted))));
                    match result {
                        Ok(()) => log("info", "系统静音已启用"),
                        Err(err) => log("warning", &format!("启用系统静音失败：{err}")),
                    }
                }
                Err(err) => log("warning", &format!("跳过静音：{err}")),
            }
        }
        if config.disable_hdr_during_run {
            match hdr_targets() {
                Ok((targets, errors)) => {
                    for error in errors {
                        log("warning", &format!("跳过 HDR 探测：{error}"));
                    }
                    if !targets.iter().any(|target| target.enabled) {
                        log("info", "未发现已开启 HDR 的显示目标");
                    }
                    for target in targets.into_iter().filter(|target| target.enabled) {
                        session.change("HDR", || target.set(false), move || target.set(true));
                    }
                }
                Err(err) => log("warning", &format!("跳过 HDR 探测：{err}")),
            }
        }
        if config.disable_bluetooth_during_run {
            match active_bluetooth() {
                Ok(radios) if radios.is_empty() => log("info", "未发现已开启的蓝牙适配器"),
                Ok(radios) => {
                    for id in radios {
                        let original = id.clone();
                        session.change(
                            "蓝牙",
                            || set_bluetooth(&id, false),
                            move || set_bluetooth(&original, true),
                        );
                    }
                }
                Err(err) => log("warning", &format!("跳过蓝牙探测：{err}")),
            }
        }
        Ok(session)
    }

    fn change(
        &mut self,
        name: &'static str,
        apply: impl FnOnce() -> Result<()>,
        undo: impl FnOnce() -> Result<()> + 'static,
    ) {
        // A timed-out device call can already have applied the change.
        self.undo.push((name, Box::new(undo)));
        match apply() {
            Ok(()) => (self.log)("info", &format!("已关闭{name}")),
            Err(err) => (self.log)("warning", &format!("关闭{name}失败：{err}")),
        }
    }

    pub fn restore(&mut self) {
        while let Some((name, undo)) = self.undo.pop() {
            match undo() {
                Ok(()) => (self.log)("info", &format!("已恢复{name}")),
                Err(err) => (self.log)("warning", &format!("恢复{name}失败：{err}")),
            }
        }
    }
}

impl Drop for EnvironmentSession<'_> {
    fn drop(&mut self) {
        self.restore();
    }
}

#[derive(Serialize)]
pub struct EnvironmentStatus {
    resolution: Option<Resolution>,
    muted: Option<bool>,
    hdr_enabled: Option<bool>,
    hdr_supported: Option<bool>,
    wake_task: Option<crate::system_ops::WakeTaskStatus>,
    errors: Vec<String>,
}

pub fn status() -> EnvironmentStatus {
    let mut errors = Vec::new();
    let mut probe_error = |name: &str, err: String| errors.push(format!("{name}：{err}"));
    let resolution = primary_resolution()
        .inspect_err(|err| probe_error("分辨率", err.clone()))
        .ok();
    let muted = AudioEndpoint::open()
        .and_then(|endpoint| endpoint.muted())
        .inspect_err(|err| probe_error("静音", err.to_string()))
        .ok();
    let (hdr_enabled, hdr_supported) = match hdr_targets() {
        Ok((targets, display_errors)) => {
            let complete = !targets.is_empty() && display_errors.is_empty();
            for err in display_errors {
                probe_error("HDR", err);
            }
            let enabled = targets.iter().any(|target| target.enabled);
            let supported = targets.iter().any(|target| target.supported);
            (
                (enabled || complete).then_some(enabled),
                (supported || complete).then_some(supported),
            )
        }
        Err(err) => {
            probe_error("HDR", err);
            (None, None)
        }
    };
    let wake_task = crate::system_ops::get_wake_task_status()
        .inspect_err(|err| probe_error("计划任务", err.clone()))
        .ok();
    EnvironmentStatus {
        resolution,
        muted,
        hdr_enabled,
        hdr_supported,
        wake_task,
        errors,
    }
}

struct ScreenCapture {
    screen: HDC,
    memory: HDC,
    bitmap: HBITMAP,
}

impl Drop for ScreenCapture {
    fn drop(&mut self) {
        unsafe {
            if !self.memory.is_null() {
                DeleteDC(self.memory);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            ReleaseDC(null_mut(), self.screen);
        }
    }
}

pub fn capture_png(output: impl Write) -> Result<()> {
    let Resolution { width, height } = primary_resolution()?;
    let pixels = u64::from(width) * u64::from(height);
    if pixels > 64 * 1024 * 1024 {
        return Err("屏幕尺寸超出截图范围".into());
    }
    let (w, h) = (width as i32, height as i32);
    let screen = unsafe { GetDC(null_mut()) };
    if screen.is_null() {
        return Err("无法获取屏幕设备上下文".into());
    }
    let mut capture = ScreenCapture {
        screen,
        memory: null_mut(),
        bitmap: null_mut(),
    };
    capture.memory = unsafe { CreateCompatibleDC(screen) };
    capture.bitmap = unsafe { CreateCompatibleBitmap(screen, w, h) };
    if capture.memory.is_null() || capture.bitmap.is_null() {
        return Err("无法分配截图位图".into());
    }
    let previous = unsafe { SelectObject(capture.memory, capture.bitmap) };
    if previous.is_null() {
        return Err("无法选入截图位图".into());
    }
    let copied = unsafe {
        BitBlt(
            capture.memory,
            0,
            0,
            w,
            h,
            screen,
            0,
            0,
            SRCCOPY | CAPTUREBLT,
        )
    };
    unsafe {
        SelectObject(capture.memory, previous);
    }
    if copied == 0 {
        return Err("无法复制主屏画面".into());
    }
    let mut pixels = vec![0u8; pixels as usize * 4];
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        },
        ..Default::default()
    };
    let lines = unsafe {
        GetDIBits(
            screen,
            capture.bitmap,
            0,
            height,
            pixels.as_mut_ptr().cast(),
            &mut info,
            DIB_RGB_COLORS,
        )
    };
    if lines != h {
        return Err("无法读取截图像素".into());
    }
    for pixel in pixels.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
        pixel[3] = 255;
    }
    drop(capture);
    let mut encoder = png::Encoder::new(output, width, height);
    encoder.set_color(png::ColorType::Rgba);
    let mut writer = encoder.write_header().map_err(|err| err.to_string())?;
    writer
        .write_image_data(&pixels)
        .map_err(|err| err.to_string())?;
    writer.finish().map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::RefCell,
        panic::{catch_unwind, AssertUnwindSafe},
        rc::Rc,
    };

    #[test]
    fn resolution_policy_warns_or_aborts_and_accepts_matching_dimensions() {
        let mut config = EnvironmentGuardConfig::default();
        let warnings = RefCell::new(Vec::new());
        let log = |level: &str, message: &str| {
            warnings
                .borrow_mut()
                .push((level.to_owned(), message.to_owned()))
        };
        let actual = Resolution {
            width: 2560,
            height: 1440,
        };
        assert!(check_resolution(&config, Ok(actual), &log).is_ok());
        assert_eq!(warnings.borrow()[0].0, "warning");
        assert!(warnings.borrow()[0].1.contains("2560×1440"));
        config.resolution_mismatch_policy = "abort".into();
        assert!(check_resolution(&config, Ok(actual), &log).is_err());
        assert!(check_resolution(&config, Err("不可用".into()), &log).is_err());
        assert!(check_resolution(
            &config,
            Ok(Resolution {
                width: 1920,
                height: 1080
            }),
            &log
        )
        .is_ok());
        assert_eq!(warnings.borrow().len(), 1);
    }

    #[test]
    fn restores_in_reverse_order_even_if_one_change_reports_failure() {
        let events = Rc::new(RefCell::new(Vec::new()));
        let log = |_: &str, _: &str| ();
        let mut session =
            EnvironmentSession::enter(&EnvironmentGuardConfig::default(), &log).unwrap();
        let audio = events.clone();
        session.change(
            "音量",
            || {
                events.borrow_mut().push("mute");
                Ok(())
            },
            move || {
                audio.borrow_mut().push("unmute");
                Ok(())
            },
        );
        let radio = events.clone();
        session.change(
            "蓝牙",
            || {
                events.borrow_mut().push("off");
                Err("timeout".into())
            },
            move || {
                radio.borrow_mut().push("on");
                Err("device missing".into())
            },
        );
        assert_eq!(*events.borrow(), ["mute", "off"]);
        session.restore();
        session.restore();
        drop(session);
        assert_eq!(*events.borrow(), ["mute", "off", "on", "unmute"]);
    }

    #[test]
    fn drop_restores_when_run_unwinds() {
        let restored = Rc::new(std::cell::Cell::new(false));
        let undo = restored.clone();
        let result = catch_unwind(AssertUnwindSafe(move || {
            let log = |_: &str, _: &str| ();
            let mut session =
                EnvironmentSession::enter(&EnvironmentGuardConfig::default(), &log).unwrap();
            session.change(
                "测试设备",
                || Ok(()),
                move || {
                    undo.set(true);
                    Ok(())
                },
            );
            panic!("模拟运行退出");
        }));
        assert!(result.is_err());
        assert!(restored.get());
    }
}
