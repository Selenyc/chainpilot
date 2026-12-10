mod artifacts;
mod avatars;
mod config;
mod engine;
mod env_guard;
mod history;
mod job_runner;
mod scheduler;
mod system_ops;

use config::{Config, NotificationConfig, Paths, Result};
use engine::{Engine, Event, Snapshot, Trigger};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn visible_error(app: &AppHandle, message: String) {
    show(app);
    let _ = app.emit("chainpilot:error", message);
}

fn send_desktop(app: &AppHandle, message: &str, generation: &Arc<AtomicU64>) -> Result<()> {
    let window = app.get_webview_window("main").ok_or("主窗口不可用")?;
    let hwnd = window.hwnd().map_err(|err| err.to_string())?.0 as usize;
    system_ops::desktop_alert(hwnd, "ChainPilot · 链航", message)?;
    let ticket = generation.fetch_add(1, Ordering::AcqRel) + 1;
    let generation = generation.clone();
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(15));
        let _ = app.run_on_main_thread(move || {
            if generation.load(Ordering::Acquire) == ticket {
                system_ops::remove_alert(hwnd);
            }
        });
    });
    Ok(())
}

#[tauri::command]
fn get_state(engine: State<'_, Arc<Engine>>) -> Snapshot {
    engine.snapshot()
}

#[tauri::command]
fn save_config(config: Config, engine: State<'_, Arc<Engine>>) -> Result<()> {
    engine.save(config)
}

fn apply_window_theme(window: &tauri::WebviewWindow, theme: &str) -> Result<()> {
    let preferred = match theme {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    window.set_theme(preferred).map_err(|err| err.to_string())?;

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Graphics::{
            Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE},
            Gdi::{RedrawWindow, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW},
        };
        let hwnd = window.hwnd().map_err(|err| err.to_string())?.0;
        // Tao continues to handle OS theme changes once the preference is reset.
        let effective = preferred
            .map_or_else(|| window.theme(), Ok)
            .map_err(|err| err.to_string())?;
        let dark = i32::from(effective == tauri::Theme::Dark);
        unsafe {
            let status = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                (&raw const dark).cast(),
                std::mem::size_of_val(&dark) as u32,
            );
            // Older Windows versions fall back to Tao's native theme handling.
            if status >= 0 {
                RedrawWindow(
                    hwnd,
                    std::ptr::null(),
                    std::ptr::null_mut(),
                    RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW,
                );
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn set_window_theme(theme: String, window: tauri::WebviewWindow) -> Result<()> {
    apply_window_theme(&window, &theme)
}

#[tauri::command]
async fn read_step_avatar(path: String, engine: State<'_, Arc<Engine>>) -> Result<String> {
    let config = engine.paths.config_dir.clone();
    blocking(move || avatars::read(&config, path.as_ref())).await
}

#[tauri::command]
async fn pick_step_avatar(
    window: tauri::WebviewWindow,
    step_id: String,
    engine: State<'_, Arc<Engine>>,
) -> Result<Option<String>> {
    let config = engine.paths.config_dir.clone();
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let owner = window.clone();
    // Enter the native modal loop after returning from the WebView2 IPC callback.
    window
        .run_on_main_thread(move || {
            let result = owner
                .hwnd()
                .map_err(|err| err.to_string())
                .and_then(|hwnd| avatars::pick(hwnd.0));
            let _ = sender.try_send(result);
        })
        .map_err(|err| err.to_string())?;
    let selected = receiver
        .recv()
        .await
        .ok_or_else(|| "图片选择窗口已关闭".to_string())??;
    blocking(move || {
        selected
            .map(|path| avatars::import(&config, path.as_ref(), &step_id))
            .transpose()
    })
    .await
}

#[tauri::command]
async fn extract_exe_icon(
    exe_path: String,
    step_id: String,
    working_dir: Option<String>,
    engine: State<'_, Arc<Engine>>,
) -> Result<String> {
    let config_dir = engine.paths.config_dir.clone();
    blocking(move || {
        let cwd = working_dir
            .as_deref()
            .map(std::path::Path::new)
            .unwrap_or(&config_dir);
        let exe = job_runner::resolve(&exe_path, Some(cwd)).map_err(|err| err.to_string())?;
        avatars::extract(&config_dir, &exe, &step_id)
    })
    .await
}

#[tauri::command]
fn start_run(
    trigger: Trigger,
    step_id: Option<String>,
    engine: State<'_, Arc<Engine>>,
) -> Result<()> {
    if trigger == Trigger::Schedule {
        return Err("定时运行由内置调度器触发".into());
    }
    engine.inner().start(trigger, step_id)
}

#[tauri::command]
fn abort_run(engine: State<'_, Arc<Engine>>) {
    engine.abort();
}

#[tauri::command]
fn cancel_post_action(engine: State<'_, Arc<Engine>>) {
    engine.cancel_post();
}

#[tauri::command]
fn clear_logs(engine: State<'_, Arc<Engine>>) -> u64 {
    engine.clear_logs()
}

#[tauri::command]
fn open_log_dir(engine: State<'_, Arc<Engine>>) -> Result<()> {
    system_ops::open_path(&engine.paths.log_dir)
}

#[tauri::command]
fn open_config_dir(engine: State<'_, Arc<Engine>>) -> Result<()> {
    system_ops::open_path(&engine.paths.config_dir)
}

#[tauri::command]
fn open_history_log(id: String, engine: State<'_, Arc<Engine>>) -> Result<()> {
    let path = engine.history_log(&id)?;
    if !path.is_file() {
        return Err("日志文件已移动或删除".into());
    }
    system_ops::open_path(&path)
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
fn get_matrix_history(days: Option<u32>, engine: State<'_, Arc<Engine>>) -> history::MatrixHistory {
    engine.matrix_history(days)
}

#[tauri::command]
async fn read_screenshot_base64(path: String, engine: State<'_, Arc<Engine>>) -> Result<String> {
    let directory = engine.paths.screenshot_dir.clone();
    blocking(move || artifacts::read_screenshot(&directory, path.as_ref())).await
}

fn history_artifact_path(
    engine: &Engine,
    path: Option<String>,
    run_id: Option<String>,
) -> Result<std::path::PathBuf> {
    match (path, run_id) {
        (Some(path), _) => Ok(path.into()),
        (None, Some(id)) => engine.history_log(&id),
        _ => Err("缺少日志路径或运行记录 ID".into()),
    }
}

#[tauri::command]
async fn read_step_log(
    path: Option<String>,
    tail_lines: Option<usize>,
    run_id: Option<String>,
    engine: State<'_, Arc<Engine>>,
) -> Result<String> {
    let directory = engine.paths.log_dir.clone();
    let path = history_artifact_path(&engine, path, run_id)?;
    blocking(move || artifacts::read_log(&directory, &path, tail_lines)).await
}

#[tauri::command]
async fn reveal_step_log(
    path: Option<String>,
    run_id: Option<String>,
    engine: State<'_, Arc<Engine>>,
) -> Result<()> {
    let directory = engine.paths.log_dir.clone();
    let path = history_artifact_path(&engine, path, run_id)?;
    blocking(move || {
        let _file = artifacts::open_artifact(&directory, &path, "log")?;
        system_ops::reveal_file(&path)
    })
    .await
}

#[tauri::command]
async fn get_environment_status() -> Result<env_guard::EnvironmentStatus> {
    blocking(|| Ok(env_guard::status())).await
}

#[tauri::command]
async fn get_wake_task_status() -> Result<system_ops::WakeTaskStatus> {
    blocking(system_ops::get_wake_task_status).await
}

#[tauri::command]
async fn register_wake_task(
    time: String,
    days_of_week: Vec<u8>,
) -> Result<system_ops::WakeTaskStatus> {
    blocking(move || system_ops::register_wake_task(&time, &days_of_week)).await
}

#[tauri::command]
async fn remove_wake_task() -> Result<system_ops::WakeTaskStatus> {
    blocking(system_ops::remove_wake_task).await
}

#[tauri::command]
async fn test_notification(config: NotificationConfig, app: AppHandle) -> Result<()> {
    let notify = system_ops::Notification::sample();
    if !config.desktop_enabled && config.webhook_url.trim().is_empty() {
        return Err("请先启用桌面通知或填写 Webhook URL".into());
    }
    let desktop = config.desktop_enabled;
    let webhook =
        tauri::async_runtime::spawn_blocking(move || system_ops::send_webhook(&config, &notify))
            .await
            .map_err(|err| err.to_string())?;
    if desktop {
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let result = send_desktop(
                &handle,
                "ChainPilot 测试通知",
                &handle.state::<Arc<AtomicU64>>(),
            );
            let _ = sender.send(result);
        })
        .map_err(|err| err.to_string())?;
        let desktop = tauri::async_runtime::spawn_blocking(move || {
            receiver.recv_timeout(Duration::from_secs(5))
        })
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())?;
        desktop?;
    }
    webhook
}

pub fn run() {
    let cold_scheduled = std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--run-scheduled");
    let allow_scheduling = system_ops::is_standard_process();
    if cold_scheduled && !allow_scheduling {
        // Old task definitions may still request elevation. Never run their schedules.
        return;
    }
    let scheduled = Arc::new(AtomicBool::new(cold_scheduled));
    let forwarded = scheduled.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(move |app, args, _| {
            if args.iter().skip(1).any(|arg| arg == "--run-scheduled") {
                if allow_scheduling {
                    forwarded.store(true, Ordering::Release);
                }
            } else if !args.iter().any(|arg| arg == "--minimized") {
                show(app);
            }
        }))
        .setup(move |app| {
            let handle = app.handle().clone();
            let generation = Arc::new(AtomicU64::new(0));
            app.manage(generation.clone());
            let engine = Engine::new(
                Paths::discover().map_err(std::io::Error::other)?,
                move |event| match event {
                    Event::Changed => {
                        let _ = handle.emit("chainpilot:changed", ());
                    }
                    Event::Log(line) => {
                        let _ = handle.emit("chainpilot:log", line);
                    }
                    Event::Desktop(message) => {
                        let app = handle.clone();
                        let generation = generation.clone();
                        let _ = handle.run_on_main_thread(move || {
                            if let Err(error) = send_desktop(&app, &message, &generation) {
                                let _ = app.emit("chainpilot:error", error);
                            }
                        });
                    }
                },
            )
            .map_err(std::io::Error::other)?;
            if let Some(window) = app.get_webview_window("main") {
                apply_window_theme(&window, &engine.ui_theme()).map_err(std::io::Error::other)?;
            }
            app.manage(engine.clone());
            let run = MenuItem::with_id(app, "run", "立即运行全部", true, None::<&str>)?;
            let abort = MenuItem::with_id(app, "abort", "中止任务", true, None::<&str>)?;
            let window = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&run, &abort, &window, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main")
                .menu(&menu)
                .tooltip("ChainPilot · 链航")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let engine = app.state::<Arc<Engine>>();
                    match event.id().as_ref() {
                        "run" => {
                            if let Err(error) = engine.inner().start(Trigger::Manual, None) {
                                visible_error(app, error);
                            }
                        }
                        "abort" => {
                            engine.abort();
                            engine.cancel_post();
                        }
                        "show" => show(app),
                        "quit" => {
                            engine.begin_quit();
                            let app = app.clone();
                            let engine = engine.inner().clone();
                            thread::spawn(move || {
                                while engine.busy() {
                                    thread::sleep(Duration::from_millis(100));
                                }
                                let handle = app.clone();
                                let _ = app.run_on_main_thread(move || {
                                    if let Some(window) = handle.get_webview_window("main") {
                                        if let Ok(hwnd) = window.hwnd() {
                                            system_ops::remove_alert(hwnd.0 as usize);
                                        }
                                    }
                                    handle.exit(0);
                                });
                            });
                        }
                        _ => (),
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            let scheduled = scheduled.clone();
            if allow_scheduling {
                thread::spawn(move || loop {
                    let now = chrono::Local::now();
                    if scheduled.swap(false, Ordering::AcqRel) {
                        engine.wake_scheduled(now);
                    }
                    engine.tick(now);
                    thread::sleep(Duration::from_secs(2));
                });
            }
            if !cold_scheduled && !std::env::args_os().any(|arg| arg == "--minimized") {
                show(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            save_config,
            set_window_theme,
            read_step_avatar,
            pick_step_avatar,
            extract_exe_icon,
            start_run,
            abort_run,
            cancel_post_action,
            clear_logs,
            open_log_dir,
            open_config_dir,
            open_history_log,
            test_notification,
            get_matrix_history,
            read_screenshot_base64,
            read_step_log,
            reveal_step_log,
            get_environment_status,
            get_wake_task_status,
            register_wake_task,
            remove_wake_task
        ])
        .run(tauri::generate_context!())
        .expect("ChainPilot desktop runtime failed");
}
