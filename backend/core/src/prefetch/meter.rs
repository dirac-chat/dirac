//! The network limit: how much the pre-fetch received in the current
//! period, and when the period ends. Periods are calendar periods in the
//! machine's local time: the hour, the day from midnight, the week from
//! Monday, the month from the 1st. Usage is recorded per local hour, so a
//! change of period reads what the new period already used.

use chrono::{DateTime, Datelike, Duration, Local, NaiveDate, NaiveDateTime, TimeZone, Timelike};

pub use dirac_protocol::prefetch::PrefetchPeriod as Period;

/// The key of the local hour `at` falls in, as usage is recorded:
/// `YYYY-MM-DDTHH`, which sorts as time does.
pub fn hour_key<Tz: TimeZone>(at: &DateTime<Tz>) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}",
        at.year(),
        at.month(),
        at.day(),
        at.hour()
    )
}

/// The local start of the period `at` falls in.
fn start_of(period: Period, at: NaiveDateTime) -> NaiveDateTime {
    let date = at.date();
    let midnight = |d: NaiveDate| d.and_hms_opt(0, 0, 0).expect("midnight exists");
    match period {
        Period::Hour => date.and_hms_opt(at.hour(), 0, 0).expect("an hour exists"),
        Period::Day => midnight(date),
        Period::Week => {
            midnight(date - Duration::days(i64::from(date.weekday().num_days_from_monday())))
        }
        Period::Month => midnight(date.with_day(1).expect("the 1st exists")),
    }
}

/// The local start of the period after the one `at` falls in.
fn end_of(period: Period, at: NaiveDateTime) -> NaiveDateTime {
    let start = start_of(period, at);
    match period {
        Period::Hour => start + Duration::hours(1),
        Period::Day => start + Duration::days(1),
        Period::Week => start + Duration::days(7),
        Period::Month => {
            let (y, m) = if start.month() == 12 {
                (start.year() + 1, 1)
            } else {
                (start.year(), start.month() + 1)
            };
            NaiveDate::from_ymd_opt(y, m, 1)
                .expect("a 1st exists")
                .and_hms_opt(0, 0, 0)
                .expect("midnight exists")
        }
    }
}

/// The hour keys from the start of `period` around `at` (local), the first
/// one included: usage at or after it counts.
pub fn first_hour_key(period: Period, at: DateTime<Local>) -> String {
    let start = start_of(period, at.naive_local());
    format!(
        "{:04}-{:02}-{:02}T{:02}",
        start.year(),
        start.month(),
        start.day(),
        start.hour()
    )
}

/// When the period around `at` ends, in milliseconds since the epoch.
/// Where the local clock skips the moment (a change of daylight saving
/// time), the first moment after it.
pub fn period_end_ms(period: Period, at: DateTime<Local>) -> u64 {
    let end = end_of(period, at.naive_local());
    let mut probe = end;
    for _ in 0..4 {
        if let Some(local) = Local.from_local_datetime(&probe).earliest() {
            return local.timestamp_millis().max(0) as u64;
        }
        probe += Duration::minutes(30);
    }
    (at.timestamp_millis().max(0) as u64) + 3_600_000
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
    }

    #[test]
    fn periods_start_and_end_on_calendar_bounds() {
        let t = at("2026-12-31 23:30");
        assert_eq!(start_of(Period::Hour, t), at("2026-12-31 23:00"));
        assert_eq!(end_of(Period::Hour, t), at("2027-01-01 00:00"));
        assert_eq!(end_of(Period::Day, t), at("2027-01-01 00:00"));
        assert_eq!(start_of(Period::Month, t), at("2026-12-01 00:00"));
        assert_eq!(end_of(Period::Month, t), at("2027-01-01 00:00"));
        // 2026-12-31 is a Thursday: the week began on Monday the 28th.
        assert_eq!(start_of(Period::Week, t), at("2026-12-28 00:00"));
        assert_eq!(end_of(Period::Week, t), at("2027-01-04 00:00"));
        let feb = at("2028-02-29 12:00");
        assert_eq!(end_of(Period::Month, feb), at("2028-03-01 00:00"));
    }

    #[test]
    fn hour_keys_sort_as_time_does() {
        let a = Local
            .from_local_datetime(&at("2026-01-09 23:00"))
            .earliest()
            .unwrap();
        let b = Local
            .from_local_datetime(&at("2026-01-10 01:00"))
            .earliest()
            .unwrap();
        assert!(hour_key(&a) < hour_key(&b));
        assert_eq!(hour_key(&a), "2026-01-09T23");
        assert_eq!(first_hour_key(Period::Month, a), "2026-01-01T00");
        assert!(period_end_ms(Period::Day, a) > a.timestamp_millis() as u64);
    }
}
