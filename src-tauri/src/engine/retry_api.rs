//! Opt-in, local retry interface. Only the scheduler selects a target. A client
//! may request one more attempt of that same step, never supply a command.
//! See docs/retry-interface.md for the versioned file protocol.
use super::{recovery, Config, Paths, Status, StepConfig, StepRecord};
use crate::config::write_json;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    os::windows::fs::OpenOptionsExt,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

const VERSION: u8 = 1;
const ACCEPT: Duration = Duration::from_secs(15);
const LIMIT: u64 = 210;
const CLOCK_SKEW_TOLERANCE_SECS: i64 = 5;

#[derive(Serialize)]
struct Offer<'a> {
    version: u8,
    ticket: &'a str,
    run_id: &'a str,
    step_id: &'a str,
    index: usize,
    attempt_start_ms: i64,
    attempt_end_ms: i64,
    initial_reason: &'a str,
    retry_reason: Option<&'a str>,
    can_retry: bool,
    expires: i64,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Decision {
    Pending,
    Skip,
    Retry,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    version: u8,
    ticket: String,
    run_id: String,
    step_id: String,
    decision: Decision,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Retried,
    Skipped,
    Unavailable,
    Expired,
    Blocked,
    Cancelled,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Outcome {
    ticket: String,
    state: State,
    previous_status: Status,
    previous_exit_code: Option<u32>,
    previous_log_path: Option<String>,
    previous_error: Option<String>,
}

impl Outcome {
    pub(super) fn retried(&self) -> bool {
        self.state == State::Retried
    }
}

pub(super) fn needed(result: &StepRecord) -> bool {
    result.attempts == 2
        && result
            .launch_recovery
            .as_ref()
            .is_some_and(|v| v.external_retry.is_none())
        && matches!(
            result.status,
            Status::Failed | Status::Warning | Status::TimedOut
        )
}

fn parse_reply(bytes: &[u8], offer: &Offer<'_>) -> Option<Decision> {
    if bytes.len() > 2048 {
        return None;
    }
    let reply: Reply = serde_json::from_slice(bytes).ok()?;
    (reply.version == VERSION
        && reply.ticket == offer.ticket
        && reply.run_id == offer.run_id
        && reply.step_id == offer.step_id)
        .then_some(reply.decision)
}

fn exchange(
    dir: &Path,
    offer: &Offer<'_>,
    cancel: &AtomicBool,
    accept: Duration,
) -> Result<(), State> {
    let message = dir.join("retry-offer.json");
    let response = dir.join(format!("retry-response-{}.json", offer.ticket));
    if response.exists() {
        return Err(State::Unavailable);
    }
    let mut written = false;
    for _ in 0..4 {
        if write_json(&message, offer).is_ok() {
            written = true;
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    if !written {
        return Err(State::Unavailable);
    }
    let start = Instant::now();
    let mut pending = false;
    let result = loop {
        if cancel.load(Ordering::Acquire) {
            break Err(State::Cancelled);
        }
        if Utc::now().timestamp() > offer.expires + CLOCK_SKEW_TOLERANCE_SECS
            || start.elapsed() >= Duration::from_secs(LIMIT)
        {
            break Err(State::Expired);
        }
        if !pending && start.elapsed() >= accept {
            break Err(State::Unavailable);
        }
        if let Ok(mut file) = fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&response)
        {
            if !file
                .metadata()
                .is_ok_and(|m| m.is_file() && m.len() <= 2048)
            {
                break Err(State::Blocked);
            }
            let mut buf = Vec::new();
            if (&mut file).take(2049).read_to_end(&mut buf).is_err() {
                break Err(State::Blocked);
            }
            match parse_reply(&buf, offer) {
                Some(Decision::Pending) => pending = true,
                Some(Decision::Skip) => break Err(State::Skipped),
                Some(Decision::Retry) if offer.can_retry => break Ok(()),
                _ => break Err(State::Blocked),
            }
        }
        thread::sleep(Duration::from_millis(200));
    };
    // The scheduler holds the single-run lock throughout the exchange.
    let _ = fs::remove_file(message);
    let _ = fs::remove_file(response);
    result
}

pub(super) struct Context<'a> {
    pub paths: &'a Paths,
    pub config: &'a Config,
    pub run: &'a str,
    pub index: usize,
    pub start: DateTime<Utc>,
    pub from: DateTime<Utc>,
    pub until: DateTime<Utc>,
    pub cancel: &'a AtomicBool,
}

impl Context<'_> {
    pub(super) fn prepare(
        &self,
        step: &mut StepConfig,
        result: &mut StepRecord,
        log: impl Fn(&str),
    ) -> bool {
        if self.cancel.load(Ordering::Acquire)
            || !needed(result)
            || !self.config.schedule.allow_external_retry
            || !self.config.schedule.recover_launch_failures
        {
            return false;
        }
        let now = Utc::now();
        let ticket = format!(
            "{:016x}",
            now.timestamp_nanos_opt().unwrap_or_default() as u64
        );
        let outcome = self.authorize(step, result, &ticket, now);
        let state = match outcome {
            Ok(minutes) => {
                step.timeout_minutes = step.timeout_minutes.min(minutes);
                // The job still owns the child tree. Avoid name-based cleanup of
                // other processes that may have appeared during the wait.
                step.cleanup_processes.clear();
                State::Retried
            }
            Err(state) => state,
        };
        log(match state {
            State::Retried => "已核对请求，按原配置再次补跑",
            State::Skipped => "外部客户端跳过补跑",
            State::Unavailable => "未收到外部客户端响应，继续收尾",
            State::Expired => "补跑请求已超时或时间不足",
            State::Blocked => "请求无效或补跑条件已变化，已跳过",
            State::Cancelled => "已取消补跑请求",
        });
        result.launch_recovery.as_mut().unwrap().external_retry = Some(Outcome {
            ticket,
            state,
            previous_status: result.status,
            previous_exit_code: result.exit_code,
            previous_log_path: result.step_log_path.clone(),
            previous_error: result.error.clone(),
        });
        state == State::Retried
    }

    fn authorize(
        &self,
        step: &StepConfig,
        result: &StepRecord,
        ticket: &str,
        now: DateTime<Utc>,
    ) -> Result<u32, State> {
        let seconds = recovery::remaining_seconds(self.start, now).ok_or(State::Expired)?;
        if seconds < 15 {
            return Err(State::Expired);
        }
        let reason = recovery::startup_reason(step, result, &self.paths.log_dir);
        let offer = Offer {
            version: VERSION,
            ticket,
            run_id: self.run,
            step_id: &step.id,
            index: self.index,
            attempt_start_ms: self.from.timestamp_millis(),
            attempt_end_ms: self.until.timestamp_millis(),
            initial_reason: &result
                .launch_recovery
                .as_ref()
                .ok_or(State::Blocked)?
                .reason,
            retry_reason: reason,
            can_retry: reason.is_some() && recovery::budget(self.start, now).is_some(),
            expires: now.timestamp() + seconds.min(LIMIT as i64),
        };
        exchange(&self.paths.config_dir, &offer, self.cancel, ACCEPT)?;
        if self.cancel.load(Ordering::Acquire) {
            return Err(State::Cancelled);
        }
        // Inspect the current settings without performing config recovery or a write.
        let saved = fs::read(self.paths.config_dir.join("config.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Config>(&b).ok())
            .ok_or(State::Blocked)?;
        if !offer.can_retry
            || reason.is_none()
            || serde_json::to_value(&saved).ok() != serde_json::to_value(self.config).ok()
            || recovery::startup_reason(step, result, &self.paths.log_dir) != reason
        {
            return Err(State::Blocked);
        }
        let at = Utc::now();
        if at.timestamp() > offer.expires + CLOCK_SKEW_TOLERANCE_SECS {
            return Err(State::Expired);
        }
        recovery::budget(self.start, at).ok_or(State::Expired)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Offer<'static> {
        Offer {
            version: 1,
            ticket: "0123456789abcdef",
            run_id: "run",
            step_id: "one",
            index: 0,
            initial_reason: "startup",
            retry_reason: Some("timeout"),
            can_retry: true,
            attempt_start_ms: 0,
            attempt_end_ms: 10,
            expires: Utc::now().timestamp() + 5,
        }
    }

    #[test]
    fn only_a_matching_single_step_reply_is_accepted() {
        let offer = sample();
        let good = json!({"version":1,"ticket":offer.ticket,"run_id":"run","step_id":"one","decision":"retry"});
        assert!(matches!(
            parse_reply(&serde_json::to_vec(&good).unwrap(), &offer),
            Some(Decision::Retry)
        ));
        for (field, value) in [
            ("version", json!(2)),
            ("run_id", json!("old")),
            ("step_id", json!("other")),
            ("ticket", json!("old")),
            ("decision", json!("run")),
            ("command", json!("cmd")),
            ("path", json!("file")),
        ] {
            let mut v = good.clone();
            v[field] = value;
            assert!(parse_reply(&serde_json::to_vec(&v).unwrap(), &offer).is_none());
        }
        assert!(parse_reply(&[b' '; 2049], &offer).is_none());
    }

    #[test]
    fn passive_exchange_honors_skip_retry_and_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("retry-offer.json");
        for (mode, allowed, expected) in [
            ("skip", true, Err(State::Skipped)),
            ("retry", true, Ok(())),
            ("retry", false, Err(State::Blocked)),
            ("cancel", true, Err(State::Cancelled)),
        ] {
            let mut offer = sample();
            offer.can_retry = allowed;
            let path = dir
                .path()
                .join(format!("retry-response-{}.json", offer.ticket));
            let cancel = AtomicBool::new(false);
            thread::scope(|scope| {
                scope.spawn(|| {
                    let start = Instant::now();
                    while !file.is_file() && start.elapsed() < Duration::from_secs(3) {
                        thread::sleep(Duration::from_millis(5));
                    }
                    assert!(file.is_file());
                    let write = |decision: &str| {
                        write_json(
                            &path,
                            &json!({"version":1,"ticket":offer.ticket,
                        "run_id":"run","step_id":"one","decision":decision}),
                        )
                        .unwrap()
                    };
                    write("pending");
                    thread::sleep(Duration::from_millis(300));
                    if mode == "cancel" {
                        cancel.store(true, Ordering::Release);
                    } else {
                        write(mode);
                    }
                });
                assert_eq!(
                    exchange(dir.path(), &offer, &cancel, Duration::from_secs(2)),
                    expected
                );
            });
            assert!(!file.exists() && !path.exists());
        }
    }

    #[test]
    fn no_client_does_not_start_any_process_and_stale_replies_cannot_be_reused() {
        let dir = tempfile::tempdir().unwrap();
        let offer = sample();
        let cancel = AtomicBool::new(false);
        assert_eq!(
            exchange(dir.path(), &offer, &cancel, Duration::ZERO),
            Err(State::Unavailable)
        );
        assert!(!dir.path().join("retry-offer.json").exists());
        let stale = dir
            .path()
            .join(format!("retry-response-{}.json", offer.ticket));
        fs::write(&stale, "{}").unwrap();
        assert_eq!(
            exchange(dir.path(), &offer, &cancel, ACCEPT),
            Err(State::Unavailable)
        );
        assert_eq!(fs::read_to_string(stale).unwrap(), "{}");
    }
}
