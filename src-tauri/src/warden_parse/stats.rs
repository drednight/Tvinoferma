//! Характеристики своего персонажа из `cmd 50 (0x32)` внутри опкода 34.
//!
//! Раскладка проверена по окну «Характеристики» (как в PW Warden,
//! `docs/справка/характеристики_свои_2026-12-23.md`). Пакет приходит своему
//! клиенту, поэтому его можно однозначно привязать к запущенному персонажу
//! по PID потока.
//!
//! Для карточки берётся снимок при запуске персонажа (последний снимок
//! стартовой серии до первого длительного разрыва в потоке) — он не зависит
//! от бафов, которые приходят позже. Из остальных снимков отбрасываются
//! явно бафнутые, а среди оставшихся выбираются лучшие наборы по ПА и ПЗ.

use serde::Serialize;

use super::frame::Pkt;

/// Разрыв в байтах потока, после которого снимок cmd 50 уже не считается
/// частью стартовой серии характеристик.
const LAUNCH_CLUSTER_GAP: usize = 128 * 1024;

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SelfStats {
    pub level: u32,
    pub endurance: u32,
    pub intelligence: u32,
    pub strength: u32,
    pub agility: u32,
    pub hp: u32,
    pub mp: u32,
    pub level_bonus: u32,
    pub phys_attack: u32,
    pub phys_defense: u32,
    pub mag_attack: u32,
    pub crit_chance: u32,
    pub evasion: u32,
    pub accuracy: u32,
    pub pa: u32,
    pub pz: u32,
    pub morale: u32,
    pub phys_penetration: u32,
    pub mag_penetration: u32,
    pub pve_pa: u32,
    pub pve_pz: u32,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct StatsSets {
    pub pa: SelfStats,
    pub pz: SelfStats,
}

#[derive(Clone, Debug)]
struct Snapshot {
    offset: usize,
    stats: SelfStats,
}

fn u32_at(b: &[u8], p: usize) -> u32 {
    b.get(p..p + 4)
        .map(|x| u32::from_le_bytes([x[0], x[1], x[2], x[3]]))
        .unwrap_or(0)
}

fn snapshots(s2c: &[u8], packets: &[Pkt]) -> Vec<Snapshot> {
    let mut out = Vec::new();
    for p in packets {
        if p.opcode != 34 || p.len < 24 {
            continue;
        }
        let Some(body) = s2c.get(p.body..p.body + p.len) else {
            continue;
        };
        let Some((size, q)) = pwcap::protocol::read_cuint(body, 0) else {
            continue;
        };
        if size as usize != p.len - q || q + 2 > body.len() {
            continue;
        }
        if u16::from_le_bytes([body[q], body[q + 1]]) != 50 {
            continue;
        }
        // Поля cmd 50 занимают 400 байт после команды.
        if q + 2 + 400 > body.len() {
            continue;
        }
        let f = |off: usize| u32_at(body, q + 2 + off);
        out.push(Snapshot {
            offset: p.offset,
            stats: SelfStats {
                level: f(24),
                endurance: f(48),
                intelligence: f(52),
                strength: f(56),
                agility: f(60),
                hp: f(64),
                mp: f(72),
                level_bonus: f(392),
                phys_attack: f(104).max(f(108)),
                phys_defense: f(188),
                mag_attack: f(160).max(f(164)),
                crit_chance: f(12),
                evasion: f(192),
                accuracy: f(100),
                pa: f(4),
                pz: f(8),
                morale: f(36),
                phys_penetration: f(40),
                mag_penetration: f(44),
                pve_pa: f(28),
                pve_pz: f(32),
            },
        });
    }
    out.sort_by_key(|s| s.offset);
    out
}

fn launch_snapshot(snaps: &[Snapshot]) -> Option<SelfStats> {
    let first = snaps.first()?;
    let mut last = first;
    for snap in &snaps[1..] {
        let gap = snap.offset.saturating_sub(last.offset);
        if gap > LAUNCH_CLUSTER_GAP {
            break;
        }
        last = snap;
    }
    Some(last.stats.clone())
}

/// Заметный рост значения относительно стартового снимка: больше чем на 2%
/// (но не меньше чем на единицу), чтобы не считать шумом округление.
fn increased(value: u32, baseline: u32) -> bool {
    value > baseline.saturating_add((baseline / 50).max(1))
}

/// Насколько снимок похож на бафнутый относительно стартового: баф обычно
/// поднимает сразу несколько характеристик. Учитываем все показатели из
/// `SelfStats`, кроме уровня: он меняется от прокачки, а не от бафа.
fn buff_score(stats: &SelfStats, base: &SelfStats) -> u8 {
    let mut score = 0u8;
    let mut check = |value: u32, baseline: u32| {
        if increased(value, baseline) {
            score += 1;
        }
    };
    check(stats.endurance, base.endurance);
    check(stats.intelligence, base.intelligence);
    check(stats.strength, base.strength);
    check(stats.agility, base.agility);
    check(stats.hp, base.hp);
    check(stats.mp, base.mp);
    check(stats.level_bonus, base.level_bonus);
    check(stats.phys_attack, base.phys_attack);
    check(stats.phys_defense, base.phys_defense);
    check(stats.mag_attack, base.mag_attack);
    check(stats.crit_chance, base.crit_chance);
    check(stats.evasion, base.evasion);
    check(stats.accuracy, base.accuracy);
    check(stats.pa, base.pa);
    check(stats.pz, base.pz);
    check(stats.morale, base.morale);
    check(stats.phys_penetration, base.phys_penetration);
    check(stats.mag_penetration, base.mag_penetration);
    check(stats.pve_pa, base.pve_pa);
    check(stats.pve_pz, base.pve_pz);
    score
}

fn best_sets(snaps: &[Snapshot], base: &SelfStats) -> StatsSets {
    let mut best_pa = base.clone();
    let mut best_pz = base.clone();
    for snap in snaps {
        if buff_score(&snap.stats, base) >= 3 {
            continue;
        }
        if snap.stats.pa > best_pa.pa {
            best_pa = snap.stats.clone();
        }
        if snap.stats.pz > best_pz.pz {
            best_pz = snap.stats.clone();
        }
    }
    StatsSets {
        pa: best_pa,
        pz: best_pz,
    }
}

/// Стартовые характеристики без бафов и лучшие сеты ПА/ПЗ за запись.
pub fn extract_full(s2c: &[u8], packets: &[Pkt]) -> (Option<SelfStats>, Option<StatsSets>) {
    let snaps = snapshots(s2c, packets);
    let Some(base) = launch_snapshot(&snaps) else {
        return (None, None);
    };
    let sets = best_sets(&snaps, &base);
    (Some(base), Some(sets))
}

/// Дополнить лучшие сеты ПА/ПЗ по новому фрагменту потока, не меняя
/// уже найденные стартовые характеристики (для инкрементального разбора).
pub fn extend_sets(
    s2c: &[u8],
    packets: &[Pkt],
    base: &SelfStats,
    current: Option<&StatsSets>,
) -> Option<StatsSets> {
    let snaps = snapshots(s2c, packets);
    if snaps.is_empty() {
        return None;
    }
    let mut sets = current.cloned().unwrap_or_else(|| StatsSets {
        pa: base.clone(),
        pz: base.clone(),
    });
    for snap in &snaps {
        if buff_score(&snap.stats, base) >= 3 {
            continue;
        }
        if snap.stats.pa > sets.pa.pa {
            sets.pa = snap.stats.clone();
        }
        if snap.stats.pz > sets.pz.pz {
            sets.pz = snap.stats.clone();
        }
    }
    Some(sets)
}

/// Стартовые (не бафнутые) характеристики персонажа в потоке `s2c`.
pub fn extract(s2c: &[u8], packets: &[Pkt]) -> Option<SelfStats> {
    extract_full(s2c, packets).0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields_with(
        hp: u32,
        pa: u32,
        pz: u32,
        crit: u32,
        morale: u32,
        evasion: u32,
        phys_attack: u32,
    ) -> Vec<u8> {
        let mut fields = vec![0u8; 2 + 400];
        fields[0] = 0x32;
        fields[1] = 0x00;
        let put = |f: &mut [u8], off: usize, v: u32| {
            f[2 + off..2 + off + 4].copy_from_slice(&v.to_le_bytes());
        };
        put(&mut fields, 4, pa);
        put(&mut fields, 8, pz);
        put(&mut fields, 12, crit);
        put(&mut fields, 24, 105);
        put(&mut fields, 36, morale);
        put(&mut fields, 48, 133);
        put(&mut fields, 52, 55);
        put(&mut fields, 56, 109);
        put(&mut fields, 60, 849);
        put(&mut fields, 64, hp);
        put(&mut fields, 72, 5661);
        put(&mut fields, 104, phys_attack / 2);
        put(&mut fields, 108, phys_attack);
        put(&mut fields, 160, 14038);
        put(&mut fields, 164, 15000);
        put(&mut fields, 188, 123205);
        put(&mut fields, 192, evasion);
        put(&mut fields, 392, 72);
        fields
    }

    fn set_field(fields: &mut [u8], off: usize, value: u32) {
        fields[2 + off..2 + off + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn push_snapshot(s2c: &mut Vec<u8>, fields: &[u8], offset: usize) -> Pkt {
        let mut payload = Vec::new();
        pwcap::protocol::write_cuint(fields.len() as u32, &mut payload);
        payload.extend_from_slice(fields);

        s2c.push(0x22);
        pwcap::protocol::write_cuint(payload.len() as u32, s2c);
        let body_at = s2c.len();
        s2c.extend_from_slice(&payload);
        Pkt {
            offset,
            opcode: 34,
            body: body_at,
            len: payload.len(),
            ts: None,
            depth: 1,
        }
    }

    #[test]
    fn reads_own_stats_and_maps_card_fields() {
        let fields = fields_with(99126, 554, 413, 79, 10762, 7588, 169193);
        let mut s2c = Vec::new();
        let pkt = push_snapshot(&mut s2c, &fields, 0);
        let r = extract(&s2c, &[pkt]).expect("характеристики не найдены");
        assert_eq!(r.level, 105);
        assert_eq!(r.pa, 554);
        assert_eq!(r.pz, 413);
        assert_eq!(r.hp, 99126);
        assert_eq!(r.mp, 5661);
        assert_eq!(r.phys_attack, 169193);
        assert_eq!(r.mag_attack, 15000);
        assert_eq!(r.phys_defense, 123205);
        assert_eq!(r.endurance, 133);
        assert_eq!(r.intelligence, 55);
        assert_eq!(r.strength, 109);
        assert_eq!(r.agility, 849);
        assert_eq!(r.crit_chance, 79);
        assert_eq!(r.evasion, 7588);
        assert_eq!(r.morale, 10762);
        assert_eq!(r.level_bonus, 72);
    }

    #[test]
    fn takes_last_snapshot_of_launch_burst_not_buffed_later() {
        let mut s2c = Vec::new();
        let packets = vec![
            push_snapshot(&mut s2c, &fields_with(1000, 10, 20, 1, 10, 10, 100), 0),
            push_snapshot(
                &mut s2c,
                &fields_with(50000, 500, 400, 50, 5000, 5000, 100000),
                30_000,
            ),
            // Поздний баф: выше и ПА, и ПЗ, но много признаков бафа.
            push_snapshot(
                &mut s2c,
                &fields_with(70000, 900, 700, 80, 5500, 7000, 150000),
                1_000_000,
            ),
        ];
        let (base, sets) = extract_full(&s2c, &packets);
        let base = base.expect("нет стартовых характеристик");
        assert_eq!(base.hp, 50000);
        assert_eq!(base.pa, 500);
        assert_eq!(base.pz, 400);
        let sets = sets.expect("нет сетов");
        assert_eq!(sets.pa.pa, 500, "бафнутый ПА не должен попадать в сет");
        assert_eq!(sets.pz.pz, 400, "бафнутый ПЗ не должен попадать в сет");
    }

    #[test]
    fn collects_unbuffed_pa_and_pz_sets() {
        let mut s2c = Vec::new();
        let packets = vec![
            push_snapshot(
                &mut s2c,
                &fields_with(50000, 500, 400, 50, 5000, 5000, 100000),
                0,
            ),
            push_snapshot(
                &mut s2c,
                &fields_with(50000, 700, 400, 50, 5000, 5000, 120000),
                400_000,
            ),
            push_snapshot(
                &mut s2c,
                &fields_with(50000, 500, 650, 50, 5000, 5000, 100000),
                600_000,
            ),
            push_snapshot(
                &mut s2c,
                &fields_with(70000, 900, 700, 80, 5500, 7000, 150000),
                1_000_000,
            ),
        ];
        let (base, sets) = extract_full(&s2c, &packets);
        assert_eq!(base.expect("база").hp, 50000);
        let sets = sets.expect("сеты");
        assert_eq!(sets.pa.pa, 700);
        assert_eq!(sets.pa.phys_attack, 120000);
        assert_eq!(sets.pz.pz, 650);
    }

    #[test]
    fn rejects_buffed_snapshot_by_other_tracked_stats() {
        let base_fields = fields_with(50000, 500, 400, 50, 5000, 5000, 100000);
        // HP/MP/крит/дух/уклонение не изменились, но выросли ПА, ПЗ,
        // маг. атака, меткость и выносливость — это тоже признаки бафа.
        let mut buffed_fields = fields_with(50000, 700, 650, 50, 5000, 5000, 100000);
        set_field(&mut buffed_fields, 48, 200);
        set_field(&mut buffed_fields, 100, 50000);
        set_field(&mut buffed_fields, 160, 30000);
        set_field(&mut buffed_fields, 164, 40000);
        let mut s2c = Vec::new();
        let packets = vec![
            push_snapshot(&mut s2c, &base_fields, 0),
            push_snapshot(&mut s2c, &buffed_fields, 400_000),
        ];
        let (base, sets) = extract_full(&s2c, &packets);
        assert_eq!(base.expect("база").hp, 50000);
        let sets = sets.expect("сеты");
        assert_eq!(sets.pa.pa, 500, "бафнутый ПА не должен попадать в сет");
        assert_eq!(sets.pz.pz, 400, "бафнутый ПЗ не должен попадать в сет");
    }
}
