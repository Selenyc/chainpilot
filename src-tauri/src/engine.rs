use crate::{
    artifacts,
    config::{load_json, write_json, Config, Paths, PostAction, Result, StepConfig},
    env_guard::EnvironmentSession,
    history::{self, MatrixHistory, SNAPSHOT_RUNS},
    job_runner::{self, Invocation, Outcome},
    scheduler,
    system_ops::{self, Notification},
};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashSet, VecDeque},
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

mod recovery;
mod retry_api;

const LOG_LIMIT: usize = 1000;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
    Manual,
    Single,
    Resume,
    Unfinished,
    Schedule,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Succeeded,
    Warning,
    Failed,
    TimedOut,
    Aborted,
}

impl Status {
    pub(crate) fn failure_summary(self, phase: &str, code: Option<u32>) -> Option<String> {
        let phase = match phase {
            "pre" => "前置",
            "post" => "后置",
            _ => "主",
        };
        match (self, code) {
            (Self::Failed, Some(code)) => Some(format!("{phase}命令失败，退出码 {code}")),
            (Self::Failed, None) => Some(format!("{phase}命令执行失败")),
            (Self::TimedOut, _) => Some(format!("{phase}命令超时")),
            (Self::Aborted, _) => Some("运行已中止".into()),
            (Self::Succeeded, _) => None,
            (Self::Warning, _) => Some("助手报告部分任务未完成".into()),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct StepRecord {
    pub id: String,
    pub name: String,
    pub status: Status,
    pub phase: String,
    pub exit_code: Option<u32>,
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    launch_recovery: Option<recovery::LaunchRecovery>,
    pub duration_ms: u64,
    #[serde(default)]
    pub screenshot_path: Option<String>,
    #[serde(default)]
    pub step_log_path: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct RunRecord {
    pub id: String,
    pub trigger: Trigger,
    pub started_at: DateTime<Utc>,
    pub duration_ms: u64,
    pub status: Status,
    pub succeeded: usize,
    pub failed: usize,
    pub log_file: String,
    pub steps: Vec<StepRecord>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct LogLine {
    pub seq: u64,
    pub time: DateTime<Utc>,
    pub level: String,
    pub step: Option<String>,
    pub message: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Countdown {
    pub action: PostAction,
    pub deadline_ms: i64,
}

#[derive(Serialize)]
pub struct Snapshot {
    pub is_elevated: bool,
    pub requires_admin: bool,
    pub config: Config,
    pub running: bool,
    pub stopping: bool,
    pub current_step: Option<String>,
    pub countdown: Option<Countdown>,
    pub next_run: Option<DateTime<chrono::FixedOffset>>,
    pub history: Vec<RunRecord>,
    pub latest_step_runs: Vec<LatestStepRun>,
    pub logs: Vec<LogLine>,
    pub run_progress: Option<RunProgress>,
}

#[derive(Serialize)]
pub struct LatestStepRun {
    trigger: Trigger,
    id: String,
    started_at: DateTime<Utc>,
    steps: Vec<StepRecord>,
}

fn latest_step_runs(steps: &[StepConfig], history: &[RunRecord]) -> Vec<LatestStepRun> {
    let mut remaining: HashSet<_> = steps.iter().map(|step| step.id.as_str()).collect();
    let mut latest = Vec::new();
    for run in history {
        if remaining.is_empty() {
            break;
        }
        let steps: Vec<_> = run
            .steps
            .iter()
            .filter(|step| remaining.remove(step.id.as_str()))
            .cloned()
            .collect();
        if !steps.is_empty() {
            latest.push(LatestStepRun {
                trigger: run.trigger,
                id: run.id.clone(),
                started_at: run.started_at,
                steps,
            });
        }
    }
    latest
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct RunProgress {
    started_at: DateTime<Utc>,
    step_id: Option<String>,
    step_group: Option<String>,
    completed: usize,
    total: usize,
}

pub enum Event {
    Changed,
    Log(LogLine),
    Desktop(String),
}

struct Active {
    cancel: Arc<AtomicBool>,
    current_step: Option<String>,
    progress: RunProgress,
}

struct Pending {
    details: Countdown,
    cancel: Arc<AtomicBool>,
}

// The tray may observe and stop a companion, never send it commands to run.
#[derive(Serialize, Deserialize, PartialEq)]
struct WakeProgress {
    progress: RunProgress,
    current_step: Option<String>,
    countdown: Option<Countdown>,
    stopping: bool,
}

struct State {
    companion: Option<WakeProgress>,
    config: Config,
    history: Vec<RunRecord>,
    history_meta: Option<(u64, std::time::SystemTime)>,
    consumed: Option<NaiveDate>,
    pending_schedule: Option<NaiveDate>,
    active: Option<Active>,
    post: Option<Pending>,
    logs: VecDeque<LogLine>,
    seq: u64,
    manual_worker: bool,
    manual_stop: bool,
    quitting: bool,
}

pub struct Engine {
    standard: bool,
    pub paths: Paths,
    state: Mutex<State>,
    emit: Box<dyn Fn(Event) + Send + Sync>,
    post_action: fn(PostAction) -> Result<()>,
}

struct RunPlan {
    lease: File,
    config: Config,
    steps: Vec<StepConfig>,
    trigger: Trigger,
    cancel: Arc<AtomicBool>,
    started_at: DateTime<Utc>,
    id: String,
    log_path: PathBuf,
    file: File,
}

struct PhaseOutcome {
    status: Status,
    exit_code: Option<u32>,
    error: Option<String>,
}

impl PhaseOutcome {
    fn new(status: Status, exit_code: Option<u32>, phase: &str) -> Self {
        Self {
            status,
            exit_code,
            error: status.failure_summary(phase, exit_code),
        }
    }
}

// Only inspect the latest result per configured step, including pre-warning history.
fn upgrade_recent_results(history: &mut [RunRecord], root: &Path, steps: &[StepConfig]) {
    let mut remaining: HashSet<_> = steps.iter().map(|s| s.id.as_str()).collect();
    for run in history {
        if remaining.is_empty() {
            break;
        }
        for step in &mut run.steps {
            if !remaining.remove(step.id.as_str()) || step.status != Status::Succeeded {
                continue;
            }
            if let Some(hint) = step
                .step_log_path
                .as_deref()
                .and_then(|p| crate::setup::diagnostics::warning(root, Path::new(p)))
            {
                step.status = Status::Warning;
                step.error = Some(hint.into());
                run.succeeded = run.succeeded.saturating_sub(1);
                if run.status == Status::Succeeded {
                    run.status = Status::Warning;
                }
            }
        }
    }
}

fn file_meta(path: &Path) -> Option<(u64, std::time::SystemTime)> {
    let metadata = fs::metadata(path).ok()?;
    Some((metadata.len(), metadata.modified().ok()?))
}

impl Engine {
    pub fn new(paths: Paths, emit: impl Fn(Event) + Send + Sync + 'static) -> Result<Arc<Self>> {
        let config = paths.load_config()?;
        let config_file = paths.config_dir.join("config.json");
        if !config_file.exists() {
            write_json(&config_file, &config)?;
        }
        let mut history: Vec<RunRecord> =
            load_json(&paths.config_dir.join("history.json"), |_| Ok(()))?;
        let history_meta = file_meta(&paths.config_dir.join("history.json"));
        let today = crate::scheduler::beijing_now().date_naive();
        history::keep_history(&mut history, today);
        upgrade_recent_results(&mut history, &paths.log_dir, &config.steps);
        let cleanup = artifacts::prune_screenshots(
            &paths.screenshot_dir,
            today,
            config.environment.screenshot_retention_days,
        );
        let consumed = load_json(&paths.config_dir.join("schedule-state.json"), |_| Ok(()))?;
        let engine = Arc::new(Self {
            standard: system_ops::is_standard_process(),
            paths,
            state: Mutex::new(State {
                companion: None,
                config,
                history,
                history_meta,
                consumed,
                pending_schedule: None,
                active: None,
                post: None,
                logs: VecDeque::new(),
                seq: 0,
                manual_worker: false,
                manual_stop: false,
                quitting: false,
            }),
            emit: Box::new(emit),
            post_action: system_ops::execute_post_action,
        });
        if let Err(error) = cleanup {
            engine.log(None, "warning", None, &format!("清理过期截图失败：{error}"));
        }
        Ok(engine)
    }

    pub fn ui_theme(&self) -> String {
        self.state.lock().unwrap().config.ui.theme.clone()
    }

    pub fn snapshot(&self) -> Snapshot {
        let state = self.state.lock().unwrap();
        let remote = state.companion.as_ref();
        Snapshot {
            is_elevated: !self.standard,
            requires_admin: state
                .config
                .steps
                .iter()
                .any(|s| s.enabled && crate::setup::interactive(s)),
            config: state.config.clone(),
            running: state.manual_worker || state.active.is_some() || remote.is_some(),
            stopping: state.manual_stop
                || remote.is_some_and(|r| r.stopping)
                || state
                    .active
                    .as_ref()
                    .is_some_and(|a| a.cancel.load(Ordering::Acquire)),
            current_step: state
                .active
                .as_ref()
                .and_then(|a| a.current_step.clone())
                .or_else(|| remote.and_then(|r| r.current_step.clone())),
            countdown: state
                .post
                .as_ref()
                .map(|p| p.details.clone())
                .or_else(|| remote.and_then(|r| r.countdown.clone())),
            next_run: scheduler::next(
                &state.config.schedule,
                crate::scheduler::beijing_now(),
                state.consumed,
            ),
            history: state.history.iter().take(SNAPSHOT_RUNS).cloned().collect(),
            latest_step_runs: latest_step_runs(&state.config.steps, &state.history),
            logs: state.logs.iter().cloned().collect(),
            run_progress: state
                .active
                .as_ref()
                .map(|active| active.progress.clone())
                .or_else(|| remote.map(|r| r.progress.clone())),
        }
    }

    pub fn matrix_history(&self, days: Option<u32>) -> MatrixHistory {
        let state = self.state.lock().unwrap();
        history::matrix(
            &state.config.steps,
            &state.history,
            &self.paths.log_dir,
            crate::scheduler::beijing_now().date_naive(),
            days,
        )
    }

    // Register first. In particular, declining UAC must not silently enable a timer.
    pub fn configure_auto(
        &self,
        expected: Config,
        schedule: crate::config::ScheduleConfig,
        replace: bool,
    ) -> Result<system_ops::WakeTaskStatus> {
        self.configure_with(expected, schedule, replace, system_ops::register_wake_task)
    }

    fn configure_with(
        &self,
        expected: Config,
        schedule: crate::config::ScheduleConfig,
        replace: bool,
        register: impl FnOnce(&str, &[u8], bool, bool) -> Result<system_ops::WakeTaskStatus>,
    ) -> Result<system_ops::WakeTaskStatus> {
        let dir = &self.paths.config_dir;
        let _lease = crate::setup::run_lock(dir)?;
        let mut next = expected.clone();
        next.schedule = schedule;
        next.validate()?;
        let s = &next.schedule;
        if !s.enabled
            || s.manual_only
            || !next.steps.iter().any(|step| step.enabled)
            || (!s.allow_elevated
                && next
                    .steps
                    .iter()
                    .any(|step| step.enabled && crate::setup::interactive(step)))
            || crate::setup::missing(&next, dir)
                .iter()
                .any(|i| next.steps[i - 1].enabled)
        {
            return Err("请先选好可运行的游戏和时间。".into());
        }
        let check = |state: &State| -> Result<()> {
            let original = serde_json::json!(expected);
            if !self.standard
                || state.manual_worker
                || state.quitting
                || state.active.is_some()
                || state.post.is_some()
                || serde_json::json!(state.config) != original
                || serde_json::json!(self.paths.load_config()?) != original
            {
                return Err("设置已变化，请重新检查后再开启。".into());
            }
            Ok(())
        };
        check(&self.state.lock().unwrap())?;
        let task = register(&s.time_hhmm, &s.weekdays, replace, s.allow_elevated)?;
        if !task.matches(&s.time_hhmm, &s.weekdays, s.allow_elevated) {
            return Err("Windows 没有确认自动运行设置，请重新尝试。".into());
        }
        let mut state = self.state.lock().unwrap();
        check(&state)?;
        write_json(&dir.join("config.json"), &next)
            .map_err(|_| "Windows 已登记，但ChainPilot设置未保存。请重试。")?;
        state.config = next;
        state.pending_schedule = None;
        drop(state);
        (self.emit)(Event::Changed);
        Ok(task)
    }

    pub fn save(&self, config: Config) -> Result<()> {
        config.validate()?;
        // Saving must always allow revoking unattended elevation, including for legacy chains.
        system_ops::validate_webhook(&config.notification)?;
        let _lease = crate::setup::run_lock(&self.paths.config_dir)?;
        let mut state = self.state.lock().unwrap();
        if state.manual_worker {
            return Err("请等本次授权结束再修改设置".into());
        }
        let previous = system_ops::autostart_enabled()?;
        let change_autostart =
            config.autostart != previous || config.autostart != state.config.autostart;
        if change_autostart {
            system_ops::set_autostart(config.autostart)?;
        }
        if let Err(error) = write_json(&self.paths.config_dir.join("config.json"), &config) {
            if change_autostart {
                system_ops::set_autostart(previous)
                    .map_err(|rollback| format!("{error}；自启恢复失败：{rollback}"))?;
            }
            return Err(error);
        }
        if state.config.schedule.allow_elevated != config.schedule.allow_elevated
            || state.config.schedule.enabled != config.schedule.enabled
            || state.config.schedule.time_hhmm != config.schedule.time_hhmm
            || state.config.schedule.weekdays != config.schedule.weekdays
        {
            state.pending_schedule = None;
        }
        state.config = config;
        drop(state);
        (self.emit)(Event::Changed);
        Ok(())
    }

    fn log(&self, file: Option<&Mutex<File>>, level: &str, step: Option<&str>, message: &str) {
        self.log_to(file, None, level, step, message);
    }

    fn log_to(
        &self,
        file: Option<&Mutex<File>>,
        step_file: Option<&Mutex<File>>,
        level: &str,
        step: Option<&str>,
        message: &str,
    ) {
        let mut state = self.state.lock().unwrap();
        state.seq += 1;
        let line = LogLine {
            seq: state.seq,
            time: Utc::now(),
            level: level.into(),
            step: step.map(str::to_owned),
            message: message.into(),
        };
        let write = |file: &Mutex<File>| {
            writeln!(
                file.lock().unwrap(),
                "{} [{}] {}{}",
                line.time.to_rfc3339(),
                level,
                step.map_or_else(String::new, |s| format!("[{s}] ")),
                message
            )
            .err()
        };
        let disk_error = file.and_then(write);
        let step_error = step_file.and_then(write);
        while state.logs.len() >= LOG_LIMIT {
            state.logs.pop_front();
        }
        state.logs.push_back(line.clone());
        (self.emit)(Event::Log(line));
        drop(state);
        if let Some(error) = disk_error {
            self.log(None, "error", None, &format!("写入运行日志失败：{error}"));
        }
        if let Some(error) = step_error {
            self.log(None, "error", step, &format!("写入步骤日志失败：{error}"));
        }
    }

    pub fn clear_logs(&self) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.logs.clear();
        state.seq
    }

    pub fn history_log(&self, id: &str) -> Result<PathBuf> {
        let state = self.state.lock().unwrap();
        let record = state
            .history
            .iter()
            .find(|record| record.id == id)
            .ok_or("找不到该运行记录")?;
        let file = &record.log_file;
        if !file.ends_with(".log") || file.contains(['/', '\\', ':']) {
            return Err("运行记录中的日志文件名无效".into());
        }
        Ok(self.paths.log_dir.join(file))
    }

    fn selected(state: &State, trigger: Trigger, id: Option<&str>) -> Result<Vec<StepConfig>> {
        let config = &state.config;
        let steps: Vec<StepConfig> = match trigger {
            Trigger::Single => vec![config
                .steps
                .iter()
                .find(|step| Some(step.id.as_str()) == id)
                .ok_or("找不到指定步骤")?
                .clone()],
            Trigger::Unfinished => {
                let today = scheduler::beijing_now().date_naive();
                let succeeded: HashSet<_> = latest_step_runs(&config.steps, &state.history)
                    .into_iter()
                    .filter(|run| {
                        run.started_at
                            .with_timezone(&scheduler::beijing_offset())
                            .date_naive()
                            == today
                    })
                    .flat_map(|run| run.steps)
                    .filter(|s| s.status == Status::Succeeded)
                    .map(|s| s.id)
                    .collect();
                config
                    .steps
                    .iter()
                    .filter(|s| s.enabled && !succeeded.contains(&s.id))
                    .cloned()
                    .collect()
            }
            Trigger::Resume => {
                let index = config
                    .steps
                    .iter()
                    .position(|step| Some(step.id.as_str()) == id)
                    .ok_or("找不到续跑起点")?;
                config.steps[index..]
                    .iter()
                    .filter(|step| step.enabled)
                    .cloned()
                    .collect()
            }
            _ => config
                .steps
                .iter()
                .filter(|step| step.enabled)
                .cloned()
                .collect(),
        };
        if steps.is_empty() {
            return Err("没有可运行的已启用步骤".into());
        }
        // Partial game runs share the same environment as the daily chain.
        // Only expand an enabled game with retries and an explicit pair of hooks.
        let mut steps = steps;
        if matches!(
            trigger,
            Trigger::Single | Trigger::Resume | Trigger::Unfinished
        ) && steps
            .iter()
            .any(|s| s.enabled && s.retry_count > 0 && crate::setup::game_id(s).is_some())
        {
            let hook = |id: &str| config.steps.iter().find(|s| s.enabled && s.id == id);
            if let (Some(before), Some(after)) = (hook("01-prepare"), hook("09-finish")) {
                steps.retain(|s| s.id != before.id && s.id != after.id);
                steps.insert(0, before.clone());
                steps.push(after.clone());
            }
        }
        Ok(steps)
    }

    pub fn needs_admin(&self, trigger: Trigger, id: Option<&str>) -> Result<bool> {
        let state = self.state.lock().unwrap();
        let selected = Self::selected(&state, trigger, id)?;
        Ok(self.standard
            && selected.iter().any(|step| {
                if trigger == Trigger::Single && selected.len() == 1 {
                    step.needs_admin && !crate::setup::trial_allowed(step)
                } else {
                    crate::setup::interactive(step)
                }
            }))
    }

    // Only a digest and a numeric selection cross the UAC boundary. Never pass a
    // command, config path, secret or untrusted step ID on the command line.
    fn manual_request(
        state: &State,
        trigger: Trigger,
        id: Option<&str>,
        sid: &str,
    ) -> Result<String> {
        use sha2::{Digest, Sha256};
        let mode = match (trigger, id) {
            (Trigger::Manual, None) => "all".to_string(),
            (Trigger::Unfinished, None) => "unfinished".to_string(),
            (Trigger::Single, Some(key)) => format!(
                "trial-{}",
                state
                    .config
                    .steps
                    .iter()
                    .position(|s| s.id == key)
                    .ok_or("没有找到试跑任务")?
            ),
            (Trigger::Resume, Some(key)) => state
                .config
                .steps
                .iter()
                .position(|s| s.id == key)
                .ok_or("找不到续跑的游戏")?
                .to_string(),
            _ => return Err("本次运行方式无效".into()),
        };
        let selected = Self::selected(state, trigger, id)?;
        if trigger != Trigger::Single && !selected.iter().any(crate::setup::interactive) {
            return Err("运行范围已改变，请重新点击运行。".into());
        }
        let mut normalized = state.config.clone();
        let headers = std::mem::take(&mut normalized.notification.webhook_headers)
            .into_iter()
            .collect::<std::collections::BTreeMap<_, _>>();
        let value = serde_json::json!([
            sid,
            mode,
            normalized,
            headers,
            selected,
            state.history.first().map(|r| &r.id)
        ]);
        let digest: String = Sha256::digest(value.to_string())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        Ok(format!("--manual-once {mode} {digest}"))
    }

    pub fn start_confirmed(self: &Arc<Self>, mode: &str, digest: &str, sid: &str) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if self.standard {
            return Err("本次未获得管理员权限".into());
        }
        let (trigger, id) = match mode {
            "all" => (Trigger::Manual, None),
            "unfinished" => (Trigger::Unfinished, None),
            index => (
                if index.starts_with("trial-") {
                    Trigger::Single
                } else {
                    Trigger::Resume
                },
                Some(
                    index
                        .strip_prefix("trial-")
                        .unwrap_or(index)
                        .parse::<usize>()
                        .ok()
                        .and_then(|n| state.config.steps.get(n))
                        .ok_or("续跑位置已改变")?
                        .id
                        .clone(),
                ),
            ),
        };
        let lease = crate::setup::run_lock(&self.paths.config_dir)?;
        self.refresh_external(&mut state)?;
        if serde_json::json!(self.paths.load_config()?) != serde_json::json!(state.config)
            || Self::manual_request(&state, trigger, id.as_deref(), sid)?
                != format!("--manual-once {mode} {digest}")
        {
            return Err("授权期间账户或设置已改变".into());
        }
        let plan = self.prepare_locked(&mut state, trigger, id.as_deref(), lease)?;
        self.spawn(&mut state, plan)
    }

    pub fn access_request(&self, trigger: Trigger, id: Option<&str>) -> Result<Option<String>> {
        if !self.needs_admin(trigger, id)? {
            return Ok(None);
        }
        Self::manual_request(
            &self.state.lock().unwrap(),
            trigger,
            id,
            &system_ops::current_user_sid()?,
        )
        .map(Some)
    }

    pub fn run_once(&self, trigger: Trigger, id: Option<String>, confirmed: String) -> Result<()> {
        let sid = system_ops::current_user_sid()?;
        let dir = &self.paths.config_dir;
        let args = {
            let mut state = self.state.lock().unwrap();
            if !self.standard
                || state.quitting
                || state.manual_worker
                || state.active.is_some()
                || state.companion.is_some()
                || state.post.is_some()
            {
                return Err("请等当前任务结束后再运行".into());
            }
            let _lease = crate::setup::run_lock(dir)?;
            self.refresh_external(&mut state)?;
            let args = Self::manual_request(&state, trigger, id.as_deref(), &sid)?;
            if args != confirmed {
                return Err("运行内容已改变，请重新点击运行。".into());
            }
            state.manual_worker = true;
            state.manual_stop = false;
            args
        };
        (self.emit)(Event::Changed);
        let result = system_ops::run_once(&args, || {
            if let Some(remote) = fs::read(dir.join("wake-progress.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<WakeProgress>(&bytes).ok())
            {
                let mut state = self.state.lock().unwrap();
                if state.companion.as_ref() != Some(&remote) {
                    let quitting = state.quitting || state.manual_stop;
                    state.companion = Some(remote);
                    drop(state);
                    if quitting {
                        self.abort();
                    }
                    (self.emit)(Event::Changed);
                }
            }
        });
        let mut state = self.state.lock().unwrap();
        state.manual_worker = false;
        state.manual_stop = false;
        state.companion = None;
        let history = load_json(&dir.join("history.json"), |_| Ok(()));
        let updated = history.map(|mut records: Vec<RunRecord>| {
            history::keep_history(&mut records, scheduler::beijing_now().date_naive());
            upgrade_recent_results(&mut records, &self.paths.log_dir, &state.config.steps);
            state.history = records;
            state.history_meta = file_meta(&dir.join("history.json"));
        });
        drop(state);
        (self.emit)(Event::Changed);
        result.and(updated)
    }

    pub fn start(self: &Arc<Self>, trigger: Trigger, id: Option<String>) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let plan = self.prepare(&mut state, trigger, id.as_deref())?;
        let result = self.spawn(&mut state, plan);
        drop(state);
        (self.emit)(Event::Changed);
        result
    }

    fn prepare(&self, state: &mut State, trigger: Trigger, id: Option<&str>) -> Result<RunPlan> {
        let lease = crate::setup::run_lock(&self.paths.config_dir)?;
        self.prepare_locked(state, trigger, id, lease)
    }

    fn prepare_locked(
        &self,
        state: &mut State,
        trigger: Trigger,
        id: Option<&str>,
        lease: File,
    ) -> Result<RunPlan> {
        if state.manual_worker || state.quitting || state.active.is_some() || state.post.is_some() {
            return Err("任务链正忙，请等待当前任务或倒计时结束".into());
        }
        self.refresh_external(state)?;
        state.companion = None;
        if trigger == Trigger::Schedule && !self.standard {
            let saved = self.paths.load_config()?;
            if !saved.schedule.allow_elevated
                || !saved.schedule.enabled
                || serde_json::to_value(&saved).ok() != serde_json::to_value(&state.config).ok()
            {
                return Err("管理员定时授权或配置已变更，请重新检查".into());
            }
        }
        if trigger == Trigger::Schedule
            && state.consumed == state.pending_schedule
            && state.consumed.is_some()
        {
            return Err("当天定时已由另一个实例执行".into());
        }
        let config = state.config.clone();
        let steps = Self::selected(state, trigger, id)?;
        if (trigger != Trigger::Single || steps.len() > 1)
            && steps.iter().any(crate::setup::interactive)
            && self.standard
        {
            return Err("当前窗口为普通权限，无法直接运行含需提权游戏的整条链。请重新点击运行，按提示确认本次授权。".into());
        }
        let started_at = Utc::now();
        let id = format!(
            "{}-{}",
            started_at.format("%Y%m%dT%H%M%S%.9fZ"),
            std::process::id()
        );
        let log_path = self.paths.log_dir.join(format!("{id}.log"));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&log_path)
            .map_err(|err| format!("无法创建运行日志：{err}"))?;
        let cancel = Arc::new(AtomicBool::new(false));
        state.active = Some(Active {
            cancel: cancel.clone(),
            current_step: None,
            progress: RunProgress {
                started_at,
                step_id: None,
                step_group: None,
                completed: 0,
                total: steps.len(),
            },
        });
        Ok(RunPlan {
            lease,
            config,
            steps,
            trigger,
            cancel,
            started_at,
            id,
            log_path,
            file,
        })
    }

    fn spawn(self: &Arc<Self>, state: &mut State, plan: RunPlan) -> Result<()> {
        let worker = self.clone();
        let log_path = plan.log_path.clone();
        thread::Builder::new()
            .name("chainpilot-run".into())
            .spawn(move || worker.run(plan))
            .map_err(|err| {
                state.active = None;
                let _ = fs::remove_file(log_path);
                err.to_string()
            })?;
        Ok(())
    }

    pub fn abort(&self) {
        {
            let mut state = self.state.lock().unwrap();
            if state.manual_worker {
                state.manual_stop = true;
            }
            if let Some(active) = &state.active {
                active.cancel.store(true, Ordering::Release);
            } else if let Some(remote) = &state.companion {
                let _ = write_json(
                    &self.paths.config_dir.join("wake-stop.json"),
                    &remote.progress.started_at,
                );
            }
        }
        (self.emit)(Event::Changed);
    }

    pub fn cancel_post(&self) {
        let state = self.state.lock().unwrap();
        if let Some(pending) = &state.post {
            pending.cancel.store(true, Ordering::Release);
        } else if let Some(remote) = &state.companion {
            if remote.countdown.is_some() {
                let _ = write_json(
                    &self.paths.config_dir.join("wake-stop.json"),
                    &remote.progress.started_at,
                );
            }
        }
    }

    pub fn begin_quit(&self) {
        self.state.lock().unwrap().quitting = true;
        self.abort();
        self.cancel_post();
    }

    pub fn busy(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.manual_worker || state.active.is_some() || state.post.is_some()
    }

    pub fn quit_if_idle(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.manual_worker
            || state.active.is_some()
            || state.post.is_some()
            || state.pending_schedule.is_some()
        {
            return false;
        }
        state.quitting = true;
        true
    }

    pub fn wait_for_companion_run(&self) -> Result<()> {
        let progress = self.paths.config_dir.join("wake-progress.json");
        let stop = self.paths.config_dir.join("wake-stop.json");
        let mut last = None;
        loop {
            let state = self.state.lock().unwrap();
            let Some(active) = &state.active else { break };
            let current = WakeProgress {
                progress: active.progress.clone(),
                current_step: active.current_step.clone(),
                countdown: state.post.as_ref().map(|p| p.details.clone()),
                stopping: active.cancel.load(Ordering::Acquire),
            };
            let cancel = active.cancel.clone();
            drop(state);
            if fs::read(&stop)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<DateTime<Utc>>(&bytes).ok())
                == Some(current.progress.started_at)
            {
                cancel.store(true, Ordering::Release);
            }
            if last.as_ref() != Some(&current) {
                let mut written = false;
                for _ in 0..5 {
                    if write_json(&progress, &current).is_ok() {
                        written = true;
                        break;
                    }
                    thread::sleep(Duration::from_millis(30));
                }
                if written {
                    last = Some(current);
                }
            }
            thread::sleep(Duration::from_millis(200));
        }
        let _ = fs::remove_file(progress);
        let _ = fs::remove_file(stop);
        Ok(())
    }

    // Another instance writes the consumed date at launch and history before releasing run.lock.
    fn refresh_external(&self, state: &mut State) -> Result<bool> {
        let dir = &self.paths.config_dir;
        let history_meta = file_meta(&dir.join("history.json"));
        let Ok(bytes) = fs::read(dir.join("schedule-state.json")) else {
            return Ok(false);
        };
        let slot: Option<NaiveDate> = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if slot == state.consumed
            && history_meta == state.history_meta
            && state.companion.is_none()
        {
            return Ok(false);
        }
        state.history = load_json(&dir.join("history.json"), |_| Ok(()))?;
        upgrade_recent_results(&mut state.history, &self.paths.log_dir, &state.config.steps);
        state.consumed = slot;
        state.history_meta = history_meta;
        Ok(true)
    }

    pub fn tick(self: &Arc<Self>, now: DateTime<chrono::FixedOffset>) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.manual_worker {
            return false;
        }
        let date = Some(now.date_naive());
        let standard = self.standard;
        if !standard && !state.config.schedule.allow_elevated {
            return false;
        }
        if standard
            && state.active.is_none()
            && (state.companion.is_some()
                || state.config.schedule.allow_elevated
                    && (state.consumed != date
                        || self.paths.config_dir.join("wake-progress.json").is_file()))
        {
            let dir = &self.paths.config_dir;
            if let Ok(_lease) = crate::setup::run_lock(dir) {
                let updated = self.refresh_external(&mut state).unwrap_or(false);
                if state.companion.take().is_some() || updated {
                    let notify = updated && state.config.notification.desktop_enabled;
                    let summary = state.history.first().map(|r| {
                        format!(
                            "ChainPilot · 成功 {} 步，失败 {} 步，警告 {} 步",
                            r.succeeded,
                            r.failed,
                            r.steps
                                .iter()
                                .filter(|s| s.status == Status::Warning)
                                .count()
                        )
                    });
                    drop(state);
                    (self.emit)(Event::Changed);
                    if let Some(message) = summary.filter(|_| notify) {
                        (self.emit)(Event::Desktop(message));
                    }
                    return false;
                }
            } else if let Some(remote) = fs::read(dir.join("wake-progress.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<WakeProgress>(&bytes).ok())
            {
                if state.companion.as_ref() != Some(&remote) {
                    state.companion = Some(remote);
                    drop(state);
                    (self.emit)(Event::Changed);
                }
                return false;
            }
        }
        if standard
            && state.config.schedule.enabled
            && state
                .config
                .steps
                .iter()
                .any(|s| s.enabled && crate::setup::interactive(s))
        {
            state.pending_schedule = None;
            return false;
        }
        if state.pending_schedule != date {
            state.pending_schedule = None;
        }
        if state.quitting || state.consumed == date {
            return false;
        }
        if scheduler::due(&state.config.schedule, now, state.consumed) {
            state.pending_schedule = date;
        }
        if state.pending_schedule != date || state.active.is_some() || state.post.is_some() {
            return false;
        }
        let started = self
            .prepare(&mut state, Trigger::Schedule, None)
            .and_then(|plan| self.spawn(&mut state, plan));
        match started {
            Ok(()) => {
                state.pending_schedule = None;
                state.consumed = date;
                let saved = write_json(&self.paths.config_dir.join("schedule-state.json"), &date);
                drop(state);
                (self.emit)(Event::Changed);
                if let Err(error) = saved {
                    self.log(
                        None,
                        "warning",
                        None,
                        &format!("任务已启动，无法保存定时记录：{error}"),
                    );
                }
                true
            }
            Err(error) => {
                state.pending_schedule = None;
                drop(state);
                self.log(None, "warning", None, &format!("未能启动定时任务：{error}"));
                false
            }
        }
    }

    fn run(&self, plan: RunPlan) {
        let RunPlan {
            lease,
            config,
            steps,
            trigger,
            cancel,
            started_at,
            id,
            log_path,
            file,
        } = plan;
        let file = Mutex::new(file);
        let start = Instant::now();
        let mut results = Vec::new();
        self.log(
            Some(&file),
            "info",
            None,
            &format!("启动任务链，共 {} 步", steps.len()),
        );
        let log = |level: &str, message: &str| self.log(Some(&file), level, None, message);
        let isolated = trigger == Trigger::Single && steps.len() == 1;
        let environment = if isolated || cancel.load(Ordering::Acquire) {
            Ok(None)
        } else {
            EnvironmentSession::enter(&config.environment, &log).map(Some)
        };
        let run_error = match environment {
            Err(error) => {
                log("error", &format!("环境检查中止本轮：{error}"));
                Some(error)
            }
            Ok(mut session) => {
                // Keep the original lease, desktop session and step order. Re-open only
                // proven startup failures, once, before any trailing cleanup steps.
                let retry_after = recovery::boundary(trigger, &config, &steps);
                #[derive(Clone, Copy)]
                enum Pass {
                    Initial,
                    Recovery(&'static str),
                    External(DateTime<Utc>, DateTime<Utc>),
                }
                let mut queue: VecDeque<_> = (0..steps.len()).map(|i| (i, Pass::Initial)).collect();
                let mut completed = 0;
                let finish_cancel = AtomicBool::new(false);
                let paired = steps.first().is_some_and(|s| s.id == "01-prepare")
                    && steps.last().is_some_and(|s| s.id == "09-finish");
                while let Some((index, pass)) = queue.pop_front() {
                    let finishing = paired && completed > 0 && index + 1 == steps.len();
                    if cancel.load(Ordering::Acquire) && !finishing {
                        if paired && completed > 0 {
                            continue;
                        }
                        break;
                    }
                    let mut step = steps[index].clone();
                    let suffix = match pass {
                        Pass::Initial => "",
                        Pass::Recovery(reason) => {
                            let Some(minutes) = recovery::budget(started_at, Utc::now()) else {
                                log("warning", &format!("{}：补跑时间不足，已跳过", step.name));
                                continue;
                            };
                            step.timeout_minutes = step.timeout_minutes.min(minutes);
                            log(
                                "info",
                                &format!("{}：{}，重新启动助手补跑一次", step.name, reason),
                            );
                            ".recovery"
                        }
                        Pass::External(from, until) => {
                            if let Some(active) = &mut self.state.lock().unwrap().active {
                                active.current_step =
                                    Some(format!("等待外部补跑请求 · {}", step.name));
                                active.progress.step_id = Some(step.id.clone());
                                active.progress.step_group = Some(step.group.clone());
                                active.progress.completed = completed;
                                active.progress.total = completed + 1 + queue.len();
                            }
                            (self.emit)(Event::Changed);
                            log(
                                "info",
                                &format!("{} 自动补跑未通过，等待外部请求", step.name),
                            );
                            let external = retry_api::Context {
                                paths: &self.paths,
                                config: &config,
                                run: &id,
                                index,
                                start: started_at,
                                from,
                                until,
                                cancel: &cancel,
                            };
                            if !external
                                .prepare(&mut step, &mut results[index], |text| log("info", text))
                            {
                                if let Some(active) = &mut self.state.lock().unwrap().active {
                                    active.progress.total = completed + queue.len();
                                }
                                continue;
                            }
                            ".external_retry"
                        }
                    };
                    if let Some(active) = &mut self.state.lock().unwrap().active {
                        active.current_step = Some(match pass {
                            Pass::Initial => step.name.clone(),
                            Pass::Recovery(_) => format!("自动补跑 · {}", step.name),
                            Pass::External(..) => format!("外部请求补跑 · {}", step.name),
                        });
                        active.progress.step_id = Some(step.id.clone());
                        active.progress.step_group = Some(step.group.clone());
                        active.progress.completed = completed;
                        active.progress.total = completed + 1 + queue.len();
                    }
                    (self.emit)(Event::Changed);
                    let capture = || {
                        if let Err(error) = artifacts::prune_screenshots(
                            &self.paths.screenshot_dir,
                            crate::scheduler::beijing_now().date_naive(),
                            config.environment.screenshot_retention_days,
                        ) {
                            log("warning", &format!("清理过期截图失败：{error}"));
                        }
                        artifacts::save_screenshot(
                            &self.paths.screenshot_dir,
                            &format!("{id}{suffix}"),
                            &step.id,
                            index,
                        )
                    };
                    let path = self
                        .paths
                        .log_dir
                        .join(format!("{id}.step-{index}{suffix}.log"));
                    let attempt_started = Utc::now();
                    let result = self.run_step(
                        &step,
                        isolated,
                        if finishing { &finish_cancel } else { &cancel },
                        &file,
                        &path,
                        (config.environment.capture_on_failure && step.capture_on_failure)
                            .then_some(&capture),
                    );
                    completed += 1;
                    if matches!(pass, Pass::External(..)) {
                        recovery::merge_result(
                            &step,
                            &mut results[index],
                            result,
                            &self.paths.log_dir,
                        );
                        log(
                            "info",
                            &format!(
                                "{} 外部请求补跑结果：{:?}",
                                step.name, results[index].status
                            ),
                        );
                        continue;
                    }
                    if let Pass::Recovery(reason) = pass {
                        recovery::merge(
                            &step,
                            &mut results[index],
                            result,
                            reason,
                            &self.paths.log_dir,
                        );
                        log(
                            "info",
                            &format!("{} 自动补跑结果：{:?}", step.name, results[index].status),
                        );
                        if config.schedule.allow_external_retry
                            && retry_api::needed(&results[index])
                        {
                            // Process all first-line recoveries before any external retry.
                            let position = queue
                                .iter()
                                .take_while(|(_, p)| !matches!(p, Pass::Initial))
                                .count();
                            queue.insert(
                                position,
                                (index, Pass::External(attempt_started, Utc::now())),
                            );
                        }
                        continue;
                    }
                    results.push(result);
                    if retry_after == Some(index) && !cancel.load(Ordering::Acquire) {
                        for (i, reason) in
                            recovery::candidates(&steps, &results, &self.paths.log_dir)
                                .into_iter()
                                .rev()
                        {
                            queue.push_front((i, Pass::Recovery(reason)));
                        }
                    }
                }
                if let Some(session) = &mut session {
                    self.finish_steps(completed);
                    session.restore();
                }
                None
            }
        };
        let succeeded = results
            .iter()
            .filter(|step| step.status == Status::Succeeded)
            .count();
        let failed = results
            .iter()
            .filter(|step| matches!(step.status, Status::Failed | Status::TimedOut))
            .count();
        let warnings = results
            .iter()
            .filter(|step| step.status == Status::Warning)
            .count();
        let pending = {
            let mut state = self.state.lock().unwrap();
            let status = if cancel.load(Ordering::Acquire)
                || run_error.is_some()
                || results.iter().any(|step| step.status == Status::Aborted)
            {
                Status::Aborted
            } else if failed != 0 {
                Status::Failed
            } else if warnings != 0 {
                Status::Warning
            } else {
                Status::Succeeded
            };
            let record = RunRecord {
                id,
                trigger,
                started_at,
                duration_ms: elapsed_ms(start),
                status,
                succeeded,
                failed,
                log_file: log_path.file_name().unwrap().to_string_lossy().into(),
                steps: results,
                error: run_error,
            };
            state.history.insert(0, record.clone());
            history::keep_history(
                &mut state.history,
                crate::scheduler::beijing_now().date_naive(),
            );
            let written = write_json(&self.paths.config_dir.join("history.json"), &state.history);
            if written.is_ok() {
                state.history_meta = file_meta(&self.paths.config_dir.join("history.json"));
            }
            // Reserve the countdown before releasing the active slot.
            let pending = if written.is_ok()
                && !state.quitting
                && trigger != Trigger::Single
                && status == Status::Succeeded
                && config.post_action.action != PostAction::None
            {
                let cancel = Arc::new(AtomicBool::new(false));
                let duration = Duration::from_secs(config.post_action.countdown_secs.into());
                let deadline_ms = Utc::now().timestamp_millis() + duration.as_millis() as i64;
                state.post = Some(Pending {
                    details: Countdown {
                        action: config.post_action.action,
                        deadline_ms,
                    },
                    cancel: cancel.clone(),
                });
                Some((cancel, Instant::now() + duration))
            } else {
                None
            };
            if let Some(active) = &mut state.active {
                active.current_step = None;
                active.progress.step_id = None;
                active.progress.step_group = None;
                active.progress.completed = record
                    .steps
                    .iter()
                    .map(|s| {
                        1 + usize::from(s.launch_recovery.is_some())
                            + usize::from(
                                s.launch_recovery
                                    .as_ref()
                                    .and_then(|r| r.external_retry.as_ref())
                                    .is_some_and(retry_api::Outcome::retried),
                            )
                    })
                    .sum();
            }
            (record, pending, written)
        };
        (self.emit)(Event::Changed);
        let (record, countdown, written) = pending;
        self.log(
            Some(&file),
            "info",
            None,
            &format!(
                "运行结束，成功 {succeeded} 步，失败 {failed} 步，警告 {warnings} 步，状态 {:?}",
                record.status
            ),
        );
        if let Err(error) = written {
            self.log(
                Some(&file),
                "error",
                None,
                &format!("保存历史失败：{error}"),
            );
        }

        if trigger != Trigger::Single {
            let notification = Notification {
                status: match record.status {
                    Status::Succeeded => "succeeded",
                    Status::Warning => "warning",
                    Status::Aborted => "aborted",
                    _ => "failed",
                }
                .into(),
                summary: format!(
                    "ChainPilot · 成功 {succeeded} 步，失败 {failed} 步，警告 {warnings} 步{}",
                    if record.status == Status::Aborted {
                        "，已中止"
                    } else {
                        ""
                    }
                ),
                duration: format!("{:.1}s", record.duration_ms as f64 / 1000.0),
                succeeded,
                failed,
                failed_steps: record
                    .steps
                    .iter()
                    .filter(|step| matches!(step.status, Status::Failed | Status::TimedOut))
                    .map(|step| step.name.as_str())
                    .collect::<Vec<_>>()
                    .join("、"),
            };
            if config.notification.desktop_enabled {
                (self.emit)(Event::Desktop(notification.summary.clone()));
            }
            thread::scope(|scope| {
                if !config.notification.webhook_url.trim().is_empty() {
                    scope.spawn(|| {
                        if let Err(error) =
                            system_ops::send_webhook(&config.notification, &notification)
                        {
                            self.log(
                                Some(&file),
                                "error",
                                None,
                                &format!("发送 Webhook 失败：{error}"),
                            );
                        }
                    });
                }
                if let Some((post_cancel, deadline)) = countdown {
                    let canceled =
                        || post_cancel.load(Ordering::Acquire) || cancel.load(Ordering::Acquire);
                    while !canceled() && Instant::now() < deadline {
                        thread::sleep(Duration::from_millis(50));
                    }
                    let dispatch = {
                        let mut state = self.state.lock().unwrap();
                        let dispatch = !canceled() && !state.quitting;
                        state.post = None;
                        dispatch
                    };
                    (self.emit)(Event::Changed);
                    if dispatch {
                        self.log(Some(&file), "info", None, "正在执行收尾动作");
                        if let Err(error) = (self.post_action)(config.post_action.action) {
                            self.log(
                                Some(&file),
                                "error",
                                None,
                                &format!("收尾动作失败：{error}"),
                            );
                        }
                    } else {
                        self.log(Some(&file), "info", None, "已取消收尾动作");
                    }
                }
            });
        }
        if let Err(error) = file.lock().unwrap().sync_all() {
            self.log(None, "error", None, &format!("同步运行日志失败：{error}"));
        }
        drop(lease);
        self.state.lock().unwrap().active = None;
        (self.emit)(Event::Changed);
    }

    fn finish_steps(&self, completed: usize) {
        if let Some(active) = &mut self.state.lock().unwrap().active {
            active.current_step = None;
            active.progress.step_id = None;
            active.progress.step_group = None;
            active.progress.completed = completed;
        }
        (self.emit)(Event::Changed);
    }

    fn run_step(
        &self,
        step: &StepConfig,
        single: bool,
        cancel: &AtomicBool,
        file: &Mutex<File>,
        path: &Path,
        capture: Option<&dyn Fn() -> Result<PathBuf>>,
    ) -> StepRecord {
        let start = Instant::now();
        let step_file = match OpenOptions::new().write(true).create_new(true).open(path) {
            Ok(file) => Some(Mutex::new(file)),
            Err(error) => {
                self.log(
                    Some(file),
                    "warning",
                    Some(&step.name),
                    &format!("创建步骤日志失败：{error}"),
                );
                None
            }
        };
        let cwd = step
            .working_dir
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(Path::new)
            .or(Some(self.paths.config_dir.as_path()));
        let timeout = Duration::from_secs(u64::from(step.timeout_minutes) * 60);
        let log = |level: &str, text: &str| {
            self.log_to(
                Some(file),
                step_file.as_ref(),
                level,
                Some(&step.name),
                text,
            )
        };
        // Keep the first forced termination frame even if a later retry also fails.
        let captured = std::cell::OnceCell::new();
        let take_shot = || {
            captured.get_or_init(|| {
                if let Some(capture) = capture {
                    match capture() {
                        Ok(path) => {
                            log("info", &format!("已保存失败截图：{}", path.display()));
                            return Some(path.to_string_lossy().into_owned());
                        }
                        Err(error) => log("warning", &format!("保存失败截图失败：{error}")),
                    }
                }
                None
            });
        };
        let execute = |invocation, phase: &str, label: &str, capture_failure: bool| {
            log("info", &format!("执行{label}命令"));
            let result = if phase == "main"
                && single
                && self.standard
                && crate::setup::trial_allowed(step)
            {
                log(
                    "info",
                    "正在请求本次 Windows 授权。中止或超时只会停止等待，需手动关闭已提权的助手。",
                );
                system_ops::interactive_trial(step, timeout, cancel)
            } else {
                job_runner::run_observed(
                    invocation,
                    cwd,
                    timeout,
                    step.detached_children,
                    cancel,
                    log,
                    take_shot,
                )
            };
            let outcome = match result {
                Ok(Outcome::Exit(0)) => PhaseOutcome::new(Status::Succeeded, Some(0), phase),
                Ok(Outcome::Exit(code)) => PhaseOutcome::new(Status::Failed, Some(code), phase),
                Ok(Outcome::Timeout) => PhaseOutcome::new(Status::TimedOut, None, phase),
                Ok(Outcome::Aborted) => PhaseOutcome::new(Status::Aborted, None, phase),
                Err(error) => {
                    log("error", &error.to_string());
                    let mut outcome = PhaseOutcome::new(Status::Failed, None, phase);
                    outcome.error = Some(format!("{label}命令执行失败：{error}"));
                    outcome
                }
            };
            if outcome.status != Status::Succeeded {
                log(
                    "warning",
                    &format!(
                        "{label}命令结束：{:?}，退出码 {:?}",
                        outcome.status, outcome.exit_code
                    ),
                );
                if capture_failure && matches!(outcome.status, Status::Failed | Status::TimedOut) {
                    take_shot();
                }
                system_ops::cleanup(&step.cleanup_processes, cwd, |text| log("warning", text));
            }
            outcome
        };
        let mut attempts = 0;
        let mut phase = "pre";
        let mut result = step
            .pre_command
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map_or_else(
                || PhaseOutcome::new(Status::Succeeded, None, "pre"),
                |cmd| execute(Invocation::Shell(cmd), "pre", "前置", true),
            );
        if result.status == Status::Succeeded {
            phase = "main";
            for attempt in 0..=step.retry_count {
                if cancel.load(Ordering::Acquire) {
                    result = PhaseOutcome::new(Status::Aborted, None, "main");
                    break;
                }
                attempts = attempt + 1;
                result = execute(
                    Invocation::Direct(&step.command, &step.args),
                    "main",
                    "主",
                    attempt == step.retry_count,
                );
                // Some helpers report failure in their log while exiting with zero.
                if result.status == Status::Succeeded
                    && attempt < step.retry_count
                    && step_file.is_some()
                    && crate::setup::game_id(step).is_some()
                {
                    if let Some(hint) =
                        crate::setup::diagnostics::warning(&self.paths.log_dir, path)
                    {
                        log("warning", hint);
                        if crate::setup::diagnostics::warning_is_retryable(hint) {
                            result.status = Status::Warning;
                        }
                    }
                }
                if matches!(result.status, Status::Succeeded | Status::Aborted)
                    || attempt == step.retry_count
                {
                    break;
                }
                if result.status == Status::Warning {
                    system_ops::cleanup(&step.cleanup_processes, cwd, |text| log("warning", text));
                }
                log("warning", &format!("准备第 {} 次尝试", attempts + 1));
                let deadline = Instant::now() + Duration::from_secs(step.retry_delay_secs.into());
                while !cancel.load(Ordering::Acquire) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(25));
                }
            }
        }
        if !cancel.load(Ordering::Acquire) && result.status != Status::Aborted {
            if let Some(cmd) = step
                .post_command
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                let post = execute(
                    Invocation::Shell(cmd),
                    "post",
                    "后置",
                    result.status == Status::Succeeded,
                );
                if result.status == Status::Succeeded && post.status != Status::Succeeded
                    || post.status == Status::Aborted
                {
                    result = post;
                    phase = "post";
                }
            }
        }
        if result.status == Status::Succeeded && step_file.is_some() {
            if let Some(hint) = crate::setup::diagnostics::warning(&self.paths.log_dir, path) {
                log("warning", hint);
                result.status = Status::Warning;
                result.error = Some(hint.into());
            }
        }
        StepRecord {
            id: step.id.clone(),
            name: step.name.clone(),
            status: result.status,
            exit_code: result.exit_code,
            phase: phase.into(),
            attempts,
            launch_recovery: None,
            duration_ms: elapsed_ms(start),
            screenshot_path: captured.into_inner().flatten(),
            step_log_path: step_file.map(|_| path.to_string_lossy().into_owned()),
            error: result.error,
        }
    }
}

fn elapsed_ms(start: Instant) -> u64 {
    start.elapsed().as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job_runner::{system_program, tests::powershell};
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn fake_power(_: PostAction) -> Result<()> {
        POWER_CALLS.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
    static POWER_CALLS: AtomicUsize = AtomicUsize::new(0);

    fn engine() -> (tempfile::TempDir, Arc<Engine>) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: dir.path().into(),
            log_dir: dir.path().into(),
            screenshot_dir: dir.path().join("screenshots"),
        };
        let mut engine = Engine::new(paths, |_| {}).unwrap();
        Arc::get_mut(&mut engine).unwrap().post_action = fake_power;
        Arc::get_mut(&mut engine).unwrap().standard = true;
        (dir, engine)
    }

    fn step(id: &str, script: &str) -> StepConfig {
        StepConfig {
            id: id.into(),
            name: id.into(),
            enabled: true,
            command: system_program("cmd.exe").to_string_lossy().into(),
            args: vec!["/d".into(), "/c".into(), script.into()],
            working_dir: None,
            timeout_minutes: 1,
            retry_count: 0,
            retry_delay_secs: 0,
            pre_command: None,
            post_command: None,
            cleanup_processes: vec![],
            detached_children: false,
            group: "默认分组".into(),
            accent_color: "#0f6cbd".into(),
            icon: "terminal".into(),
            capture_on_failure: true,
            avatar_path: None,
            setup_game: None,
            needs_admin: false,
        }
    }

    fn wait(engine: &Engine, done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !done() {
            assert!(
                Instant::now() < deadline,
                "engine did not reach expected state: {}",
                engine.busy()
            );
            thread::sleep(Duration::from_millis(25));
        }
    }

    #[test]
    fn latest_step_runs_include_results_older_than_the_recent_run_list() {
        let (_dir, engine) = engine();
        let run = |id: usize, step: &str, status: Status| RunRecord {
            id: id.to_string(),
            trigger: Trigger::Single,
            started_at: Utc::now(),
            duration_ms: 1,
            status,
            succeeded: 0,
            failed: 0,
            log_file: format!("{id}.log"),
            steps: vec![StepRecord {
                id: step.into(),
                name: step.into(),
                status,
                phase: "main".into(),
                exit_code: Some(0),
                attempts: 1,
                launch_recovery: None,
                duration_ms: 1,
                screenshot_path: None,
                step_log_path: None,
                error: None,
            }],
            error: None,
        };
        {
            let mut state = engine.state.lock().unwrap();
            state.config.steps = vec![step("frequent", ""), step("rare", "")];
            state.history = (0..SNAPSHOT_RUNS)
                .map(|id| run(id, "frequent", Status::Succeeded))
                .collect();
            state
                .history
                .push(run(SNAPSHOT_RUNS, "frequent", Status::Failed));
            state
                .history
                .push(run(SNAPSHOT_RUNS + 1, "rare", Status::TimedOut));
        }
        let snapshot = engine.snapshot();
        assert_eq!(snapshot.history.len(), SNAPSHOT_RUNS);
        assert_eq!(snapshot.latest_step_runs.len(), 2);
        assert_eq!(
            snapshot.latest_step_runs[0].steps[0].status,
            Status::Succeeded
        );
        assert_eq!(snapshot.latest_step_runs[1].steps[0].id, "rare");
    }

    #[test]
    fn game_retries_share_one_environment_and_do_not_repeat_other_games() {
        for trigger in [
            Trigger::Single,
            Trigger::Resume,
            Trigger::Unfinished,
            Trigger::Schedule,
        ] {
            let (dir, mut engine) = engine();
            Arc::get_mut(&mut engine).unwrap().standard = false;
            let mut game = step("04-genshin-small", "echo game>>order & exit /b 1");
            game.name = "原神 · 小号".into();
            game.retry_count = 1;
            engine.state.lock().unwrap().config.steps = vec![
                step("01-prepare", "echo prepare>>order"),
                step("03-zzz", "echo other>>order"),
                game,
                step("09-finish", "echo finish>>order"),
            ];
            if trigger == Trigger::Schedule {
                arm(&engine, scheduler::beijing_now());
                let mut state = engine.state.lock().unwrap();
                state.config.schedule.allow_elevated = true;
                state.config.schedule.recover_launch_failures = true;
                state.config.schedule.allow_external_retry = true;
                write_json(&engine.paths.config_dir.join("config.json"), &state.config).unwrap();
            }
            let partial = matches!(trigger, Trigger::Single | Trigger::Resume);
            engine
                .start(trigger, partial.then(|| "04-genshin-small".into()))
                .unwrap();
            wait(&engine, || !engine.busy());
            let order = fs::read_to_string(dir.path().join("order")).unwrap();
            let mut expected = vec!["prepare", "game", "game", "finish"];
            if !partial {
                expected.insert(1, "other");
            }
            assert_eq!(order.lines().map(str::trim).collect::<Vec<_>>(), expected);
            let snap = engine.snapshot();
            assert_eq!(snap.history[0].failed, 1);
            assert_eq!(
                snap.history[0]
                    .steps
                    .iter()
                    .find(|s| s.id == "04-genshin-small")
                    .unwrap()
                    .attempts,
                2
            );
        }
    }

    #[test]
    fn abort_during_retry_wait_skips_other_games_and_runs_cleanup_once() {
        let (dir, mut engine) = engine();
        Arc::get_mut(&mut engine).unwrap().standard = false;
        let mut game = step("03-zzz", "echo game>>order & exit /b 1");
        game.retry_count = 1;
        game.retry_delay_secs = 60;
        engine.state.lock().unwrap().config.steps = vec![
            step("01-prepare", "echo prepare>>order"),
            game,
            step("08-bh3", "echo other>>order"),
            step("09-finish", "echo finish>>order"),
        ];
        engine
            .start(Trigger::Resume, Some("03-zzz".into()))
            .unwrap();
        wait(&engine, || {
            engine
                .snapshot()
                .logs
                .iter()
                .any(|line| line.message.contains("准备第 2 次尝试"))
        });
        engine.abort();
        wait(&engine, || !engine.busy());
        let order = fs::read_to_string(dir.path().join("order")).unwrap();
        assert_eq!(
            order.lines().map(str::trim).collect::<Vec<_>>(),
            ["prepare", "game", "finish"]
        );
        let snap = engine.snapshot();
        let run = &snap.history[0];
        assert_eq!(run.status, Status::Aborted);
        assert_eq!(run.steps[1].attempts, 1);
        assert_eq!(run.steps[2].id, "09-finish");
        assert_eq!(run.steps[2].status, Status::Succeeded);
    }

    #[test]
    fn retry_detects_business_failure_and_only_counts_the_last_attempt() {
        let (dir, mut engine) = engine();
        Arc::get_mut(&mut engine).unwrap().standard = false;
        // cmd's echo can replace Chinese text with '?' on non-Chinese Windows.
        // Pipe the UTF-8 fixture unchanged so the first attempt logs a real failure.
        fs::write(
            dir.path().join("failure.txt"),
            "[ERROR] 任务失败: daily\r\n",
        )
        .unwrap();
        let mut game = step(
            "08-bh3",
            "if not exist flag (type failure.txt & echo once>flag)",
        );
        game.retry_count = 1;
        engine.state.lock().unwrap().config.steps = vec![game];
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || !engine.busy());
        assert!(dir.path().join("flag").is_file());
        let snap = engine.snapshot();
        assert_eq!(snap.history[0].steps[0].attempts, 2);
        assert_eq!(snap.history[0].status, Status::Succeeded);
    }

    #[test]
    fn retries_main_then_runs_following_step_and_persists_history() {
        let (dir, engine) = engine();
        let mut first = step(
            "first",
            "if exist tried exit /b 0 & echo first>tried & exit /b 7",
        );
        first.command = powershell();
        first.args = vec![
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-Command".into(),
            "if(Test-Path tried){exit 0}; Set-Content -LiteralPath tried -Value first; exit 7"
                .into(),
        ];
        first.retry_count = 1;
        first.pre_command = Some("echo pre>pre.txt".into());
        first.post_command = Some("echo post>post.txt".into());
        engine.state.lock().unwrap().config.steps =
            vec![first, step("second", "if not exist post.txt exit /b 5")];
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || !engine.busy());
        let record: Vec<RunRecord> =
            load_json(&dir.path().join("history.json"), |_| Ok(())).unwrap();
        assert_eq!(
            record[0].succeeded,
            2,
            "{}",
            std::fs::read_to_string(dir.path().join(&record[0].log_file)).unwrap()
        );
        assert_eq!(record[0].steps[0].attempts, 2);
        assert!(dir.path().join("pre.txt").is_file());
        let log = std::fs::read_to_string(dir.path().join(&record[0].log_file)).unwrap();
        assert!(log.contains("Some(7)"), "{log}");
        let first = record[0].steps[0].step_log_path.as_ref().unwrap();
        let second = record[0].steps[1].step_log_path.as_ref().unwrap();
        let first = artifacts::read_log(&engine.paths.log_dir, first.as_ref(), None).unwrap();
        let second = artifacts::read_log(&engine.paths.log_dir, second.as_ref(), None).unwrap();
        assert!(first.contains("Some(7)"));
        assert!(!second.contains("Some(7)"));
    }

    #[test]
    fn single_runs_disabled_step_and_resume_skips_disabled_steps() {
        let (dir, engine) = engine();
        let mut disabled = step("disabled", "echo single>single.txt");
        disabled.enabled = false;
        engine.state.lock().unwrap().config.steps = vec![
            step("before", "echo before>before.txt"),
            disabled,
            step("after", "echo after>after.txt"),
        ];
        engine
            .start(Trigger::Single, Some("disabled".into()))
            .unwrap();
        wait(&engine, || !engine.busy());
        assert!(dir.path().join("single.txt").exists());
        assert!(!dir.path().join("after.txt").exists());
        engine
            .start(Trigger::Resume, Some("disabled".into()))
            .unwrap();
        wait(&engine, || !engine.busy());
        assert!(dir.path().join("after.txt").exists());
        assert!(!dir.path().join("before.txt").exists());
        assert_eq!(engine.snapshot().history[0].steps.len(), 1);
    }

    #[test]
    fn unfinished_skips_success_and_warning_is_not_success() {
        let (_dir, engine) = engine();
        engine.state.lock().unwrap().config.steps = vec![
            step("a", "exit /b 1"),
            step("b", "exit /b 0"),
            step(
                "c",
                "echo Game launch or capture initialization is incomplete",
            ),
        ];
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || !engine.busy());
        let snapshot = engine.snapshot();
        let warning = &snapshot.history[0].steps[2];
        assert_eq!(warning.status, Status::Warning);
        assert_eq!(warning.exit_code, Some(0));
        assert!(warning.error.is_some());
        engine.start(Trigger::Unfinished, None).unwrap();
        wait(&engine, || !engine.busy());
        assert_eq!(
            engine.snapshot().history[0]
                .steps
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>(),
            ["a", "c"]
        );
        engine.start(Trigger::Single, Some("b".into())).unwrap();
        wait(&engine, || !engine.busy());
        let hints = crate::setup::diagnostics::last(
            &engine.paths.config_dir,
            &engine.paths.log_dir,
            &snapshot.config,
        );
        assert_eq!(hints.iter().map(|d| d.step).collect::<Vec<_>>(), [1, 3]);
    }

    #[test]
    fn one_dragon_timeout_with_zero_exit_is_a_warning() {
        let (_dir, engine) = engine();
        let mut zzz = step("zzz", "");
        zzz.command = powershell();
        zzz.args = [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output '指令[ 一条龙 ] 执行失败 返回状态 执行超时'; exit 0",
        ].map(str::to_owned).into();
        engine.state.lock().unwrap().config.steps = vec![zzz];
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || !engine.busy());
        let run = &engine.snapshot().history[0];
        assert_eq!(run.status, Status::Warning);
        assert_eq!(run.succeeded, 0);
        let result = &run.steps[0];
        assert_eq!(result.exit_code, Some(0));
        assert_eq!(result.status, Status::Warning);
        assert!(result.error.as_deref().unwrap().contains("执行超时"));
    }

    #[test]
    fn a_legacy_success_with_an_internal_failure_is_not_green() {
        let (dir, engine) = engine();
        engine.state.lock().unwrap().config.steps = vec![step("a", "exit /b 0")];
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || !engine.busy());
        let mut history = engine.snapshot().history;
        fs::write(
            history[0].steps[0].step_log_path.as_ref().unwrap(),
            "检查每日奖励结果：\"未领取\"",
        )
        .unwrap();
        upgrade_recent_results(&mut history, dir.path(), &engine.snapshot().config.steps);
        assert_eq!(history[0].status, Status::Warning);
        assert_eq!(history[0].succeeded, 0);
        assert_eq!(history[0].steps[0].status, Status::Warning);
    }

    #[test]
    fn manual_access_is_scoped_and_bound_to_user_config_and_selection() {
        let (_dir, mut engine) = engine();
        let mut config = engine.snapshot().config;
        config.steps = vec![step("04-genshin", "exit /b 0"), step("simple", "exit /b 0")];
        config
            .notification
            .webhook_headers
            .insert("private".into(), "sensitive".into());
        config
            .notification
            .webhook_headers
            .insert("another".into(), "value".into());
        write_json(&engine.paths.config_dir.join("config.json"), &config).unwrap();
        engine.state.lock().unwrap().config = engine.paths.load_config().unwrap();
        assert!(engine.needs_admin(Trigger::Manual, None).unwrap());
        assert!(!engine.needs_admin(Trigger::Resume, Some("simple")).unwrap());
        assert!(!engine
            .needs_admin(Trigger::Single, Some("04-genshin"))
            .unwrap());
        let args =
            Engine::manual_request(&engine.state.lock().unwrap(), Trigger::Manual, None, "sid")
                .unwrap();
        assert!(!args.contains("sensitive"));
        let digest = args.strip_prefix("--manual-once all ").unwrap();
        assert_eq!(digest.len(), 64);
        assert!(engine.start_confirmed("all", digest, "sid").is_err());
        Arc::get_mut(&mut engine).unwrap().standard = false;
        assert!(engine.start_confirmed("all", digest, "wrong").is_err());
        assert!(engine.start_confirmed("unfinished", digest, "sid").is_err());
        assert!(engine.start_confirmed("0", digest, "sid").is_err());
        config.steps[0].name = "changed".into();
        write_json(&engine.paths.config_dir.join("config.json"), &config).unwrap();
        assert!(engine.start_confirmed("all", digest, "sid").is_err());
        write_json(
            &engine.paths.config_dir.join("config.json"),
            &engine.snapshot().config,
        )
        .unwrap();
        engine.start_confirmed("all", digest, "sid").unwrap();
        engine.wait_for_companion_run().unwrap();
        assert_eq!(engine.snapshot().history[0].steps.len(), 2);
        assert!(engine.start_confirmed("all", digest, "sid").is_err());
        assert!(!engine.paths.config_dir.join("schedule-state.json").exists());
    }

    #[test]
    fn canceled_or_incomplete_registration_preserves_the_previous_schedule() {
        let (_dir, engine) = engine();
        let mut old = engine.snapshot().config;
        old.steps = vec![step("04-genshin", "exit /b 0")];
        old.schedule.manual_only = true;
        engine.state.lock().unwrap().config = old.clone();
        let path = engine.paths.config_dir.join("config.json");
        write_json(&path, &old).unwrap();
        let before = fs::read(&path).unwrap();
        let mut schedule = crate::config::ScheduleConfig {
            enabled: true,
            time_hhmm: "05:30".into(),
            ..Default::default()
        };
        assert!(engine
            .configure_with(old.clone(), schedule.clone(), false, |_, _, _, _| panic!())
            .is_err());
        schedule.allow_elevated = true;
        assert!(engine
            .configure_with(old.clone(), schedule.clone(), false, |_, _, _, _| Err(
                "cancel".into()
            ))
            .is_err());
        assert!(engine
            .configure_with(old.clone(), schedule.clone(), false, |_, _, _, _| Ok(
                Default::default()
            ))
            .is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(!engine.snapshot().config.schedule.enabled);
        engine
            .configure_with(old, schedule, false, |time, days, replace, elevated| {
                assert_eq!(time, "05:30");
                assert!(days.is_empty() && !replace && elevated);
                Ok(system_ops::WakeTaskStatus::fixture())
            })
            .unwrap();
        let saved = engine.paths.load_config().unwrap().schedule;
        assert!(saved.enabled && saved.allow_elevated && !saved.manual_only);
    }

    #[test]
    fn marked_custom_step_requests_access_without_granting_a_timer() {
        let (_dir, engine) = engine();
        let mut custom = step("custom", "exit /b 0");
        custom.needs_admin = true;
        engine.state.lock().unwrap().config.steps = vec![custom];
        assert!(engine.needs_admin(Trigger::Manual, None).unwrap());
        assert!(engine.needs_admin(Trigger::Single, Some("custom")).unwrap());
        assert!(engine.snapshot().requires_admin);
        assert!(!engine.snapshot().config.schedule.allow_elevated);
        assert!(!engine.snapshot().config.schedule.enabled);
    }

    #[test]
    fn explicit_trial_limits_worker_to_one_disabled_step() {
        let (_dir, mut engine) = engine();
        let mut cfg = engine.snapshot().config;
        cfg.steps = vec![step("before", "exit /b 1"), step("manual", "exit /b 0")];
        cfg.steps[1].enabled = false;
        write_json(&engine.paths.config_dir.join("config.json"), &cfg).unwrap();
        engine.state.lock().unwrap().config = cfg;
        let args = Engine::manual_request(
            &engine.state.lock().unwrap(),
            Trigger::Single,
            Some("manual"),
            "sid",
        )
        .unwrap();
        let digest = args.strip_prefix("--manual-once trial-1 ").unwrap();
        Arc::get_mut(&mut engine).unwrap().standard = false;
        assert!(engine.start_confirmed("trial-0", digest, "sid").is_err());
        engine.start_confirmed("trial-1", digest, "sid").unwrap();
        engine.wait_for_companion_run().unwrap();
        let snap = engine.snapshot();
        assert_eq!(snap.history[0].trigger, Trigger::Single);
        assert_eq!(snap.history[0].steps.len(), 1);
        assert_eq!(snap.history[0].steps[0].id, "manual");
        assert!(!snap.config.steps[1].enabled);
    }

    #[test]
    fn ordinary_window_rejects_unconfirmed_manual_and_busy_worker() {
        let (_dir, engine) = engine();
        engine.state.lock().unwrap().config.steps = vec![step("04-genshin", "exit /b 0")];
        assert!(!engine.snapshot().is_elevated);
        assert!(engine.snapshot().requires_admin);
        assert!(engine
            .start(Trigger::Manual, None)
            .unwrap_err()
            .contains("当前窗口为普通权限"));
        engine.state.lock().unwrap().manual_worker = true;
        assert!(engine.busy());
        assert!(!engine.quit_if_idle());
        assert!(engine
            .start(Trigger::Single, Some("04-genshin".into()))
            .is_err());
        engine.abort();
        assert!(engine.snapshot().stopping);
    }

    #[test]
    fn elevated_scheduler_requires_current_consent_and_shared_run_lock() {
        let (_dir, mut engine) = engine();
        Arc::get_mut(&mut engine).unwrap().standard = false;
        let now = scheduler::beijing_now();
        arm(&engine, now);
        engine.state.lock().unwrap().config.steps = vec![step("08-bh3", "exit /b 0")];
        assert!(!engine.tick(now));
        engine.state.lock().unwrap().config.schedule.allow_elevated = true;
        assert!(!engine.tick(now));
        write_json(
            &engine.paths.config_dir.join("config.json"),
            &engine.snapshot().config,
        )
        .unwrap();
        let lease = crate::setup::run_lock(&engine.paths.config_dir).unwrap();
        assert!(!engine.tick(now));
        drop(lease);
        assert!(engine.tick(now));
        wait(&engine, || !engine.busy());
        assert_eq!(engine.snapshot().history[0].status, Status::Succeeded);
        assert!(!engine.tick(now));
    }

    #[test]
    fn ordinary_tray_observes_and_stops_elevated_worker() {
        let (_dir, tray) = engine();
        let now = scheduler::beijing_now();
        arm(&tray, now);
        {
            let mut state = tray.state.lock().unwrap();
            state.config.steps = vec![step("04-genshin", "ping -n 15 127.0.0.1 > nul")];
            state.config.schedule.allow_elevated = true;
        }
        write_json(
            &tray.paths.config_dir.join("config.json"),
            &tray.snapshot().config,
        )
        .unwrap();
        let _session = crate::setup::session_lock(&tray.paths.config_dir).unwrap();
        let _companion = crate::setup::session_lock(&tray.paths.config_dir).unwrap();
        assert!(crate::setup::lock(&tray.paths.config_dir).is_err());
        let mut worker = Engine::new(tray.paths.clone(), |_| {}).unwrap();
        Arc::get_mut(&mut worker).unwrap().standard = false;
        assert!(!tray.tick(now));
        assert!(worker.tick(now));
        let companion = thread::spawn(move || worker.wait_for_companion_run().unwrap());
        wait(&tray, || {
            tray.tick(now);
            tray.snapshot().running
        });
        assert!(tray
            .start(Trigger::Single, Some("04-genshin".into()))
            .is_err());
        tray.abort();
        companion.join().unwrap();
        assert!(!tray.tick(now));
        assert!(!tray.snapshot().running);
        assert_eq!(tray.snapshot().history[0].status, Status::Aborted);
    }

    #[test]
    fn abort_stops_chain_and_records_abort() {
        let (_dir, engine) = engine();
        let mut slow = step("slow", "");
        slow.command = powershell();
        slow.args = vec![
            "-NoProfile".into(),
            "-Command".into(),
            "Write-Output ready; Start-Sleep 120".into(),
        ];
        engine.state.lock().unwrap().config.steps = vec![slow, step("later", "echo later")];
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || {
            engine
                .snapshot()
                .logs
                .iter()
                .any(|line| line.message == "ready")
        });
        assert!(engine.start(Trigger::Manual, None).is_err());
        let progress = engine.snapshot().run_progress.unwrap();
        assert_eq!(progress.step_id.as_deref(), Some("slow"));
        assert_eq!((progress.completed, progress.total), (0, 2));
        engine.abort();
        wait(&engine, || !engine.busy());
        let snapshot = engine.snapshot();
        assert!(snapshot.run_progress.is_none());
        assert_eq!(snapshot.history[0].status, Status::Aborted);
        assert_eq!(snapshot.history[0].steps.len(), 1);
    }

    #[test]
    fn cancels_countdown_without_dispatching_power_action() {
        let (_dir, engine) = engine();
        {
            let mut state = engine.state.lock().unwrap();
            state.config.steps = vec![step("success", "exit /b 0")];
            state.config.post_action.action = PostAction::Shutdown;
            state.config.post_action.countdown_secs = 5;
        }
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || engine.snapshot().countdown.is_some());
        engine.cancel_post();
        wait(&engine, || !engine.busy());
        assert_eq!(POWER_CALLS.load(Ordering::Relaxed), 0);
        assert!(engine
            .snapshot()
            .logs
            .iter()
            .any(|line| line.message == "已取消收尾动作"));
    }

    #[test]
    fn scheduled_recovery_uses_the_current_lease_and_runs_before_cleanup_once() {
        let (dir, mut engine) = engine();
        let root = dir.path();
        // Simulate the two adapters from an isolated directory. No desktop,
        // Windows registration, game installation or actual privilege change.
        let fixture = root.join("fixture.rs");
        fs::write(
            &fixture,
            r#"
use std::{env,fs,io::Write,path::Path};
fn main() {
    let zzz = env::args().nth(1).as_deref() == Some("-o");
    let mark = if zzz { "zzz" } else { "nte" };
    let mut file = fs::OpenOptions::new().append(true).create(true).open("order").unwrap();
    writeln!(file, "{}", mark).unwrap();
    if zzz && Path::new("other").exists() {
        println!("指令[ 一条龙 ] 执行成功 返回状态 全部结束");
    } else if zzz {
        println!("指令[ 进入游戏 ] 执行失败 返回状态 执行超时");
        println!("指令[ 一条龙 ] 执行失败 返回状态 执行超时");
    } else {
        println!("[异环] 第 1 次运行失败：卡在登录界面进不去（ok 点了 60 次进入游戏）");
        println!("[异环] 结束：失败，总用时 4.2 分钟");
        std::process::exit(1);
    }
}"#,
        )
        .unwrap();
        let zzz = root.join("OneDragon-Launcher.exe");
        let nte = root.join("ok-nte-daily.exe");
        assert!(std::process::Command::new("rustc")
            .arg(&fixture)
            .arg("-o")
            .arg(&zzz)
            .current_dir(root)
            .status()
            .unwrap()
            .success());
        fs::copy(&zzz, &nte).unwrap();
        let mut a = step("03-zzz", "");
        a.command = zzz.to_string_lossy().into_owned();
        a.args = vec!["-o".into(), "-c".into()];
        let mut b = step("07-nte", "");
        b.command = nte.to_string_lossy().into_owned();
        b.args = vec![
            "-I".into(),
            root.join("automation/daily_retry.py")
                .to_string_lossy()
                .into_owned(),
        ];
        Arc::get_mut(&mut engine).unwrap().standard = false;
        let now = scheduler::beijing_now();
        arm(&engine, now);
        {
            let mut state = engine.state.lock().unwrap();
            state.config.schedule.allow_elevated = true;
            state.config.schedule.recover_launch_failures = true;
            state.config.steps = vec![
                a,
                b,
                step("08-bh3", "echo other>other & echo other>>order"),
                step("09-finish", "echo finish>>order"),
            ];
        }
        write_json(&root.join("config.json"), &engine.snapshot().config).unwrap();
        let lease = crate::setup::run_lock(root).unwrap();
        assert!(!engine.tick(now));
        drop(lease);
        assert!(engine.tick(now));
        wait(&engine, || !engine.busy());
        assert!(!engine.tick(now));
        let runs: Vec<RunRecord> = load_json(&root.join("history.json"), |_| Ok(())).unwrap();
        assert_eq!(runs.len(), 1);
        let run = &runs[0];
        let order = fs::read_to_string(root.join("order")).unwrap();
        assert_eq!(
            order.lines().map(str::trim).collect::<Vec<_>>(),
            ["zzz", "nte", "other", "zzz", "nte", "finish"]
        );
        assert_eq!(run.status, Status::Failed);
        assert_eq!((run.succeeded, run.failed, run.steps.len()), (3, 1, 4));
        assert_eq!(run.steps[0].status, Status::Succeeded);
        assert_eq!(run.steps[1].status, Status::Failed);
        for (i, result) in run.steps.iter().enumerate() {
            assert_eq!(result.attempts, if i < 2 { 2 } else { 1 });
            assert_eq!(result.launch_recovery.is_some(), i < 2);
        }
        let first = serde_json::to_value(&run.steps[0]).unwrap();
        assert_eq!(first["launch_recovery"]["initial_status"], "warning");
        assert_ne!(
            first["launch_recovery"]["initial_log_path"],
            first["step_log_path"]
        );
        assert!(fs::read_to_string(
            first["launch_recovery"]["initial_log_path"]
                .as_str()
                .unwrap()
        )
        .unwrap()
        .contains("执行超时"));
        assert!(fs::read_to_string(first["step_log_path"].as_str().unwrap())
            .unwrap()
            .contains("执行成功"));
        assert!(crate::setup::run_lock(root).is_ok());
    }

    #[test]
    fn persists_scheduled_slot_and_does_not_trigger_twice() {
        let (dir, engine) = engine();
        let now = crate::scheduler::beijing_now();
        {
            let mut state = engine.state.lock().unwrap();
            state.config.steps = vec![step("scheduled", "exit /b 0")];
            state.config.schedule.enabled = true;
            state.config.schedule.time_hhmm = now.format("%H:%M").to_string();
        }
        engine.tick(now);
        wait(&engine, || !engine.busy());
        assert!(!engine.tick(now));
        assert!(!engine.busy());
        assert_eq!(engine.snapshot().history.len(), 1);
        assert_eq!(engine.snapshot().history[0].trigger, Trigger::Schedule);
        let consumed: Option<NaiveDate> =
            load_json(&dir.path().join("schedule-state.json"), |_| Ok(())).unwrap();
        assert_eq!(consumed, Some(now.date_naive()));
    }

    #[test]
    fn wake_obeys_disabled_timer_and_waits_for_the_configured_minute() {
        let (_dir, engine) = engine();
        let now = crate::scheduler::beijing_now();
        let mut disabled = step("disabled", "exit /b 1");
        disabled.enabled = false;
        engine.state.lock().unwrap().config.steps = vec![step("enabled", "exit /b 0"), disabled];
        assert!(!engine.tick(now));
        arm(&engine, now);
        assert!(!engine.tick(now - chrono::Duration::minutes(1)));
        assert!(engine.tick(now));
        wait(&engine, || !engine.busy());
        assert!(!engine.tick(now));
        let snapshot = engine.snapshot();
        assert_eq!(snapshot.history.len(), 1);
        assert_eq!(snapshot.history[0].trigger, Trigger::Schedule);
        assert_eq!(snapshot.history[0].succeeded, 1);
    }

    fn arm(engine: &Engine, now: DateTime<chrono::FixedOffset>) {
        let mut state = engine.state.lock().unwrap();
        state.config.schedule.enabled = true;
        state.config.schedule.time_hhmm = now.format("%H:%M").to_string();
    }

    #[test]
    fn wake_stays_pending_while_busy_and_can_run_again_next_day() {
        let (dir, engine) = engine();
        let now = crate::scheduler::beijing_now();
        arm(&engine, now);
        let next = now + chrono::Duration::days(1);
        {
            let mut state = engine.state.lock().unwrap();
            state.config.steps = vec![step("enabled", "exit /b 0")];
            // Reserve the engine deterministically without starting a worker.
            let _manual = engine.prepare(&mut state, Trigger::Manual, None).unwrap();
        }
        engine.tick(now);
        assert_eq!(engine.state.lock().unwrap().consumed, None);
        assert!(!dir.path().join("schedule-state.json").exists());
        engine.state.lock().unwrap().active = None;
        engine.tick(now);
        wait(&engine, || !engine.busy());
        engine.tick(now);
        assert_eq!(engine.snapshot().history.len(), 1);
        engine.tick(next);
        wait(&engine, || !engine.busy());
        assert_eq!(engine.snapshot().history.len(), 2);
        assert_eq!(
            engine.state.lock().unwrap().consumed,
            Some(next.date_naive())
        );
    }

    #[test]
    fn failed_scheduled_preparation_does_not_consume_the_day() {
        let (dir, engine) = engine();
        let now = crate::scheduler::beijing_now();
        arm(&engine, now);
        engine.tick(now);
        assert_eq!(engine.state.lock().unwrap().consumed, None);
        assert!(!dir.path().join("schedule-state.json").exists());
        engine.state.lock().unwrap().config.steps = vec![step("enabled", "exit /b 0")];
        engine.tick(now);
        wait(&engine, || !engine.busy());
        assert_eq!(engine.snapshot().history.len(), 1);
    }

    #[test]
    fn resolution_abort_prevents_chain_and_single_step_skips_global_guard() {
        let (_dir, engine) = engine();
        {
            let mut state = engine.state.lock().unwrap();
            state.config.steps = vec![step("one", "exit /b 0")];
            state.config.environment.check_resolution = true;
            state.config.environment.expected_width = u32::MAX;
            state.config.environment.resolution_mismatch_policy = "abort".into();
        }
        engine.start(Trigger::Manual, None).unwrap();
        wait(&engine, || !engine.busy());
        let snapshot = engine.snapshot();
        assert_eq!(snapshot.history[0].status, Status::Aborted);
        assert!(snapshot.history[0].steps.is_empty());
        assert!(snapshot.history[0]
            .error
            .as_ref()
            .unwrap()
            .contains("分辨率"));
        engine.start(Trigger::Single, Some("one".into())).unwrap();
        wait(&engine, || !engine.busy());
        assert_eq!(engine.snapshot().history[0].status, Status::Succeeded);
    }

    #[test]
    fn terminal_failure_saves_one_screenshot_after_the_last_retry() {
        let (dir, engine) = engine();
        let mut failure = step("failure", "exit /b 9");
        failure.retry_count = 1;
        failure.post_command = Some("exit /b 10".into());
        let log = Mutex::new(File::create(dir.path().join("run.log")).unwrap());
        let step_log = dir.path().join("step.log");
        let screenshot = dir.path().join("shot.png");
        let captured = std::cell::Cell::new(0);
        let capture = || {
            captured.set(captured.get() + 1);
            Ok(screenshot.clone())
        };
        let record = engine.run_step(
            &failure,
            false,
            &AtomicBool::new(false),
            &log,
            &step_log,
            Some(&capture),
        );
        assert_eq!(record.status, Status::Failed);
        assert_eq!(record.exit_code, Some(9));
        assert_eq!(record.attempts, 2);
        assert_eq!(captured.get(), 1);
        assert_eq!(record.screenshot_path.as_deref(), screenshot.to_str());
        assert_eq!(record.step_log_path.as_deref(), step_log.to_str());
    }
}
