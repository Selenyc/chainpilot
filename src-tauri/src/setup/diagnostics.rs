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

fn classify(s: &StepRecord, root: &Path) -> (&'static str, &'static str) {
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
    let log = tail(root, s.step_log_path.as_deref()).unwrap_or_default();
    if log.contains("march7th launcher") && (log.contains("免责声明") || log.contains("disclaimer"))
    {
        ("first_run_consent", "上次三月七要求确认免责声明。请打开 March7th Launcher，阅读并自行决定是否同意，然后单步复测。")
    } else if log.contains("os error 1223") || log.contains("已取消 windows 授权") {
        (
            "consent_cancelled",
            "上次取消了系统授权。请核对程序路径和权限用途后再决定是否试跑。",
        )
    } else if log.contains("os error 740")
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
    let Some(run) = history.first() else {
        return vec![];
    };
    config
        .steps
        .iter()
        .enumerate()
        .filter_map(|(i, step)| {
            let result = run
                .steps
                .iter()
                .find(|r| r.id == step.id && r.status != Status::Succeeded)?;
            let (reason, hint) = classify(result, logs);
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
