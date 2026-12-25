//! Return fixed hints, never log lines, user-defined program arguments or secrets.
use crate::{
    artifacts,
    config::Config,
    engine::{RunRecord, Status, StepRecord},
};
use serde::Serialize;
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

#[derive(Serialize)]
pub struct Diagnostic {
    pub step: usize,
    started_at: chrono::DateTime<chrono::Utc>,
    exit_code: Option<u32>,
    pub reason: &'static str,
    hint: &'static str,
}

fn tail(root: &Path, path: Option<&str>) -> Option<String> {
    const LIMIT: u64 = 64 * 1024;
    let path = Path::new(path?);
    if !super::catalog::local(path) {
        return None;
    }
    let mut f = artifacts::open_artifact(root, path, "log").ok()?;
    let start = f.metadata().ok()?.len().saturating_sub(LIMIT);
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    f.take(LIMIT).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).to_lowercase())
}

type Hint = (&'static str, &'static str);

// OneDragon may log recovered timeouts at intermediate nodes. Prefer its last
// top-level result, and only use a timeout status when that result is absent.
fn assistant_timed_out(log: &str) -> bool {
    let mut timed_out = false;
    for line in log.lines().rev() {
        let timeout = line.contains("返回状态 执行超时") || line.contains("执行失败：执行超时");
        if let Some((command, result)) = line
            .split_once("指令[")
            .and_then(|(_, s)| s.split_once(']'))
        {
            if command.trim() == "一条龙" {
                let result = result.trim_start();
                if result.starts_with("执行成功") || result.starts_with("执行失败") {
                    return result.starts_with("执行失败") && timeout;
                }
            }
        }
        timed_out |= timeout || line.trim() == "执行超时";
    }
    timed_out
}

fn business_failure(log: &str) -> Option<Hint> {
    if log.contains("game launch or capture initialization is incomplete") {
        Some((
            "capture_incomplete",
            "游戏启动或画面捕获未完成。请核对游戏路径、窗口和助手权限。",
        ))
    } else if log.contains("[error] 任务失败:")
        || log.contains("[error] 任务失败：")
        || log.contains("自动地脉花执行失败")
    {
        Some((
            "task_failed",
            "助手报告任务失败。请查看步骤日志，核对未完成的任务。",
        ))
    } else if assistant_timed_out(log) {
        Some((
            "task_timeout",
            "助手任务执行超时。请核对登录窗口和游戏内未完成的任务。",
        ))
    } else if log.lines().any(|line| {
        line.split_once("检查每日奖励结果").is_some_and(|(_, v)| {
            v.trim_start_matches([' ', ':', '：', '"', '“', '\''])
                .starts_with("未领取")
        })
    }) {
        Some((
            "reward_missing",
            "每日奖励未领取，请进游戏核实后再决定是否重跑。",
        ))
    } else {
        None
    }
}

pub fn warning(root: &Path, path: &Path) -> Option<&'static str> {
    let text = tail(root, path.to_str())?;
    // An earlier failed attempt that was successfully retried is not a new failure.
    let last = text
        .rsplit_once("] 执行主命令\n")
        .map_or(text.as_str(), |(_, last)| last);
    business_failure(last).map(|(_, hint)| hint)
}

pub fn warning_is_retryable(hint: &str) -> bool {
    !hint.contains("每日奖励未领取")
}

fn log_hint(log: &str) -> Option<Hint> {
    if log.contains("accessdenied")
        || log.contains("access denied")
        || log
            .split("winerror 5")
            .skip(1)
            .any(|rest| !rest.starts_with(|c: char| c.is_ascii_digit()))
        || log.contains("os error 5)")
        || log.contains("拒绝访问")
    {
        return Some((
            "access_denied",
            "访问被拒绝。核对目录权限和助手权限，需提权游戏请检查管理员唤醒登记。",
        ));
    }
    if log.contains("no frame available") {
        return Some((
            "no_frame",
            "未捕获到画面。请解锁桌面，确认游戏窗口可见并核对捕获设置。",
        ));
    }
    let mut menus = 0;
    for line in log.lines().filter(|line| !line.trim().is_empty()) {
        if line.contains("主菜单")
            || line.contains("菜单界面")
            || line.contains("菜单循环")
            || line.contains("返回菜单")
            || line.contains("打开菜单")
            || line.contains("进入菜单")
            || line.contains("main menu")
        {
            menus += 1;
            if menus >= 3 {
                return Some((
                    "menu_loop",
                    "连续停留在菜单。请核对分辨率、缩放和游戏内弹窗。",
                ));
            }
        } else {
            menus = 0;
        }
    }
    business_failure(log)
}

fn classify(s: &StepRecord, root: &Path) -> (&'static str, &'static str) {
    let mut log = tail(root, s.step_log_path.as_deref()).unwrap_or_default();
    if let Some((_, last)) = log.rsplit_once("] 执行主命令\n") {
        log = last.to_owned();
    }
    // An early Windows launch failure may have no step log.
    if let Some(error) = &s.error {
        log.push('\n');
        log.push_str(&error.to_lowercase());
    }
    if s.status != Status::Aborted {
        if let Some(hint) = log_hint(&log) {
            return hint;
        }
    }
    match s.status {
        Status::Aborted => {
            return (
                "aborted",
                "上次运行已中止。核对进度后可单步试跑或继续未完成的步骤。",
            )
        }
        Status::TimedOut => {
            return (
                "timeout",
                "上次等待超时。先检查登录窗口、授权提示和完成后自动退出设置。",
            )
        }
        _ => {}
    }
    if log.contains("march7th launcher") && (log.contains("免责声明") || log.contains("disclaimer"))
    {
        ("first_run_consent", "上次三月七要求确认免责声明。请打开 March7th Launcher，阅读并自行决定是否同意，然后单步复测。")
    } else if log.contains("os error 1223") || log.contains("已取消 windows 授权") {
        (
            "consent_cancelled",
            "上次取消了系统授权。请核对程序路径和权限用途后再决定是否试跑。",
        )
    } else if log.contains("os error 740)")
        || log.contains("winerror 740]")
        || log.contains("需要管理员权限")
        || log.contains("requires admin privileges")
        || log.contains("请求的操作需要提升")
    {
        (
            "requires_elevation",
            "上次启动需要管理员确认。请在场核对，不要直接加入无人值守定时。",
        )
    } else if log.contains("os error 2)")
        || log.contains("os error 3)")
        || log.contains("系统找不到指定的文件")
    {
        (
            "missing_file",
            "上次缺少文件。请检查程序、脚本、工作目录和助手内保存的游戏路径。",
        )
    } else if log.contains("请先登录")
        || log.contains("需要重新登录")
        || log.contains("please log in")
    {
        (
            "login",
            "上次提示需要登录。请在官方客户端完成登录或验证，再单步试跑。",
        )
    } else if s.status == Status::Warning {
        (
            "partial_failure",
            "助手报告部分任务未完成，请核对游戏内结果。",
        )
    } else {
        (
            "failed",
            "请查看上次的步骤日志，核对助手配置、登录状态和退出码。",
        )
    }
}

pub fn last(dir: &Path, logs: &Path, config: &Config) -> Vec<Diagnostic> {
    let Some(history) = fs::read(dir.join("history.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<RunRecord>>(&b).ok())
    else {
        return vec![];
    };
    config
        .steps
        .iter()
        .enumerate()
        .filter_map(|(i, step)| {
            let (run, result) = history
                .iter()
                .find_map(|run| run.steps.iter().find(|r| r.id == step.id).map(|r| (run, r)))?;
            let (reason, hint) = if result.status == Status::Succeeded {
                // History from before warnings were recorded may still have its step log.
                let path = Path::new(result.step_log_path.as_deref()?);
                ("partial_failure", warning(logs, path)?)
            } else {
                classify(result, logs)
            };
            Some(Diagnostic {
                step: i + 1,
                started_at: run.started_at,
                exit_code: result.exit_code,
                reason,
                hint,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn specific_hints_and_only_clear_failures() {
        for (sample, reason) in [
            ("AccessDenied", "access_denied"),
            ("[WinError 5]", "access_denied"),
            ("WinError 5 permission denied", "access_denied"),
            ("no frame available", "no_frame"),
            (
                "Game launch or capture initialization is incomplete",
                "capture_incomplete",
            ),
            ("打开菜单\n打开菜单\n打开菜单", "menu_loop"),
            ("[ERROR] 任务失败: 日常", "task_failed"),
            ("自动地脉花执行失败", "task_failed"),
            ("检查每日奖励结果：“未领取”", "reward_missing"),
        ] {
            assert_eq!(log_hint(&sample.to_lowercase()).unwrap().0, reason);
        }
        assert!(log_hint("主菜单\n执行任务\n主菜单\n主菜单").is_none());
        assert!(business_failure("[error] 已恢复\n检查每日奖励结果：已领取").is_none());
        assert_eq!(
            business_failure("指令[ 一条龙 ] 执行失败 返回状态 执行超时")
                .unwrap()
                .0,
            "task_timeout"
        );
    }

    #[test]
    fn recovered_timeouts_and_timeout_settings_are_not_failures() {
        for text in [
            "执行超时设置为 180 秒",
            "指令[ 登录 ] 执行失败 返回状态 执行超时\n指令[ 一条龙 ] 执行成功 返回状态 成功",
            "指令[ 一条龙 ] 执行失败 返回状态 执行超时\n指令[一条龙] 执行成功",
        ] {
            assert!(business_failure(text).is_none());
        }
    }

    #[test]
    fn windows_consent_errors_without_logs() {
        for (error, reason) in [
            ("启动失败 (os error 740)", "requires_elevation"),
            ("[WinError 740]", "requires_elevation"),
            ("已取消 Windows 授权", "consent_cancelled"),
            ("拒绝访问 (os error 5)", "access_denied"),
            ("(os error 7400)", "failed"),
        ] {
            let record: StepRecord=serde_json::from_value(serde_json::json!({
                "id":"test","name":"test","status":"failed","phase":"main","exit_code":null,"attempts":1,
                "duration_ms":1,"error":error
            })).unwrap();
            assert_eq!(classify(&record, Path::new(".")).0, reason);
        }
    }

    #[test]
    fn log_scan_is_bounded_and_ignores_failed_retries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.log");
        for suffix in ["x".repeat(65536), "\n[info] [x] 执行主命令\n完成".into()] {
            fs::write(&path, format!("自动地脉花执行失败{suffix}")).unwrap();
            assert!(warning(dir.path(), &path).is_none());
        }
        fs::write(&path, "[ERROR] 任务失败: daily").unwrap();
        assert!(warning(dir.path(), &path).is_some());
        fs::write(&path, "指令[ 一条龙 ] 节点 检测游戏窗口 返回状态 执行超时").unwrap();
        assert_eq!(
            warning(dir.path(), &path),
            Some("助手任务执行超时。请核对登录窗口和游戏内未完成的任务。")
        );
    }

    #[test]
    fn warning_retry_policy_and_classify_use_the_last_attempt() {
        assert!(!warning_is_retryable("每日奖励未领取，请进游戏核实后再决定是否重跑。"));
        assert!(warning_is_retryable("助手报告任务失败。请查看步骤日志，核对未完成的任务。"));

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.log");
        fs::write(
            &path,
            "AccessDenied\n[x] 执行主命令\nno frame available",
        )
        .unwrap();
        let record: StepRecord = serde_json::from_value(serde_json::json!({
            "id":"test","name":"test","status":"failed","phase":"main",
            "exit_code":1,"attempts":2,"duration_ms":1,"step_log_path":path
        }))
        .unwrap();
        assert_eq!(classify(&record, dir.path()).0, "no_frame");
    }
}
