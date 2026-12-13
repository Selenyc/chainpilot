use crate::config::ScheduleConfig;
use chrono::{DateTime, Datelike, NaiveDate, NaiveTime, TimeZone, Timelike};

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
    now: DateTime<chrono::FixedOffset>,
    consumed: Option<NaiveDate>,
) -> Option<DateTime<chrono::FixedOffset>> {
    if !schedule.enabled {
        return None;
    }
    let time = NaiveTime::parse_from_str(&schedule.time_hhmm, "%H:%M").ok()?;
    let mut date = now.date_naive();
    for _ in 0..15 {
        if Some(date) != consumed && matches_day(schedule, date) {
            let candidates = now.timezone().from_local_datetime(&date.and_time(time));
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

pub fn beijing_offset() -> chrono::FixedOffset {
    chrono::FixedOffset::east_opt(8 * 3600).unwrap()
}

pub fn beijing_now() -> DateTime<chrono::FixedOffset> {
    chrono::Utc::now().with_timezone(&beijing_offset())
}

/// Only instances created for a Windows wake request may close themselves.
/// A normal tray session and a window taken over by the user are persistent.
pub struct WakeLifetime {
    temporary: bool,
    ran: bool,
}

impl WakeLifetime {
    pub fn new(temporary: bool) -> Self {
        Self {
            temporary,
            ran: false,
        }
    }

    pub fn keep_open(&mut self) {
        self.temporary = false;
    }

    pub fn finished(&mut self, triggered: bool, elapsed: std::time::Duration) -> bool {
        self.ran |= triggered;
        // A one-minute lead plus the entire target minute and a polling margin.
        self.temporary && (self.ran || elapsed.as_secs() >= 125)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    #[test]
    fn only_temporary_wake_sessions_expire() {
        use std::time::Duration;
        let mut tray = WakeLifetime::new(false);
        let mut background = WakeLifetime::new(true);
        let mut missed = WakeLifetime::new(true);
        assert!(!tray.finished(true, Duration::from_secs(3600)));
        assert!(!background.finished(false, Duration::from_secs(60)));
        assert!(background.finished(true, Duration::from_secs(61)));
        assert!(background.finished(false, Duration::from_secs(62)));
        background.keep_open();
        assert!(!background.finished(false, Duration::from_secs(130)));
        assert!(!background.finished(true, Duration::from_secs(3600)));
        assert!(!missed.finished(false, Duration::from_secs(124)));
        assert!(missed.finished(false, Duration::from_secs(125)));
    }

    #[test]
    fn wake_minute_is_early_even_across_utc_dates() {
        let s = ScheduleConfig {
            enabled: true,
            time_hhmm: "05:01".into(),
            weekdays: vec![1],
            ..Default::default()
        };
        let wake = Utc
            .with_ymd_and_hms(2026, 12, 6, 21, 0, 0)
            .unwrap()
            .with_timezone(&beijing_offset());
        let slot = wake + chrono::Duration::minutes(1);
        assert_eq!(next(&s, wake, None), Some(slot));
        assert!(!due(&s, wake, None));
        assert!(due(&s, slot, None));
        assert!(!due(&s, slot, Some(slot.date_naive())));
    }

    #[test]
    fn matches_local_slot_and_weekday() {
        let mut schedule = ScheduleConfig {
            enabled: true,
            time_hhmm: "05:00".into(),
            weekdays: vec![1],
            ..Default::default()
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
            time_hhmm: "05:01".into(),
            ..Default::default()
        };
        let now = Utc.with_ymd_and_hms(2026, 12, 7, 5, 1, 1).unwrap();
        let date = now.date_naive();
        assert!(!due(&schedule, now, Some(date)));
        assert!(due(&schedule, now + chrono::Duration::days(1), Some(date)));
    }
}
