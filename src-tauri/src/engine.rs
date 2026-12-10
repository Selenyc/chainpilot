use crate::{
    config::{load_json, write_json, Config, Paths, PostAction, Result, StepConfig},
    job_runner::{self, Invocation, Outcome},
    scheduler,
    system_ops::{self, Notification},
};
use chrono::{DateTime, Local, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs::{File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const LOG_LIMIT: usize = 1000;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
    Manual,
    Single,
    Resume,
    Schedule,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Succeeded,
    Failed,
    TimedOut,
    Aborted,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct StepRecord {
    pub id: String,
    pub name: String,
    pub status: Status,
    pub phase: String,
    pub exit_code: Option<u32>,
    pub attempts: u32,
    pub duration_ms: u64,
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
}

#[derive(Clone, Serialize)]
pub struct LogLine {
    pub seq: u64,
    pub time: DateTime<Utc>,
    pub level: String,
    pub step: Option<String>,
    pub message: String,
}

#[derive(Clone, Serialize)]
pub struct Countdown {
    pub action: PostAction,
    pub deadline_ms: i64,
}

#[derive(Serialize)]
pub struct Snapshot {
    pub config: Config,
    pub running: bool,
    pub stopping: bool,
    pub current_step: Option<String>,
    pub countdown: Option<Countdown>,
    pub next_run: Option<DateTime<Local>>,
    pub history: Vec<RunRecord>,
    pub logs: Vec<LogLine>,
}

pub enum Event {
    Changed,
    Log(LogLine),
    Desktop(String),
}

struct Active {
    cancel: Arc<AtomicBool>,
    current_step: Option<String>,
}

struct Pending {
    details: Countdown,
    cancel: Arc<AtomicBool>,
}

struct State {
    config: Config,
    history: Vec<RunRecord>,
    consumed: Option<NaiveDate>,
    active: Option<Active>,
    post: Option<Pending>,
    logs: VecDeque<LogLine>,
    seq: u64,
    quitting: bool,
}

pub struct Engine {
    pub paths: Paths,
    state: Mutex<State>,
    emit: Box<dyn Fn(Event) + Send + Sync>,
    post_action: fn(PostAction) -> Result<()>,
}

struct RunPlan {
    config: Config,
    steps: Vec<StepConfig>,
    trigger: Trigger,
    cancel: Arc<AtomicBool>,
    started_at: DateTime<Utc>,
    id: String,
    log_path: PathBuf,
    file: File,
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
        history.truncate(200);
        let consumed = load_json(&paths.config_dir.join("schedule-state.json"), |_| Ok(()))?;
        Ok(Arc::new(Self {
            paths,
            state: Mutex::new(State {
                config,
                history,
                consumed,
                active: None,
                post: None,
                logs: VecDeque::new(),
                seq: 0,
                quitting: false,
            }),
            emit: Box::new(emit),
            post_action: system_ops::execute_post_action,
        }))
    }

    pub fn snapshot(&self) -> Snapshot {
        let state = self.state.lock().unwrap();
        Snapshot {
            config: state.config.clone(),
            running: state.active.is_some(),
            stopping: state
                .active
                .as_ref()
                .is_some_and(|a| a.cancel.load(Ordering::Acquire)),
            current_step: state.active.as_ref().and_then(|a| a.current_step.clone()),
            countdown: state.post.as_ref().map(|p| p.details.clone()),
            next_run: scheduler::next(&state.config.schedule, Local::now(), state.consumed),
            history: state.history.clone(),
            logs: state.logs.iter().cloned().collect(),
        }
    }

    pub fn save(&self, config: Config) -> Result<()> {
        config.validate()?;
        system_ops::validate_webhook(&config.notification)?;
        let mut state = self.state.lock().unwrap();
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
        state.config = config;
        drop(state);
        (self.emit)(Event::Changed);
        Ok(())
    }

    fn log(&self, file: Option<&Mutex<File>>, level: &str, step: Option<&str>, message: &str) {
        let mut state = self.state.lock().unwrap();
        state.seq += 1;
        let line = LogLine {
            seq: state.seq,
            time: Utc::now(),
            level: level.into(),
            step: step.map(str::to_owned),
            message: message.into(),
        };
        let disk_error = file.and_then(|file| {
            writeln!(
                file.lock().unwrap(),
                "{} [{}] {}{}",
                line.time.to_rfc3339(),
                level,
                step.map_or_else(String::new, |s| format!("[{s}] ")),
                message
            )
            .err()
        });
        while state.logs.len() >= LOG_LIMIT {
            state.logs.pop_front();
        }
        state.logs.push_back(line.clone());
        (self.emit)(Event::Log(line));
        drop(state);
        if let Some(error) = disk_error {
            self.log(None, "error", None, &format!("写入运行日志失败：{error}"));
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

    pub fn start(self: &Arc<Self>, trigger: Trigger, id: Option<String>) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let plan = self.prepare(&mut state, trigger, id.as_deref())?;
        drop(state);
        self.spawn(plan)
    }

    fn prepare(&self, state: &mut State, trigger: Trigger, id: Option<&str>) -> Result<RunPlan> {
        if state.quitting || state.active.is_some() || state.post.is_some() {
            return Err("任务链正忙，请等待当前任务或倒计时结束".into());
        }
        let config = state.config.clone();
        let steps = match trigger {
            Trigger::Single => vec![config
                .steps
                .iter()
                .find(|step| Some(step.id.as_str()) == id)
                .ok_or("找不到指定步骤")?
                .clone()],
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
        });
        Ok(RunPlan {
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

    fn spawn(self: &Arc<Self>, plan: RunPlan) -> Result<()> {
        (self.emit)(Event::Changed);
        let worker = self.clone();
        thread::Builder::new()
            .name("chainpilot-run".into())
            .spawn(move || worker.run(plan))
            .map_err(|err| {
                self.state.lock().unwrap().active = None;
                (self.emit)(Event::Changed);
                err.to_string()
            })?;
        Ok(())
    }

    pub fn abort(&self) {
        if let Some(active) = &self.state.lock().unwrap().active {
            active.cancel.store(true, Ordering::Release);
        }
        (self.emit)(Event::Changed);
    }

    pub fn cancel_post(&self) {
        let state = self.state.lock().unwrap();
        if let Some(pending) = &state.post {
            pending.cancel.store(true, Ordering::Release);
        }
    }

    pub fn begin_quit(&self) {
        self.state.lock().unwrap().quitting = true;
        self.abort();
        self.cancel_post();
    }

    pub fn busy(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.active.is_some() || state.post.is_some()
    }

    pub fn tick(self: &Arc<Self>, now: DateTime<Local>) {
        let mut state = self.state.lock().unwrap();
        if state.quitting || !scheduler::due(&state.config.schedule, now, state.consumed) {
            return;
        }
        let date = Some(now.date_naive());
        state.consumed = date;
        let save = write_json(&self.paths.config_dir.join("schedule-state.json"), &date);
        let plan = save.and_then(|_| self.prepare(&mut state, Trigger::Schedule, None));
        drop(state);
        (self.emit)(Event::Changed);
        let result = plan.and_then(|plan| self.spawn(plan));
        if let Err(error) = result {
            self.log(None, "warning", None, &format!("跳过本次定时：{error}"));
        }
    }

    fn run(&self, plan: RunPlan) {
        let RunPlan {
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
        for step in &steps {
            if cancel.load(Ordering::Acquire) {
                break;
            }
            if let Some(active) = &mut self.state.lock().unwrap().active {
                active.current_step = Some(step.name.clone());
            }
            (self.emit)(Event::Changed);
            results.push(self.run_step(step, &cancel, &file));
        }
        let succeeded = results
            .iter()
            .filter(|step| step.status == Status::Succeeded)
            .count();
        let failed = results
            .iter()
            .filter(|step| matches!(step.status, Status::Failed | Status::TimedOut))
            .count();
        let pending = {
            let mut state = self.state.lock().unwrap();
            let status = if cancel.load(Ordering::Acquire)
                || results.iter().any(|step| step.status == Status::Aborted)
            {
                Status::Aborted
            } else if failed != 0 {
                Status::Failed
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
            };
            state.history.insert(0, record.clone());
            state.history.truncate(200);
            let written = write_json(&self.paths.config_dir.join("history.json"), &state.history);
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
                "运行结束，成功 {succeeded} 步，失败 {failed} 步，状态 {:?}",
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
                    Status::Aborted => "aborted",
                    _ => "failed",
                }
                .into(),
                summary: format!(
                    "ChainPilot · 成功 {succeeded} 步，失败 {failed} 步{}",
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
        self.state.lock().unwrap().active = None;
        (self.emit)(Event::Changed);
    }

    fn run_step(&self, step: &StepConfig, cancel: &AtomicBool, file: &Mutex<File>) -> StepRecord {
        let start = Instant::now();
        let cwd = step
            .working_dir
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(Path::new)
            .or(Some(self.paths.config_dir.as_path()));
        let timeout = Duration::from_secs(u64::from(step.timeout_minutes) * 60);
        let log = |level: &str, text: &str| self.log(Some(file), level, Some(&step.name), text);
        let execute = |invocation, phase: &str| {
            log("info", &format!("执行{phase}命令"));
            let (status, code) = match job_runner::run(invocation, cwd, timeout, cancel, log) {
                Ok(Outcome::Exit(0)) => (Status::Succeeded, Some(0)),
                Ok(Outcome::Exit(code)) => (Status::Failed, Some(code)),
                Ok(Outcome::Timeout) => (Status::TimedOut, None),
                Ok(Outcome::Aborted) => (Status::Aborted, None),
                Err(error) => {
                    log("error", &error.to_string());
                    (Status::Failed, None)
                }
            };
            if status != Status::Succeeded {
                log(
                    "warning",
                    &format!("{phase}命令结束：{status:?}，退出码 {code:?}"),
                );
                system_ops::cleanup(&step.cleanup_processes, |text| log("warning", text));
            }
            (status, code)
        };
        let mut attempts = 0;
        let mut phase = "pre";
        let mut result = step
            .pre_command
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map_or((Status::Succeeded, None), |cmd| {
                execute(Invocation::Shell(cmd), "前置")
            });
        if result.0 == Status::Succeeded {
            phase = "main";
            for attempt in 0..=step.retry_count {
                if cancel.load(Ordering::Acquire) {
                    result = (Status::Aborted, None);
                    break;
                }
                attempts = attempt + 1;
                result = execute(Invocation::Direct(&step.command, &step.args), "主");
                if matches!(result.0, Status::Succeeded | Status::Aborted)
                    || attempt == step.retry_count
                {
                    break;
                }
                log("warning", &format!("准备第 {} 次尝试", attempts + 1));
                let deadline = Instant::now() + Duration::from_secs(step.retry_delay_secs.into());
                while !cancel.load(Ordering::Acquire) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(25));
                }
            }
        }
        if !cancel.load(Ordering::Acquire) && result.0 != Status::Aborted {
            if let Some(cmd) = step
                .post_command
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                let post = execute(Invocation::Shell(cmd), "后置");
                if result.0 == Status::Succeeded && post.0 != Status::Succeeded
                    || post.0 == Status::Aborted
                {
                    result = post;
                    phase = "post";
                }
            }
        }
        StepRecord {
            id: step.id.clone(),
            name: step.name.clone(),
            status: result.0,
            exit_code: result.1,
            phase: phase.into(),
            attempts,
            duration_ms: elapsed_ms(start),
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
        };
        let mut engine = Engine::new(paths, |_| {}).unwrap();
        Arc::get_mut(&mut engine).unwrap().post_action = fake_power;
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
        engine.abort();
        wait(&engine, || !engine.busy());
        let snapshot = engine.snapshot();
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
    fn persists_scheduled_slot_and_does_not_trigger_twice() {
        let (dir, engine) = engine();
        let now = Local::now();
        {
            let mut state = engine.state.lock().unwrap();
            state.config.steps = vec![step("scheduled", "exit /b 0")];
            state.config.schedule.enabled = true;
            state.config.schedule.time_hhmm = now.format("%H:%M").to_string();
        }
        engine.tick(now);
        wait(&engine, || !engine.busy());
        engine.tick(now);
        assert!(!engine.busy());
        assert_eq!(engine.snapshot().history.len(), 1);
        assert_eq!(engine.snapshot().history[0].trigger, Trigger::Schedule);
        let consumed: Option<NaiveDate> =
            load_json(&dir.path().join("schedule-state.json"), |_| Ok(())).unwrap();
        assert_eq!(consumed, Some(now.date_naive()));
    }
}
