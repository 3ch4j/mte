//! Pure retry/backoff policy matching `docs/plan-provider-retry.md`.
//!
//! Only HTTP `{408, 429, 502, 503, 504, 529}` are transient. `500` and connect-timeout failures
//! are never retried. Backoff uses bounded 0.75–1.0 jitter, and `Retry-After` supports both
//! delta-seconds and RFC 9110 HTTP-date forms.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Statuses considered transient by the retry contract.
pub const RETRYABLE_STATUSES: [u16; 6] = [408, 429, 502, 503, 504, 529];

pub fn is_retryable_status(status: u16) -> bool {
    RETRYABLE_STATUSES.contains(&status)
}

/// Current Unix time in milliseconds (used for HTTP-date `Retry-After`).
pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn is_delta_seconds(value: &str) -> bool {
    let Some((whole, fraction)) = value.split_once('.') else {
        return !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
    };
    !whole.is_empty()
        && !fraction.is_empty()
        && whole.bytes().all(|b| b.is_ascii_digit())
        && fraction.bytes().all(|b| b.is_ascii_digit())
}

fn parse_time_of_day(value: &str) -> Option<i64> {
    let mut parts = value.split(':');
    let hour: i64 = parts.next()?.parse().ok()?;
    let minute: i64 = parts.next()?.parse().ok()?;
    let second: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=60).contains(&second) {
        return None;
    }
    Some(hour * 3600 + minute * 60 + second.min(59))
}

fn month_from_name(name: &str) -> Option<u32> {
    match name.to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = year - if month <= 2 { 1 } else { 0 };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let month = month as i64;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_to_unix_ms(year: i64, month: u32, day: u32, time_seconds: i64) -> Option<i64> {
    if !(1..=12).contains(&month) {
        return None;
    }
    let max_day = days_in_month(year, month);
    if day == 0 || day > max_day {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some(days * 86_400_000 + time_seconds * 1000)
}

fn parse_http_date_ms(text: &str) -> Option<i64> {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    // IMF-fixdate: Sun, 06 Nov 1994 08:49:37 GMT
    if tokens.len() == 5 || tokens.len() == 6 {
        let weekday = tokens[0];
        if weekday.ends_with(',')
            && weekday.len() >= 3
            && (tokens.len() == 5 || tokens.last().is_some_and(|t| t.eq_ignore_ascii_case("GMT")))
        {
            let day: u32 = tokens[1].parse().ok()?;
            let month = month_from_name(tokens[2])?;
            let year: i64 = tokens[3].parse().ok()?;
            if !(1000..=9999).contains(&year) {
                return None;
            }
            let time = parse_time_of_day(tokens[4])?;
            return civil_to_unix_ms(year, month, day, time);
        }
    }
    // RFC 850: Sunday, 06-Nov-94 08:49:37 GMT
    if tokens.len() == 3 || tokens.len() == 4 {
        let weekday = tokens[0];
        if weekday.ends_with(',')
            && weekday.len() >= 3
            && (tokens.len() == 3 || tokens.last().is_some_and(|t| t.eq_ignore_ascii_case("GMT")))
        {
            let mut date_parts = tokens[1].split('-');
            let day: u32 = date_parts.next()?.parse().ok()?;
            let month = month_from_name(date_parts.next()?)?;
            let year_raw = date_parts.next()?;
            if date_parts.next().is_some() {
                return None;
            }
            let mut year: i64 = year_raw.parse().ok()?;
            if year_raw.len() == 2 {
                year += if year >= 69 { 1900 } else { 2000 };
            } else if year_raw.len() != 4 {
                return None;
            }
            let time = parse_time_of_day(tokens[2])?;
            return civil_to_unix_ms(year, month, day, time);
        }
    }
    // asctime: Sun Nov  6 08:49:37 1994
    if tokens.len() == 5 {
        let month = month_from_name(tokens[1])?;
        let day: u32 = tokens[2].parse().ok()?;
        let time = parse_time_of_day(tokens[3])?;
        let year: i64 = tokens[4].parse().ok()?;
        if !(1000..=9999).contains(&year) {
            return None;
        }
        return civil_to_unix_ms(year, month, day, time);
    }
    None
}

/// Parse `Retry-After` with an explicit "now" clock (milliseconds since Unix epoch).
/// Delta-seconds returns `ceil(seconds * 1000)`; HTTP-date returns `max(0, date - now)`.
pub fn parse_retry_after_ms_at(value: &str, now_ms: u64) -> Option<u64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if is_delta_seconds(trimmed) {
        let seconds: f64 = trimmed.parse().ok()?;
        if !seconds.is_finite() || seconds < 0.0 {
            return None;
        }
        let ms = (seconds * 1000.0).ceil();
        if !ms.is_finite() || ms < 0.0 {
            return None;
        }
        return Some(ms.min(u64::MAX as f64) as u64);
    }
    if trimmed.starts_with('-') && is_delta_seconds(trimmed.trim_start_matches('-')) {
        return None;
    }
    let parsed_ms = parse_http_date_ms(trimmed)?;
    let now = now_ms.min(i64::MAX as u64) as i64;
    if parsed_ms <= now {
        Some(0)
    } else {
        Some((parsed_ms - now) as u64)
    }
}

/// Parse a `Retry-After` header value in delta-seconds or HTTP-date form into milliseconds.
pub fn parse_retry_after_ms(value: &str) -> Option<u64> {
    parse_retry_after_ms_at(value, now_epoch_ms())
}

/// Deterministic exponential backoff with bounded 0.75–1.0 jitter.
/// `attempt` is 0-based (first retry is 0). A valid `Retry-After` overrides the computed delay,
/// still capped by `max_ms`.
pub fn retry_delay_ms_with_random(
    attempt: u32,
    base_ms: u64,
    max_ms: u64,
    retry_after_ms: Option<u64>,
    random: f64,
) -> u64 {
    if let Some(ms) = retry_after_ms {
        return ms.min(max_ms);
    }
    let exponent = attempt.min(20);
    let exp = base_ms.saturating_mul(1u64 << exponent);
    let capped = exp.min(max_ms);
    if capped == 0 {
        return 0;
    }
    let r = if random.is_finite() {
        random.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let delay = (capped as f64 * (0.75 + 0.25 * r)).round();
    delay.clamp(0.0, max_ms as f64) as u64
}

fn random_unit() -> f64 {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    let mut z =
        counter.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ nanos.rotate_left(17) ^ 0xD1B5_4A32_D192_ED03;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    ((z >> 11) as f64) / ((1u64 << 53) as f64)
}

/// Retry delay in milliseconds using the live jitter source.
pub fn retry_delay_ms(attempt: u32, base_ms: u64, max_ms: u64, retry_after_ms: Option<u64>) -> u64 {
    retry_delay_ms_with_random(attempt, base_ms, max_ms, retry_after_ms, random_unit())
}

pub fn duration_from_ms(ms: u64) -> Duration {
    Duration::from_millis(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retryable_status_matrix_is_strict() {
        for status in [408, 429, 502, 503, 504, 529] {
            assert!(is_retryable_status(status), "{status}");
        }
        for status in [200, 301, 400, 401, 403, 404, 422, 500, 501, 505, 599] {
            assert!(!is_retryable_status(status), "{status}");
        }
    }

    #[test]
    fn backoff_is_exponential_capped_and_jittered() {
        // 0.75..=1.0 jitter around exponential delay.
        for random in [0.0, 0.5, 1.0] {
            let delay = retry_delay_ms_with_random(0, 500, 30_000, None, random);
            assert!((375..=500).contains(&delay), "attempt 0 delay {delay}");
            let delay = retry_delay_ms_with_random(1, 500, 30_000, None, random);
            assert!((750..=1000).contains(&delay), "attempt 1 delay {delay}");
            let delay = retry_delay_ms_with_random(2, 500, 30_000, None, random);
            assert!((1500..=2000).contains(&delay), "attempt 2 delay {delay}");
            let delay = retry_delay_ms_with_random(10, 500, 30_000, None, random);
            assert!((22_500..=30_000).contains(&delay), "capped delay {delay}");
        }
        assert_eq!(retry_delay_ms_with_random(0, 500, 30_000, None, 0.0), 375);
        assert_eq!(retry_delay_ms_with_random(0, 500, 30_000, None, 1.0), 500);
        assert_eq!(retry_delay_ms_with_random(1, 500, 30_000, None, 0.0), 750);
        assert_eq!(retry_delay_ms_with_random(1, 500, 30_000, None, 1.0), 1_000);
        // Live jitter stays bounded.
        for _ in 0..50 {
            let live = retry_delay_ms(0, 500, 30_000, None);
            assert!((375..=500).contains(&live), "live delay {live}");
        }
    }

    #[test]
    fn retry_after_delta_and_http_date_are_capped() {
        assert_eq!(parse_retry_after_ms_at("2", 0), Some(2_000));
        assert_eq!(parse_retry_after_ms_at("0.5", 0), Some(500));
        assert_eq!(parse_retry_after_ms_at("0", 0), Some(0));
        assert_eq!(parse_retry_after_ms_at("-5", 0), None);
        assert_eq!(parse_retry_after_ms_at("5s", 0), None);
        assert_eq!(parse_retry_after_ms_at("1e5", 0), None);
        assert_eq!(parse_retry_after_ms_at("garbage", 0), None);

        // IMF-fixdate: Sun, 06 Nov 1994 08:49:37 GMT -> 784111777000 ms.
        let date = "Sun, 06 Nov 1994 08:49:37 GMT";
        assert_eq!(
            parse_retry_after_ms_at(date, 784_111_777_000 - 2_500),
            Some(2_500)
        );
        assert_eq!(
            parse_retry_after_ms_at(date, 784_111_777_000 + 10_000),
            Some(0)
        );
        // RFC 850 and asctime forms.
        assert_eq!(
            parse_retry_after_ms_at("Sunday, 06-Nov-94 08:49:37 GMT", 784_111_777_000 - 1_000),
            Some(1_000)
        );
        assert_eq!(
            parse_retry_after_ms_at("Sun Nov  6 08:49:37 1994", 784_111_777_000 - 1_000),
            Some(1_000)
        );
        // Reject lenient date-like garbage.
        assert_eq!(parse_retry_after_ms_at("-5", 0), None);
        assert_eq!(parse_retry_after_ms_at("2 3", 0), None);

        assert_eq!(
            retry_delay_ms_with_random(5, 10, 1_000, Some(250), 0.0),
            250
        );
        assert_eq!(
            retry_delay_ms_with_random(0, 10, 1_000, Some(9_999), 1.0),
            1_000
        );
    }
}
