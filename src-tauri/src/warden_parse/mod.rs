//! Минимальный разбор записей Warden для Твинофермы:
//! только ники/проходки (самоцветы грёз) и бои Арены.
//!
//! Модули взяты из PW Warden без изменений протокола; из записи читаются
//! уже расшифрованные потоки `расшифровка/s2c*.bin`.

pub mod arena;
pub mod containers;
pub mod frame;
pub mod gems;
pub mod tables;

/// `ДД.ММ.ГГГГ ЧЧ:ММ:СС` по Москве (UTC+3).
pub(crate) fn msk_datetime(ts: i64) -> String {
    if ts <= 0 {
        return String::new();
    }
    let secs = ts + 3 * 3600;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{d:02}.{m:02}.{y} {:02}:{:02}:{:02}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

pub(crate) fn msk_datetime_ms(ts: f64) -> String {
    if !ts.is_finite() || ts <= 0.0 {
        return String::new();
    }
    let whole = ts.floor() as i64;
    let ms = ((ts - whole as f64) * 1000.0).round() as i64;
    let base = msk_datetime(whole);
    if ms > 0 {
        format!("{base}.{ms:03}")
    } else {
        base
    }
}

fn civil_from_days(z0: i64) -> (i64, u32, u32) {
    let z = z0 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
