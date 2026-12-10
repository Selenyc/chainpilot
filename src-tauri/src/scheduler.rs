use crate::config::ScheduleConfig;
use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveTime, TimeZone, Timelike};

fn matches_day(schedule: &ScheduleConfig, date: NaiveDate) -> bool {
    schedule.weekdays.is_empty()
        || schedule
            .weekdays
            .contains(&(date.weekday().number_from_monday() as u8))
}

pub fn due<T: TimeZone>(
    schedule: &ScheduleConfig,
    now: DateTime<T>,
    consumed: Option<NaiveDate>,
) -> bool {
    schedule.enabled
        && consumed != Some(now.date_naive())
        && matches_day(schedule, now.date_naive())
        && NaiveTime::parse_from_str(&schedule.time_hhmm, "%H:%M")
            .is_ok_and(|time| time.hour() == now.hour() && time.minute() == now.minute())
}

pub fn next(
    schedule: &ScheduleConfig,
    now: DateTime<Local>,
    consumed: Option<NaiveDate>,
) -> Option<DateTime<Local>> {
    if !schedule.enabled {
        return None;
    }
    let time = NaiveTime::parse_from_str(&schedule.time_hhmm, "%H:%M").ok()?;
    let mut date = now.date_naive();
    for _ in 0..15 {
        if Some(date) != consumed && matches_day(schedule, date) {
            let candidates = Local.from_local_datetime(&date.and_time(time));
            if let Some(candidate) = [candidates.earliest(), candidates.latest()]
                .into_iter()
                .flatten()
                .find(|candidate| *candidate + chrono::Duration::minutes(1) > now)
            {
                return Some(candidate);
            }
        }
        date = date.succ_opt()?;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    #[test]
    fn matches_local_slot_and_weekday() {
        let mut schedule = ScheduleConfig {
            enabled: true,
            time_hhmm: "05:00".into(),
            weekdays: vec![1],
        };
        let monday = Utc.with_ymd_and_hms(2026, 12, 7, 5, 0, 59).unwrap();
        assert!(due(&schedule, monday, None));
        assert!(!due(&schedule, monday + chrono::Duration::days(1), None));
        assert!(!due(&schedule, monday + chrono::Duration::minutes(1), None));
        schedule.weekdays.clear();
        assert!(due(&schedule, monday + chrono::Duration::days(1), None));
        schedule.enabled = false;
        assert!(!due(&schedule, monday, None));
    }

    #[test]
    fn suppresses_a_previously_consumed_date() {
        let schedule = ScheduleConfig {
            enabled: true,
            ..Default::default()
        };
        let now = Utc.with_ymd_and_hms(2026, 12, 7, 5, 0, 1).unwrap();
        let date = now.date_naive();
        assert!(!due(&schedule, now, Some(date)));
        assert!(due(&schedule, now + chrono::Duration::days(1), Some(date)));
    }
}
