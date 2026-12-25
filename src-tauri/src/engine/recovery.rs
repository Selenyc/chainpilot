//! A scheduled second pass inside the current run. Never accepts commands or
//! target IDs from outside the plan. Unknown results require human review.
use super::{Config, Status, StepConfig, StepRecord, Trigger};
use crate::{artifacts, scheduler, setup::game_id};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{io::Read, path::Path};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct LaunchRecovery {
    pub(super) reason: String,
    initial_status: Status,
    initial_exit_code: Option<u32>,
    initial_log_path: Option<String>,
    initial_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) external_retry: Option<super::retry_api::Outcome>,
}

pub(super) fn boundary(trigger: Trigger, cfg: &Config, steps: &[StepConfig]) -> Option<usize> {
    if trigger != Trigger::Schedule
        || !cfg.schedule.enabled
        || cfg.schedule.manual_only
        || !cfg.schedule.recover_launch_failures
    {
        return None;
    }
    steps.iter().rposition(|s| game_id(s).is_some())
}

// Bound all extra attempts to the same run and local day.
pub(super) fn remaining_seconds(start: DateTime<Utc>, now: DateTime<Utc>) -> Option<i64> {
    let offset = scheduler::beijing_offset();
    let local = now.with_timezone(&offset);
    if now < start || local.date_naive() != start.with_timezone(&offset).date_naive() {
        return None;
    }
    let midnight = local
        .date_naive()
        .succ_opt()?
        .and_time(chrono::NaiveTime::MIN);
    Some(
        (start + chrono::Duration::hours(3) - now)
            .min(midnight - local.naive_local())
            .num_seconds()
            .max(0),
    )
}

// Never extend a shorter timeout.
pub(super) fn budget(start: DateTime<Utc>, now: DateTime<Utc>) -> Option<u32> {
    let remaining = remaining_seconds(start, now)? / 60;
    (remaining >= 12).then_some(remaining.clamp(0, 40) as u32)
}

fn read_log(root: &Path, path: &Path) -> Option<String> {
    const LIMIT: u64 = 2 * 1024 * 1024;
    let file = artifacts::open_artifact(root, path, "log").ok()?;
    let mut text = String::new();
    file.take(LIMIT + 1).read_to_string(&mut text).ok()?;
    (text.len() <= LIMIT as usize).then_some(text)
}

// An OK wrapper's rc=0 alone is ambiguous. Require the game's own explicit
// login timeout for every failed attempt, confined to the wrapper's timestamps.
fn ww_timeouts(log: &str, detail: &str) -> bool {
    let mut start = None;
    let mut confirmed = false;
    for line in log.lines() {
        let Some((prefix, message)) = line.split_once(" [鸣潮] 第 ") else {
            continue;
        };
        let Some(stamp) = prefix.get(prefix.len().saturating_sub(19)..) else {
            return false;
        };
        if chrono::NaiveDateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M:%S").is_err() {
            return false;
        }
        if message.contains("次运行开始：") {
            if start.replace(stamp).is_some() {
                return false;
            }
        } else if message.contains("次运行失败：") {
            let Some(from) = start.take() else {
                return false;
            };
            if !message.contains("次运行失败：进程已退出 rc=0，") {
                return false;
            }
            let mut timeout = false;
            for event in detail
                .lines()
                .filter(|e| e.get(..19).is_some_and(|t| t >= from && t <= stamp))
            {
                if event.contains("Successfully Executed Task") || blocked(event) {
                    return false;
                }
                timeout |= event.contains("quit after login timeout");
            }
            if !timeout {
                return false;
            }
            confirmed = true;
        }
    }
    confirmed && start.is_none()
}

fn blocked(text: &str) -> bool {
    [
        "停服",
        "维护中",
        "维护公告",
        "服务器维护",
        "验证码",
        "安全验证",
        "扫码登录",
        "重新登录",
        "请登录",
        "登录失效",
        "登录失败",
        "密码错误",
        "账号异常",
        "账号核对中止",
        "账号校验失败",
        "账号校验超时",
        "登录过期",
        "需要登录",
        "请先登录",
        "需要验证",
        "人机验证",
        "切号失败",
        "账号不符",
        "未授权",
        "授权失败",
        "免责声明",
        "拒绝访问",
        "权限不足",
        "不重试",
        "不再重试",
        "提前终止",
        "奖励未确认",
        "奖励异常",
        "未领取",
        "领取奖励",
        "已领奖",
        "任务统计：",
        "任务执行完毕",
        "次数已达上限",
        "等待游戏更新下载超时",
        "运行已中止",
        "用户取消",
        "手动停止",
        "Access is denied",
        "PermissionError",
        "captcha",
    ]
    .iter()
    .any(|s| text.contains(s))
}

fn daily_args_match(args: &[String]) -> bool {
    (args.len() == 2 || (args.len() == 3 && args[2] == "--chain-once"))
        && args[0] == "-I"
        && Path::new(&args[1]).is_absolute()
        && Path::new(&args[1]).ends_with("automation/daily_retry.py")
}

fn adapter(step: &StepConfig) -> Option<&'static str> {
    let command = Path::new(&step.command);
    if !command.is_absolute()
        || step.retry_count != 0
        || !step.enabled
        || step.pre_command.is_some()
        || step.post_command.is_some()
        || step.detached_children
    {
        return None;
    }
    let exe = command.file_name()?.to_str()?.to_ascii_lowercase();
    let game = game_id(step)?;
    let args = &step.args;
    match (game, exe.as_str()) {
        ("zzz", "onedragon-launcher.exe") if args == &["-o", "-c"] => Some(game),
        ("starrail", "m7a.exe") if args == &["main", "--after-finish", "Exit"] => Some(game),
        ("ww", "ok-ww-daily.exe") | ("nte", "ok-nte-daily.exe")
            if daily_args_match(args) =>
        {
            Some(game)
        }
        _ => None,
    }
}

fn reason(step: &StepConfig, result: &StepRecord, root: &Path) -> Option<&'static str> {
    if result.attempts != 1 || result.launch_recovery.is_some() {
        return None;
    }
    startup_reason(step, result, root)
}

pub(super) fn startup_reason(
    step: &StepConfig,
    result: &StepRecord,
    root: &Path,
) -> Option<&'static str> {
    if result.phase != "main"
        || !matches!(
            (result.status, result.exit_code),
            (Status::Failed, Some(1)) | (Status::Warning, Some(0))
        )
    {
        return None;
    }
    let game = adapter(step)?;
    let text = read_log(root, Path::new(result.step_log_path.as_deref()?))?;
    if blocked(&text) {
        return None;
    }
    match game {
        "zzz"
            if text.contains("指令[ 进入游戏 ] 执行失败 返回状态 执行超时")
                && text.contains("指令[ 一条龙 ] 执行失败 返回状态 执行超时")
                && !text.contains("指令[ 一条龙 ] 执行成功")
                && !text.contains("运行应用组") =>
        {
            Some("进入游戏超时")
        }
        "starrail"
            if text.contains("尝试启动游戏时发生错误：切换到游戏超时")
                && !text.contains("开拓力：")
                && !text.contains("每日实训") =>
        {
            Some("切换游戏窗口超时")
        }
        "ww" if text.contains("结束：失败") => {
            let root = Path::new(&step.command)
                .parent()?
                .parent()?
                .join("working/logs");
            let detail = read_log(&root, &root.join("ok-script.log"))?;
            ww_timeouts(&text, &detail).then_some("登录界面超时")
        }
        "nte" if text.contains("结束：失败") || text.contains("结束：更新后重启未完成") =>
        {
            let mut failure = None;
            for line in text.lines().filter(|line| {
                line.contains("次运行失败：") || line.contains("次运行：游戏更新完成")
            }) {
                failure = Some(if line.contains("卡在登录界面进不去") {
                    "登录界面超时"
                } else if line.contains("次找不到开始游戏按钮") {
                    "启动器未就绪"
                } else if line.contains("游戏更新完成，需重启启动器") {
                    "更新后需重启启动器"
                } else {
                    return None;
                });
            }
            failure
        }
        _ => None,
    }
}

pub(super) fn candidates(
    steps: &[StepConfig],
    results: &[StepRecord],
    root: &Path,
) -> Vec<(usize, &'static str)> {
    if steps.iter().zip(results).any(|(s, r)| {
        r.status == Status::Aborted || (game_id(s).is_none() && r.status != Status::Succeeded)
    }) {
        return vec![];
    }
    steps
        .iter()
        .zip(results)
        .enumerate()
        .filter_map(|(i, (step, result))| {
            // Do not run a second copy of a game or a different account/profile.
            let game = game_id(step)?;
            if steps.iter().filter(|s| game_id(s) == Some(game)).count() != 1 {
                return None;
            }
            reason(step, result, root).map(|why| (i, why))
        })
        .collect()
}

fn confirmed(game: &str, text: &str) -> bool {
    if text.contains("奖励未确认")
        || text.contains("未领取")
        || text
            .lines()
            .any(|s| s.contains("任务统计：") && !s.contains("失败 0 项"))
    {
        return false;
    }
    match game {
        "zzz" => text
            .lines()
            .rev()
            .find(|line| line.contains("指令[ 一条龙 ] 执行"))
            .is_some_and(|line| line.contains("指令[ 一条龙 ] 执行成功")),
        "ww" | "nte" => text
            .lines()
            .rev()
            .find(|line| line.contains("] 结束："))
            .is_some_and(|line| line.contains("] 结束：成功，")),
        "starrail" => {
            text.contains("游戏终止：StarRail") && text.lines().any(|s| s.contains("--- 完成 ---"))
        }
        _ => false,
    }
}

pub(super) fn merge(
    step: &StepConfig,
    first: &mut StepRecord,
    retry: StepRecord,
    reason: &str,
    root: &Path,
) {
    first.launch_recovery = Some(LaunchRecovery {
        reason: reason.to_string(),
        initial_status: first.status,
        initial_exit_code: first.exit_code,
        initial_log_path: first.step_log_path.take(),
        initial_error: first.error.take(),
        external_retry: None,
    });
    merge_result(step, first, retry, root);
}

pub(super) fn merge_result(
    step: &StepConfig,
    first: &mut StepRecord,
    mut retry: StepRecord,
    root: &Path,
) {
    if retry.status == Status::Succeeded
        && !retry
            .step_log_path
            .as_deref()
            .and_then(|p| read_log(root, Path::new(p)))
            .is_some_and(|text| confirmed(game_id(step).unwrap_or_default(), &text))
    {
        retry.status = Status::Warning;
        retry.error = Some("助手没有确认补跑完成，请核实游戏内进度。".into());
    }
    retry.launch_recovery = first.launch_recovery.take();
    retry.attempts += first.attempts;
    retry.duration_ms = retry.duration_ms.saturating_add(first.duration_ms);
    retry.screenshot_path = retry
        .screenshot_path
        .or_else(|| first.screenshot_path.take());
    *first = retry;
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone};

    #[test]
    fn time_and_trigger_guards() {
        let start = scheduler::beijing_offset()
            .with_ymd_and_hms(2026, 12, 23, 5, 1, 0)
            .unwrap()
            .to_utc();
        assert_eq!(budget(start, start + Duration::hours(1)), Some(40));
        assert_eq!(budget(start, start + Duration::minutes(166)), Some(14));
        assert_eq!(budget(start, start + Duration::minutes(169)), None);
        assert_eq!(budget(start, start - Duration::seconds(1)), None);
        let late = start + Duration::hours(18);
        assert_eq!(budget(late, late + Duration::hours(1)), None);
        let steps = vec![fixture()];
        let mut config = Config::default();
        config.schedule.enabled = true;
        assert_eq!(boundary(Trigger::Schedule, &config, &steps), None);
        config.schedule.recover_launch_failures = true;
        assert_eq!(boundary(Trigger::Schedule, &config, &steps), Some(0));
        for t in [
            Trigger::Manual,
            Trigger::Single,
            Trigger::Unfinished,
            Trigger::Resume,
        ] {
            assert_eq!(boundary(t, &config, &steps), None);
        }
        config.schedule.manual_only = true;
        assert_eq!(boundary(Trigger::Schedule, &config, &steps), None);
    }

    fn fixture() -> StepConfig {
        serde_json::from_value(serde_json::json!({
            "id":"03-zzz","name":"zzz","enabled":true,"command":"C:/fixture/OneDragon-Launcher.exe",
            "args":["-o","-c"],"timeout_minutes":90,"retry_count":0,"retry_delay_secs":0,"cleanup_processes":[]
        })).unwrap()
    }

    #[test]
    fn startup_evidence_is_required_and_uncertain_results_are_not_retried() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("step.log");
        let mut step = fixture();
        let mut record: StepRecord = serde_json::from_value(serde_json::json!({
            "id":"03-zzz","name":"zzz","status":"warning","phase":"main",
            "exit_code":0,"attempts":1,"duration_ms":10,"step_log_path":path,
        }))
        .unwrap();
        let timeout = "指令[ 进入游戏 ] 执行失败 返回状态 执行超时\n指令[ 一条龙 ] 执行失败 返回状态 执行超时";
        assert!(reason(&step, &record, dir.path()).is_none());
        for blocked in [
            "正在维护中",
            "人机验证",
            "领取奖励",
            "账号核对中止",
            "每日奖励未确认",
            "执行运行应用组",
            "指令[ 一条龙 ] 执行成功",
        ] {
            std::fs::write(&path, format!("{timeout}\n{blocked}")).unwrap();
            assert!(reason(&step, &record, dir.path()).is_none(), "{blocked}");
        }
        std::fs::write(&path, timeout).unwrap();
        assert!(reason(&step, &record, dir.path()).is_some());
        assert!(candidates(
            &[step.clone(), step.clone()],
            &[record.clone(), record.clone()],
            dir.path()
        )
        .is_empty());
        step.retry_count = 1;
        assert!(reason(&step, &record, dir.path()).is_none());
        step.retry_count = 0;
        step.args.push("extra".into());
        assert!(reason(&step, &record, dir.path()).is_none());
        step.args.pop();
        let chain_once = vec![
            "-I".into(),
            "C:/fixture/automation/daily_retry.py".into(),
            "--chain-once".into(),
        ];
        assert!(daily_args_match(&chain_once));
        record.status = Status::Aborted;
        assert!(reason(&step, &record, dir.path()).is_none());
        record.status = Status::Succeeded;
        assert!(reason(&step, &record, dir.path()).is_none());
        let retry = record.clone();
        record.status = Status::Warning;
        merge(&step, &mut record, retry, "进入游戏超时", dir.path());
        assert_eq!(record.status, Status::Warning);
        assert!(reason(&step, &record, dir.path()).is_none());
    }

    #[test]
    fn cross_check_each_ww_attempt_with_its_own_log_window() {
        let log = "2026-12-22 06:10:29 [鸣潮] 第 1 次运行开始：test\n2026-12-22 06:21:07 [鸣潮] 第 1 次运行失败：进程已退出 rc=0，用时 10 分钟\n2026-12-22 06:21:22 [鸣潮] 第 2 次运行开始：test\n2026-12-22 06:31:49 [鸣潮] 第 2 次运行失败：进程已退出 rc=0，用时 10 分钟";
        let detail = "2026-12-22 06:21:01,822 quit after login timeout\n2026-12-22 06:31:42,132 quit after login timeout";
        assert!(ww_timeouts(log, detail));
        assert!(!ww_timeouts(log, &detail.replace("06:21:01", "06:22:00")));
        assert!(!ww_timeouts(
            log,
            &format!("{detail}\n2026-12-22 06:29:00 Successfully Executed Task")
        ));
        assert!(!ww_timeouts(log, &detail.replace("12-22", "12-21")));
        assert!(!ww_timeouts(log, ""));
    }

    #[test]
    fn success_must_be_confirmed_by_the_correct_adapter() {
        let nte = "[异环] 任务统计：成功 4 项 | 失败 0 项\n[异环] 结束：成功，总用时 7 分钟";
        assert!(confirmed("nte", nte));
        assert!(!confirmed("nte", &nte.replace("失败 0", "失败 1")));
        assert!(!confirmed(
            "nte",
            &format!("{nte}\n[异环] 结束：失败，已停止")
        ));
        assert!(!confirmed("zzz", nte));
        assert!(confirmed("starrail", "游戏终止：StarRail\n--- 完成 ---"));
        assert!(!confirmed("starrail", "游戏终止：StarRail"));
    }
}
