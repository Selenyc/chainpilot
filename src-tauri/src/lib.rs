mod config;
mod engine;
mod job_runner;
mod scheduler;
mod system_ops;

use config::{Config, NotificationConfig, Paths, Result};
use engine::{Engine, Event, Snapshot, Trigger};
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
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
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !args.iter().any(|arg| arg == "--minimized") {
                show(app);
            }
        }))
        .setup(|app| {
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
            thread::spawn(move || loop {
                engine.tick(chrono::Local::now());
                thread::sleep(Duration::from_secs(2));
            });
            if !std::env::args_os().any(|arg| arg == "--minimized") {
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
            start_run,
            abort_run,
            cancel_post_action,
            clear_logs,
            open_log_dir,
            open_config_dir,
            open_history_log,
            test_notification
        ])
        .run(tauri::generate_context!())
        .expect("ChainPilot desktop runtime failed");
}
