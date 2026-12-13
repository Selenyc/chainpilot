//! Local setup API for the desktop guide and the PowerShell bootstrap.
//! Only explicit health checks may query an already configured local m7a.exe.
//! Never include the user's command arguments or webhook secrets in reports.
mod catalog;
pub mod diagnostics;
use crate::{
    config::{self, Config, Result},
    job_runner, system_ops,
};
pub use catalog::{game_id, interactive, trial_allowed};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    fs::{self, File, OpenOptions},
    io::Write,
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    #[default]
    Inspect,
    Apply,
    Repair,
    Rollback,
    Wake,
    RemoveWake,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Request {
    mode: Mode,
    roots: Vec<PathBuf>,
    games: BTreeMap<String, PathBuf>,
    tools: BTreeMap<String, PathBuf>,
    select: Vec<String>,
    ready: Vec<String>,
    time: Option<String>,
    weekdays: Option<Vec<u8>>,
    tool_root: Option<PathBuf>,
    isolated: bool,
    append: bool,
    enable_schedule: bool,
    allow_elevated: bool,
    check_status: bool,
    replace_wake: bool,
}

pub fn lock(dir: &Path) -> Result<File> {
    file_lock(dir, "setup.lock", 0)
}

// A desktop session and an elevated wake worker can coexist. Both exclude setup writes.
pub fn session_lock(dir: &Path) -> Result<File> {
    file_lock(
        dir,
        "setup.lock",
        windows_sys::Win32::Storage::FileSystem::FILE_SHARE_WRITE,
    )
}

pub fn run_lock(dir: &Path) -> Result<File> {
    file_lock(dir, "run.lock", 0).map_err(|_| "另一个链航实例正在运行或配置目录不可写".into())
}

fn file_lock(dir: &Path, name: &str, share: u32) -> Result<File> {
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(share)
        .open(dir.join(name))
        .map_err(|_| "配置目录被占用或不可写，请先从托盘退出链航".into())
}

fn hash(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect()
}

fn read_config(path: &Path) -> Result<(Value, Vec<u8>)> {
    match fs::read(path) {
        Ok(bytes) => {
            let raw: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "原配置不是有效的 UTF-8 JSON，已停止，未覆盖")?;
            validated(&raw)?;
            Ok((raw, bytes))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok((json!(Config::default()), Vec::new()))
        }
        Err(e) => Err(e.to_string()),
    }
}

fn validated(value: &Value) -> Result<Config> {
    if !value.is_object() {
        return Err("配置文件必须是 JSON 对象".into());
    }
    let config: Config = serde_json::from_value(value.clone())
        .map_err(|_| "配置格式不兼容，请先备份并检查原配置")?;
    config.validate()?;
    Ok(config)
}

fn commit(path: &Path, before: &[u8], value: &Value) -> Result<()> {
    validated(value)?;
    let dir = path.parent().ok_or("缺少配置目录")?;
    let mut bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    temp.write_all(&bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    let rollback = dir.join("setup-backups").join(hash(&bytes));
    fs::create_dir_all(&rollback).map_err(|e| e.to_string())?;
    // A new installation has no previous file; rollback returns it to defaults.
    let old = if before.is_empty() {
        json!(Config::default())
    } else {
        serde_json::from_slice(before).map_err(|_| "无法保存旧配置")?
    };
    if read_config(path)?.1 != before {
        return Err("配置已被其他程序修改，请重新检查".into());
    }
    config::write_json(&rollback.join("config.json"), &old)?;
    temp.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn plan(raw: &mut Value, req: &Request, found: &[catalog::Match]) -> Result<Vec<String>> {
    let cfg = validated(raw)?;
    let mut changed = Vec::new();
    if req.allow_elevated {
        if !(req.mode == Mode::Wake || req.mode == Mode::Apply && req.enable_schedule) {
            return Err("管理员权限只能配合 Windows 唤醒使用".into());
        }
        if !cfg.schedule.allow_elevated {
            if raw.get("schedule").is_none() {
                raw["schedule"] = json!(cfg.schedule);
            }
            raw["schedule"]["allow_elevated"] = json!(true);
            changed.push("allow_elevated".into());
        }
    }
    if !matches!(req.mode, Mode::Apply | Mode::Repair) {
        return Ok(changed);
    }
    let custom = cfg
        .steps
        .iter()
        .any(|s| s.setup_game.is_none() || !found.iter().any(|m| s.id == format!("cp.{}", m.id)));
    if req.ready.iter().any(|id| {
        !found
            .iter()
            .any(|m| &m.id == id && m.selected && m.step.is_some())
    }) {
        return Err("待启用的游戏或助手不唯一，先核对路径".into());
    }
    if raw.get("steps").is_none() {
        raw["steps"] = json!([]);
    }
    let steps = raw["steps"].as_array_mut().ok_or("任务链格式无效")?;
    for m in found.iter().filter(|m| m.selected) {
        let Some(step) = m.step.as_ref() else {
            continue;
        };
        let ready = req.ready.contains(&m.id);
        if ready && m.interactive_only && !req.allow_elevated {
            return Err(format!(
                "{} 需要管理员权限，请先试跑，确认后配合 -EnableWake 使用 -AllowElevatedWake",
                m.id
            ));
        }
        if let Some(index) = cfg.steps.iter().position(|s| s.id == step.id) {
            let old = &cfg.steps[index];
            let direct = old.setup_game.is_some()
                && old.pre_command.is_none()
                && old.post_command.is_none()
                && old.cleanup_processes.is_empty()
                && old.args == step.args;
            let same = old.command.eq_ignore_ascii_case(&step.command)
                && old.working_dir == step.working_dir
                && old.setup_game == step.setup_game;
            if req.mode == Mode::Repair
                && !same
                && (m.state == "broken"
                    || req.tools.contains_key(&m.id)
                    || req.games.contains_key(&m.id))
            {
                if !direct {
                    return Err(format!("{} 的命令已自定义，保留原配置，请手动核对", m.id));
                }
                steps[index]["setup_game"] = json!(step.setup_game);
                steps[index]["command"] = json!(step.command);
                steps[index]["working_dir"] = json!(step.working_dir);
                steps[index]["enabled"] = json!(false);
                changed.push(format!("repair:{}", m.id));
            } else if ready && !old.enabled {
                if !same || !direct {
                    return Err(format!("{} 的配置与识别结果不同，请在界面核对后启用", m.id));
                }
                steps[index]["enabled"] = json!(true);
                changed.push(format!("enable:{}", m.id));
            }
        } else if req.mode == Mode::Apply && m.state == "available" && (!custom || req.append) {
            let mut new = json!(step);
            new["enabled"] = json!(ready);
            steps.push(new);
            changed.push(format!("add:{}", m.id));
        } else if ready {
            return Err("已有手工链或相同命令，不能自动启用。请核对后在界面设置".into());
        }
    }
    if let Some(time) = &req.time {
        if cfg.schedule.time_hhmm != *time {
            if raw.get("schedule").is_none() {
                raw["schedule"] = json!(cfg.schedule);
            }
            raw["schedule"]["time_hhmm"] = json!(time);
            changed.push("time".to_string());
        }
    }
    if let Some(days) = &req.weekdays {
        if cfg.schedule.weekdays != *days {
            if raw.get("schedule").is_none() {
                raw["schedule"] = json!(cfg.schedule);
            }
            raw["schedule"]["weekdays"] = json!(days);
            changed.push("weekdays".into());
        }
    }
    if req.enable_schedule && !cfg.schedule.enabled {
        if req.time.as_deref().is_none_or(str::is_empty) || req.weekdays.is_none() {
            return Err("首次开启定时前，请先选择运行时间和运行日".into());
        }
        if !validated(raw)?.steps.iter().any(|s| s.enabled) {
            return Err("请至少确认一个能独立完成的步骤后再打开定时".into());
        }
        if raw.get("schedule").is_none() {
            raw["schedule"] = json!(cfg.schedule);
        }
        raw["schedule"]["enabled"] = json!(true);
        changed.push("schedule".to_string());
    }
    validated(raw)?;
    Ok(changed)
}

fn script_present(step: &config::StepConfig, cwd: &Path) -> bool {
    let name = Path::new(&step.command)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let path = match name.as_str() {
        "powershell" | "pwsh" => step
            .args
            .iter()
            .position(|s| s.eq_ignore_ascii_case("-file"))
            .map(|i| step.args.get(i + 1).map(String::as_str).unwrap_or("")),
        _ if name.ends_with("daily") || name == "mab-watch" => step
            .args
            .iter()
            .take_while(|s| !matches!(s.as_str(), "-c" | "-m"))
            .find(|s| s.to_lowercase().ends_with(".py") || s.to_lowercase().ends_with(".pyw"))
            .map(String::as_str),
        "python" | "pythonw" | "python3" | "node" => step
            .args
            .iter()
            .find(|s| !matches!(s.as_str(), "-I" | "-u" | "-B" | "-s" | "-E" | "-O"))
            .filter(|s| {
                !s.starts_with('-')
                    && (s.ends_with(".py") || s.ends_with(".js") || s.ends_with(".mjs"))
            })
            .map(String::as_str),
        _ => None,
    };
    path.is_none_or(|p| {
        let file = cwd.join(p);
        catalog::local(&file) && file.is_file()
    })
}

pub fn missing(config: &Config, dir: &Path) -> Vec<usize> {
    config
        .steps
        .iter()
        .enumerate()
        .filter_map(|(i, s)| {
            let cwd = s
                .working_dir
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(Path::new)
                .unwrap_or(dir);
            let ok = cwd.is_dir()
                && script_present(s, cwd)
                && s.setup_game.as_deref().is_none_or(|g| {
                    let p = Path::new(g);
                    catalog::local(p) && p.is_file()
                })
                && job_runner::resolve(&s.command, Some(cwd)).is_ok_and(|p| p.is_file());
            (!ok).then_some(i + 1)
        })
        .collect()
}

fn first_run_completed(output: &str) -> Option<bool> {
    fn find(value: &Value) -> Option<bool> {
        let obj = value.as_object()?;
        obj.get("first_run_completed")
            .and_then(Value::as_bool)
            .or_else(|| obj.values().find_map(find))
    }
    serde_json::from_str(output.trim())
        .ok()
        .as_ref()
        .and_then(find)
        .or_else(|| {
            output.lines().find_map(|line| {
                if let Some(done) = serde_json::from_str(line).ok().as_ref().and_then(find) {
                    return Some(done);
                }
                let (key, value) = line
                    .trim()
                    .trim_matches(|c| c == '{' || c == '}')
                    .split_once([':', '='])?;
                (key.trim().trim_matches('"') == "first_run_completed")
                    .then(|| {
                        value
                            .trim()
                            .trim_end_matches(',')
                            .to_lowercase()
                            .parse()
                            .ok()
                    })
                    .flatten()
            })
        })
}

fn march_status(command: &Path) -> Option<bool> {
    if !system_ops::is_standard_process()
        || !catalog::local(command)
        || !catalog::fixed_local_file(command)
        || !catalog::regular(command, false)
    {
        return None;
    }
    let output = std::sync::Mutex::new(String::new());
    let result = job_runner::run(
        job_runner::Invocation::Status(command.to_str()?),
        command.parent(),
        std::time::Duration::from_secs(5),
        false,
        &std::sync::atomic::AtomicBool::new(false),
        |stream, line| {
            let mut text = output.lock().unwrap();
            if stream == "stdout" && text.len() + line.len() < 65536 {
                text.push_str(line);
                text.push('\n');
            }
        },
    )
    .ok()?;
    if !matches!(result, job_runner::Outcome::Exit(_)) {
        return None;
    }
    first_run_completed(&output.into_inner().unwrap())
}

pub fn warnings(
    config: &Config,
    wake: Option<&system_ops::WakeTaskStatus>,
    probe: bool,
) -> Vec<String> {
    let mut warnings = Vec::new();
    let schedule = &config.schedule;
    let admin = config.steps.iter().any(|s| s.enabled && interactive(s));
    if admin && !schedule.allow_elevated {
        warnings.push("已启用需提权游戏。请在设置中允许管理员权限无人值守运行并重新登记 Windows 唤醒，或停用这些步骤。".into());
    }
    if wake.is_some_and(|w| {
        w.exists && w.run_level != Some(system_ops::wake_level(schedule.allow_elevated))
    }) {
        warnings.push("DailyWake 权限与设置不一致，请重新登记 Windows 唤醒或移除旧任务。".into());
    } else if admin
        && schedule.allow_elevated
        && !wake.is_some_and(|w| {
            schedule.enabled && w.matches(&schedule.time_hhmm, &schedule.weekdays, true)
        })
    {
        warnings.push("需提权游戏尚未就绪。请开启定时并重新登记最高可用权限的 DailyWake。".into());
    }
    if probe {
        let mut checked = std::collections::HashSet::new();
        for step in &config.steps {
            let path = Path::new(&step.command);
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            if !matches!(name.as_str(), "m7a.exe" | "march7th assistant.exe") {
                continue;
            }
            let path = if path.is_absolute() {
                path.to_owned()
            } else {
                Path::new(step.working_dir.as_deref().unwrap_or("")).join(path)
            }
            .with_file_name("m7a.exe");
            if !checked.insert(path.clone()) {
                continue;
            }
            match march_status(&path) {
                Some(false) => warnings.push("请先打开 March7th Launcher 确认免责声明".into()),
                None => warnings.push(
                    "未能读取三月七的首次使用状态，请在 March7th Launcher 中核对免责声明。".into(),
                ),
                Some(true) => {}
            }
        }
    }
    warnings
}

pub fn open_location(config: &Config, id: &str, website: bool) -> Result<()> {
    let item = guide(config)?
        .into_iter()
        .find(|i| i.id == id)
        .ok_or("没有找到助手")?;
    if website {
        let repo = item.release["repo"].as_str().ok_or("未提供下载页")?;
        return system_ops::open_path(Path::new(&format!("https://github.com/{repo}/releases")));
    }
    if item.tools.len() != 1 || !item.tools[0].is_dir() {
        return Err("请先确认唯一的助手目录".into());
    }
    system_ops::open_path(&item.tools[0])
}

pub fn guide_keys(config: &Config, dir: &Path) -> Result<Value> {
    let profile = hash(dir.as_os_str().as_encoded_bytes());
    let mut keys = BTreeMap::new();
    for step in &config.steps {
        let mut copy = step.clone();
        copy.enabled = false;
        keys.insert(
            &step.id,
            hash(&serde_json::to_vec(&copy).map_err(|e| e.to_string())?),
        );
    }
    Ok(json!({"profile": profile, "steps": keys}))
}

pub fn guide(config: &Config) -> Result<Vec<catalog::Match>> {
    let root = env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|p| p.join("assistants")));
    catalog::scan(
        config,
        &Request {
            tool_root: root,
            ..Default::default()
        },
    )
}

#[derive(Serialize)]
struct Report {
    version: &'static str,
    schedule: config::ScheduleConfig,
    changes: Vec<String>,
    items: Vec<catalog::Match>,
    step_count: usize,
    enabled_count: usize,
    missing_steps: Vec<usize>,
    manual_chain: bool,
    rollback_available: bool,
    wake: Option<system_ops::WakeTaskStatus>,
    wake_matches: bool,
    wake_error: Option<String>,
    warnings: Vec<String>,
    failed_steps: Vec<usize>,
    diagnostics: Vec<diagnostics::Diagnostic>,
}

fn execute(dir: &Path, req: Request) -> Result<Report> {
    let path = dir.join("config.json");
    let _lock = if req.mode != Mode::Inspect {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        Some(lock(dir)?)
    } else {
        None
    };
    let (mut raw, original) = read_config(&path)?;
    let cfg = validated(&raw)?;
    let mut found = catalog::scan(&cfg, &req)?;
    let mut changes = plan(&mut raw, &req, &found)?;
    if req.mode == Mode::Rollback {
        if original.is_empty() {
            return Err("没有可回退的配置".into());
        }
        let backup = dir
            .join("setup-backups")
            .join(hash(&original))
            .join("config.json");
        let (saved, bytes) = read_config(&backup)?;
        if bytes.is_empty() {
            return Err("没有与当前配置对应的备份，可能已手工修改。已停止回退".into());
        }
        raw = saved;
        changes.push("rollback".into());
    }
    let config = validated(&raw)?;
    if !changes.is_empty() {
        found = catalog::scan(&config, &req)?;
        if req.mode != Mode::Wake {
            commit(&path, &original, &raw)?;
        }
    }
    let mut wake_error = None;
    let mut wake = if req.isolated {
        None
    } else {
        system_ops::get_wake_task_status()
            .map_err(|e| wake_error = Some(e))
            .ok()
    };
    let schedule = &config.schedule;
    let matches = |w: &system_ops::WakeTaskStatus| {
        w.matches(
            &schedule.time_hhmm,
            &schedule.weekdays,
            schedule.allow_elevated,
        )
    };
    let missing_steps = missing(&config, dir);
    if matches!(req.mode, Mode::Wake | Mode::RemoveWake) {
        if req.isolated
            || env::var_os("CHAINPILOT_CONFIG_DIR").is_some()
            || !system_ops::is_standard_process()
        {
            return Err("只能从普通权限的默认用户配置申请 Windows 唤醒".into());
        }
        let status = wake.as_ref().ok_or("无法读取 Windows 任务，已停止")?;
        if status.exists
            && !status.current_install
            && (!req.replace_wake || req.mode == Mode::RemoveWake)
        {
            return Err("已有唤醒任务指向其他程序，请核对并明确确认替换".into());
        }
        if req.mode == Mode::Wake {
            if !schedule.allow_elevated && config.steps.iter().any(|s| s.enabled && interactive(s))
            {
                return Err("已启用需提权游戏，请核对风险后使用 -Mode Wake -AllowElevatedWake，或停用这些步骤".into());
            }
            if !schedule.enabled
                || !config.steps.iter().any(|s| s.enabled)
                || missing_steps.iter().any(|n| config.steps[n - 1].enabled)
            {
                return Err("请先启用定时并核对已启用的任务路径".into());
            }
            if !matches(status) {
                wake = Some(system_ops::register_wake_task(
                    &schedule.time_hhmm,
                    &schedule.weekdays,
                    req.replace_wake,
                    schedule.allow_elevated,
                )?);
                changes.push("wake".into());
            }
            if req.allow_elevated && !cfg.schedule.allow_elevated {
                commit(&path, &original, &raw)?;
            }
        } else if status.exists && status.current_install {
            wake = Some(system_ops::remove_wake_task()?);
            changes.push("remove_wake".into());
        }
    }
    let manual_chain = config
        .steps
        .iter()
        .any(|s| s.setup_game.is_none() || !found.iter().any(|m| s.id == format!("cp.{}", m.id)));
    let bytes = fs::read(&path).unwrap_or_default();
    let logs = if req.isolated {
        dir.join("logs")
    } else {
        env::var_os("CHAINPILOT_LOG_DIR")
            .map(PathBuf::from)
            .or_else(|| {
                env::var_os("LOCALAPPDATA").map(|v| PathBuf::from(v).join(r"chainpilot\logs"))
            })
            .filter(|p| catalog::local(p))
            .unwrap_or_else(|| dir.join("logs"))
    };
    let diagnostics = diagnostics::last(dir, &logs, &config);
    Ok(Report {
        version: env!("CARGO_PKG_VERSION"),
        failed_steps: diagnostics.iter().map(|d| d.step).collect(),
        diagnostics,
        step_count: config.steps.len(),
        enabled_count: config.steps.iter().filter(|s| s.enabled).count(),
        manual_chain,
        changes,
        items: found,
        rollback_available: !bytes.is_empty()
            && dir
                .join("setup-backups")
                .join(hash(&bytes))
                .join("config.json")
                .is_file(),
        warnings: warnings(&config, wake.as_ref(), req.check_status && !req.isolated),
        wake_matches: schedule.enabled && wake.as_ref().is_some_and(matches),
        wake,
        wake_error,
        missing_steps,
        schedule: config.schedule,
    })
}

fn config_dir() -> Result<PathBuf> {
    env::var_os("CHAINPILOT_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| env::var_os("APPDATA").map(|p| PathBuf::from(p).join("chainpilot")))
        .filter(|p| catalog::local(p))
        .ok_or("配置目录需要本地绝对路径".into())
}

/// GUI-subsystem applications have no reliable console. Always use a new
/// report file in the caller's temporary directory and return an exit code.
pub fn cli(args: &[std::ffi::OsString]) -> i32 {
    if args.len() != 3 || !system_ops::is_standard_process() {
        return 2;
    }
    let input = Path::new(&args[1]);
    let output = Path::new(&args[2]);
    if !catalog::local(input)
        || !catalog::local(output)
        || output.extension().is_none_or(|e| e != "json")
    {
        return 2;
    }
    let Ok(mut file) = OpenOptions::new().create_new(true).write(true).open(output) else {
        return 2;
    };
    let run = || -> Result<Report> {
        if input.metadata().map_err(|e| e.to_string())?.len() > 1024 * 1024 {
            return Err("部署请求过大".into());
        }
        let bytes = fs::read(input).map_err(|e| e.to_string())?;
        let req: Request = serde_json::from_slice(&bytes).map_err(|_| "部署请求格式无效")?;
        execute(&config_dir()?, req)
    };
    let (code, result) = match run() {
        Ok(r) => (0, json!(r)),
        Err(e) => (1, json!({"error":e})),
    };
    if serde_json::to_writer(&mut file, &result).is_err() || file.sync_all().is_err() {
        return 2;
    }
    code
}

#[cfg(test)]
mod tests;
