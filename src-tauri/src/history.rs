use crate::{
    config::StepConfig,
    engine::{RunRecord, Status},
};
use chrono::{DateTime, Days, NaiveDate, Utc};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

pub const MATRIX_MAX_DAYS: u32 = 366;
pub const SNAPSHOT_RUNS: usize = 200;

pub fn keep_history(history: &mut Vec<RunRecord>, today: NaiveDate) {
    let cutoff = today - Days::new(u64::from(MATRIX_MAX_DAYS - 1));
    let mut index = 0;
    history.retain(|record| {
        let keep = index < SNAPSHOT_RUNS
            || record
                .started_at
                .with_timezone(&crate::scheduler::beijing_offset())
                .date_naive()
                >= cutoff;
        index += 1;
        keep
    });
}

#[derive(Serialize)]
pub struct MatrixHistory {
    dates: Vec<NaiveDate>,
    steps: Vec<MatrixStep>,
    cells: Vec<MatrixCell>,
}

#[derive(Serialize)]
struct MatrixStep {
    id: String,
    name: String,
    group: Option<String>,
    accent_color: Option<String>,
    icon: Option<String>,
    avatar_path: Option<String>,
}

#[derive(Serialize)]
struct MatrixCell {
    step_id: String,
    date: NaiveDate,
    status: Option<Status>,
    duration_ms: Option<u64>,
    run_id: Option<String>,
    log_path: Option<String>,
    screenshot_path: Option<String>,
    error: Option<String>,
}

fn priority(status: Status) -> u8 {
    match status {
        Status::Succeeded => 0,
        Status::Warning | Status::Aborted => 1,
        Status::Failed => 2,
        Status::TimedOut => 3,
    }
}

pub fn matrix(
    steps: &[StepConfig],
    runs: &[RunRecord],
    log_dir: &Path,
    today: NaiveDate,
    days: Option<u32>,
) -> MatrixHistory {
    let days = days.unwrap_or(14).clamp(1, MATRIX_MAX_DAYS);
    let dates: Vec<_> = (0..days)
        .rev()
        .map(|offset| today - Days::new(u64::from(offset)))
        .collect();
    let mut matrix_steps = Vec::new();
    let mut seen = HashSet::new();
    for step in steps {
        seen.insert(&step.id);
        matrix_steps.push(MatrixStep {
            id: step.id.clone(),
            name: step.name.clone(),
            group: Some(step.group.clone()),
            accent_color: Some(step.accent_color.clone()),
            icon: Some(step.icon.clone()),
            avatar_path: step.avatar_path.clone(),
        });
    }
    let mut winners = HashMap::<_, (DateTime<Utc>, &RunRecord, _)>::new();
    // Newest history is stored first, so deleted steps keep their latest known names.
    for run in runs {
        let date = run
            .started_at
            .with_timezone(&crate::scheduler::beijing_offset())
            .date_naive();
        if date < dates[0] || date > today {
            continue;
        }
        for step in &run.steps {
            if seen.insert(&step.id) {
                matrix_steps.push(MatrixStep {
                    id: step.id.clone(),
                    name: step.name.clone(),
                    group: None,
                    accent_color: None,
                    icon: None,
                    avatar_path: None,
                });
            }
            let current = (run.started_at, run, step);
            let winner = winners.entry((step.id.as_str(), date)).or_insert(current);
            if (priority(step.status), run.started_at) > (priority(winner.2.status), winner.0) {
                *winner = current;
            }
        }
    }
    let mut cells = Vec::new();
    for step in &matrix_steps {
        for &date in &dates {
            let mut cell = MatrixCell {
                step_id: step.id.clone(),
                date,
                status: None,
                duration_ms: None,
                run_id: None,
                log_path: None,
                screenshot_path: None,
                error: None,
            };
            if let Some((_, run, record)) = winners.get(&(step.id.as_str(), date)) {
                cell.status = Some(record.status);
                cell.duration_ms = Some(record.duration_ms);
                cell.run_id = Some(run.id.clone());
                cell.log_path = record.step_log_path.clone().or_else(|| {
                    let file = &run.log_file;
                    (file.ends_with(".log") && !file.contains(['/', '\\', ':']))
                        .then(|| log_dir.join(file).to_string_lossy().into_owned())
                });
                cell.screenshot_path = record.screenshot_path.clone();
                cell.error = record.error.clone().or_else(|| {
                    record
                        .status
                        .failure_summary(&record.phase, record.exit_code)
                });
            }
            cells.push(cell);
        }
    }
    MatrixHistory {
        dates,
        steps: matrix_steps,
        cells,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::Config, engine::Trigger};
    use chrono::TimeZone;

    fn run(id: &str, date: NaiveDate, hour: u32, status: Status) -> RunRecord {
        let time = crate::scheduler::beijing_offset()
            .from_local_datetime(&date.and_hms_opt(hour, 0, 0).unwrap())
            .single()
            .unwrap();
        // Old records carried the run log file name but no step-level artifact fields.
        serde_json::from_value(serde_json::json!({
            "id": id, "trigger": Trigger::Manual, "started_at": time.to_utc(), "duration_ms": 5,
            "status": status, "succeeded": 0, "failed": 0, "log_file": format!("{id}.log"),
            "steps": [{ "id": "archived", "name": "历史步骤", "status": status, "phase": "main",
                "attempts": 1, "duration_ms": 4, "exit_code": 7 }]
        }))
        .unwrap()
    }

    #[test]
    fn matrix_covers_fourteen_local_days_and_selects_severity_then_recency() {
        let mut config: Config =
            serde_json::from_str(include_str!("../../config.example.json")).unwrap();
        config.steps[0].avatar_path = Some("C:/chainpilot/icons/daily.png".into());
        let today = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        let first = today - Days::new(13);
        let mut timed_out = run("winning", today, 14, Status::TimedOut);
        timed_out.steps[0].step_log_path = Some(r"C:\logs\step.log".into());
        timed_out.steps[0].screenshot_path = Some(r"C:\screenshots\shot.png".into());
        let runs = [
            run("latest-success", today, 19, Status::Succeeded),
            run("latest-abort", today, 18, Status::Aborted),
            run("latest-fail", today, 17, Status::Failed),
            timed_out,
            run("earlier-timeout", today, 13, Status::TimedOut),
            run("older-fail", first, 12, Status::Failed),
            run("out-of-range", first - Days::new(1), 12, Status::Failed),
        ];
        assert!(runs[5].error.is_none() && runs[5].steps[0].screenshot_path.is_none());
        let matrix = matrix(&config.steps, &runs, Path::new(r"C:\logs"), today, None);
        assert_eq!(matrix.dates.len(), 14);
        assert_eq!((matrix.dates[0], matrix.dates[13]), (first, today));
        assert_eq!(
            matrix
                .steps
                .iter()
                .map(|step| step.id.as_str())
                .collect::<Vec<_>>(),
            ["daily", "maintenance", "archived"]
        );
        assert_eq!(
            matrix.steps[0].avatar_path.as_deref(),
            Some("C:/chainpilot/icons/daily.png")
        );
        assert_eq!(matrix.steps[2].avatar_path, None);
        assert_eq!(matrix.cells.len(), 42);
        let cell = &matrix.cells[41];
        assert_eq!(
            (cell.status, cell.duration_ms),
            (Some(Status::TimedOut), Some(4))
        );
        assert_eq!(cell.run_id.as_deref(), Some("winning"));
        assert_eq!(cell.log_path.as_deref(), Some(r"C:\logs\step.log"));
        assert_eq!(
            cell.screenshot_path.as_deref(),
            Some(r"C:\screenshots\shot.png")
        );
        assert!(cell.error.as_ref().unwrap().contains("超时"));
        let old = &matrix.cells[28];
        assert_eq!(old.log_path.as_deref(), Some(r"C:\logs\older-fail.log"));
        assert!(old.error.as_ref().unwrap().contains('7'));
        assert!(matrix.cells[0].status.is_none());
        assert!(matrix.cells[29].status.is_none());
    }

    #[test]
    fn keeps_recent_matrix_runs_above_the_snapshot_limit() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        let mut runs = (0..=SNAPSHOT_RUNS)
            .map(|i| run(&i.to_string(), today, 12, Status::Succeeded))
            .collect::<Vec<_>>();
        runs.push(run(
            "expired",
            today - Days::new(u64::from(MATRIX_MAX_DAYS)),
            12,
            Status::Succeeded,
        ));
        keep_history(&mut runs, today);
        assert_eq!(runs.len(), SNAPSHOT_RUNS + 1);
        assert!(runs.iter().all(|run| run.id != "expired"));
    }
}
