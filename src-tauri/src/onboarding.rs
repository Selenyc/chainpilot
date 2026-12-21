//! User-initiated desktop actions. No arbitrary command or URL from the WebView.
use crate::{
    avatars, blocking,
    config::{Config, Paths, Result, ScheduleConfig},
    engine::{Engine, Trigger},
    job_runner,
    setup::{self, catalog},
    system_ops,
};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tauri::State;

fn ordinary_profile() -> Result<()> {
    if std::env::var_os("CHAINPILOT_CONFIG_DIR").is_some()
        || std::env::var_os("CHAINPILOT_LOG_DIR").is_some()
    {
        return Err("测试配置不能申请系统授权。".into());
    }
    Ok(())
}

#[tauri::command]
pub fn manual_access(
    trigger: Trigger,
    step_id: Option<String>,
    engine: State<'_, Arc<Engine>>,
) -> Result<Option<String>> {
    if trigger == Trigger::Schedule {
        return Err("定时由系统执行。".into());
    }
    engine.access_request(trigger, step_id.as_deref())
}

#[tauri::command]
pub async fn run_once(
    trigger: Trigger,
    step_id: Option<String>,
    confirmed: String,
    engine: State<'_, Arc<Engine>>,
) -> Result<()> {
    ordinary_profile()?;
    if !system_ops::can_elevate() {
        return Err("当前 Windows 账户没有管理员资格。请切换到有管理员权限的账户。".into());
    }
    let engine = engine.inner().clone();
    blocking(move || engine.run_once(trigger, step_id, confirmed)).await
}

pub fn manual_worker(args: &[OsString]) -> i32 {
    let [_, mode, digest] = args else { return 2 };
    if ordinary_profile().is_err() || system_ops::is_standard_process() {
        return 2;
    }
    let (Some(mode), Some(digest)) = (mode.to_str(), digest.to_str()) else {
        return 2;
    };
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return 2;
    }
    let Ok(sid) = system_ops::current_user_sid() else {
        return 2;
    };
    let Ok(paths) = Paths::discover() else {
        return 2;
    };
    let Ok(_session) = setup::session_lock(&paths.config_dir) else {
        return 3;
    };
    let Ok(engine) = Engine::new(paths, |_| {}) else {
        return 2;
    };
    if let Err(e) = engine.start_confirmed(mode, digest, &sid) {
        return if e.contains("已改变") { 2 } else { 3 };
    }
    if engine.wait_for_companion_run().is_ok() {
        0
    } else {
        4
    }
}

#[tauri::command]
pub async fn configure_auto(
    expected: Config,
    schedule: ScheduleConfig,
    replace_existing: bool,
    engine: State<'_, Arc<Engine>>,
) -> Result<system_ops::WakeTaskStatus> {
    ordinary_profile()?;
    if schedule.allow_elevated && !system_ops::can_elevate() {
        return Err("当前账户无法自动以管理员身份运行。请改用手动模式。".into());
    }
    let engine = engine.inner().clone();
    blocking(move || engine.configure_auto(expected, schedule, replace_existing)).await
}

fn item(
    config: &Config,
    id: &str,
    game: Option<PathBuf>,
    tool: Option<PathBuf>,
) -> Result<catalog::Match> {
    let paths = |path: Option<PathBuf>| path.into_iter().map(|p| (id.to_string(), p)).collect();
    setup::guide_with(config, paths(game), paths(tool))?
        .into_iter()
        .find(|i| i.id == id)
        .ok_or("没有找到这款游戏。".into())
}

#[tauri::command]
pub async fn find_game(
    window: tauri::WebviewWindow,
    id: String,
    game: Option<PathBuf>,
    tool: Option<PathBuf>,
    pick: Option<String>,
    engine: State<'_, Arc<Engine>>,
) -> Result<Option<catalog::Match>> {
    let entry = catalog::entries()
        .into_iter()
        .find(|i| i.id == id)
        .ok_or("未支持该游戏")?;
    let mut game = game;
    let mut tool = tool;
    if let Some(kind) = pick {
        let assistant = kind == "tool";
        let names = if assistant {
            "*.exe".to_string()
        } else {
            entry.game_files.join(";")
        };
        let title = if assistant {
            format!("选择 {} 的启动程序", entry.tool)
        } else {
            format!("选择 {} 的游戏程序", entry.name)
        };
        let filter = format!(
            "{} ({names})\0{names}\0\0",
            if assistant { &entry.tool } else { &entry.name }
        );
        let (tx, mut rx) = tauri::async_runtime::channel(1);
        let owner = window.clone();
        window
            .run_on_main_thread(move || {
                let result = owner
                    .hwnd()
                    .map_err(|e| e.to_string())
                    .and_then(|hwnd| avatars::pick_file(hwnd.0, &title, &filter));
                let _ = tx.try_send(result);
            })
            .map_err(|e| e.to_string())?;
        let Some(path) = rx.recv().await.ok_or("窗口已关闭")?? else {
            return Ok(None);
        };
        let path = PathBuf::from(path);
        if !catalog::local(&path) || !catalog::fixed_local_file(&path) {
            return Err("请选择本机硬盘里的程序。".into());
        }
        if assistant {
            tool = Some(
                path.ancestors()
                    .skip(1)
                    .take(6)
                    .find(|p| entry.build(p).is_some())
                    .ok_or("这个文件夹里没找到对应的助手，请选择解压后的助手程序。")?
                    .to_owned(),
            );
        } else {
            game = Some(path);
        }
    }
    let config = engine.snapshot().config;
    blocking(move || item(&config, &id, game, tool).map(Some)).await
}

#[tauri::command]
pub async fn open_assistant(id: String, engine: State<'_, Arc<Engine>>) -> Result<()> {
    let config = engine.snapshot().config;
    if !system_ops::is_standard_process() {
        return Err("请在普通窗口中打开助手。".into());
    }
    blocking(move || {
        let found = item(&config, &id, None, None)?;
        if !config.steps.iter().any(|s| {
            s.id == format!("cp.{id}")
                && s.setup_game.is_some()
                && found
                    .step
                    .as_ref()
                    .is_some_and(|detected| s.command.eq_ignore_ascii_case(&detected.command))
        }) {
            return Err("助手位置发生变化，请重新连接。".into());
        }
        let [root] = found.tools.as_slice() else {
            return Err("请先选好助手。".into());
        };
        let names: &[&str] = match id.as_str() {
            "zzz" => &["OneDragon-Launcher.exe", "OneDragon-RuntimeLauncher.exe"],
            "genshin" => &["BetterGI.exe"],
            "starrail" => &[
                "March7th Launcher.exe",
                "March7thLauncher.exe",
                "March7th Assistant.exe",
            ],
            "ww" => &["ok-ww.exe"],
            "nte" => &["ok-nte.exe", "data/apps/ok-nte/working/ok-nte.exe"],
            "bh3" => &["mab.exe"],
            _ => return Err("不支持的助手".into()),
        };
        for name in names {
            let path = root.join(name);
            if catalog::local(&path)
                && catalog::regular(&path, false)
                && catalog::fixed_local_file(&path)
            {
                return system_ops::open_assistant(&path);
            }
        }
        system_ops::open_path(root)?;
        Err("已打开助手文件夹，请双击里面的启动器。".into())
    })
    .await
}

// The existing verified downloader only receives pinned metadata from the compiled catalog.
// No execution-policy changes. Filenames and game paths are data, never PowerShell source.
fn download(found: &catalog::Match, destination: &Path) -> Result<()> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let base = dir.path();
    let data = serde_json::json!({"id":found.id,"games":found.games,"markers":found.markers,
        "release":found.release,"destination":destination});
    std::fs::write(base.join("item.json"), data.to_string()).map_err(|e| e.to_string())?;
    std::fs::write(
        base.join("Deployment.psm1"),
        format!(
            "\u{feff}{}",
            include_str!("../../setup/Deployment.psm1").trim_start_matches('\u{feff}')
        ),
    )
    .map_err(|e| e.to_string())?;
    let ps7 = Path::new(r"C:\Program Files\PowerShell\7\pwsh.exe");
    let program = if ps7.is_file() {
        ps7.to_owned()
    } else {
        job_runner::system_program(r"WindowsPowerShell\v1.0\powershell.exe")
    };
    let args = [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        r#"
        $ErrorActionPreference='Stop'
        $ProgressPreference='SilentlyContinue'
        Import-Module -Name .\Deployment.psm1 -DisableNameChecking
        $item = [IO.File]::ReadAllText((Join-Path $PWD 'item.json')) | ConvertFrom-Json
        Install-Assistant -Item $item -Asset $item.release -Destination $item.destination
    "#,
    ]
    .map(String::from);
    let result = job_runner::run_observed(
        job_runner::Invocation::Direct(program.to_str().ok_or("无法打开下载工具")?, &args),
        Some(base),
        Duration::from_secs(1200),
        false,
        &std::sync::atomic::AtomicBool::new(false),
        |_, _| {},
        || {},
    )
    .map_err(|e| e.to_string())?;
    match result {
        job_runner::Outcome::Exit(0) => Ok(()),
        job_runner::Outcome::Timeout => Err("下载超时。请重试，或选择已安装的助手。".into()),
        _ => Err("助手未能下载、校验或解压。可以重试，或选择已安装的助手。".into()),
    }
}

#[tauri::command]
pub async fn install_tool(
    id: String,
    game: PathBuf,
    engine: State<'_, Arc<Engine>>,
) -> Result<catalog::Match> {
    let config = engine.snapshot().config;
    if !system_ops::is_standard_process() {
        return Err("请用普通权限打开ChainPilot再下载。".into());
    }
    blocking(move || {
        static INSTALL: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _lock = INSTALL.try_lock().map_err(|_| "已有助手正在下载。")?;
        let found = item(&config, &id, Some(game.clone()), None)?;
        if !found.tools.is_empty() || !catalog::fixed_local_file(&game) {
            return Err("请重新检查已有助手和游戏位置。".into());
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let parent = exe.parent().ok_or("找不到ChainPilot目录")?.join("assistants");
        std::fs::create_dir_all(&parent)
            .map_err(|_| "这里无法保存助手，请把ChainPilot放在个人文件夹里再试。")?;
        let dest = parent.join(&id);
        if !catalog::fixed_local_file(&dest) || dest.try_exists().unwrap_or(true) {
            return Err("已保留原有助手文件夹。请选择已安装的助手。".into());
        }
        download(&found, &dest)?;
        item(&config, &id, Some(game), Some(dest))
    })
    .await
}
