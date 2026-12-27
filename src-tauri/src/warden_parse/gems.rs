//! Самоцветы грёз (проходки) и ники по расшифрованным потокам записи.
//! Учитывается только инвентарь (`cmd 43`, kind 0): оружие, реликвия, доспех.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::containers;
use super::frame::{self, PacketTimes};
use super::realm::RealmInfo;
use super::stats::{SelfStats, StatsSets};
use super::team::TeamSnapshot;

pub const GEM_WEAPON: u32 = 50410;
pub const GEM_RELIC: u32 = 54687;
pub const GEM_ARMOR: u32 = 70020;

#[derive(Clone, Debug, Serialize)]
pub struct GemSnapshot {
    pub character_id: u32,
    pub character: String,
    pub pid: Option<u32>,
    pub session: String,
    pub started: i64,
    pub has_inventory: bool,
    pub weapon: Option<u64>,
    pub relic: Option<u64>,
    pub armor: Option<u64>,
    pub gold: Option<u64>,
    pub silver: Option<u64>,
    pub team: Option<TeamSnapshot>,
    pub stats: Option<SelfStats>,
    pub stats_sets: Option<StatsSets>,
    pub realm: Option<RealmInfo>,
}

fn observer_id(data: &[u8], packets: &[frame::Pkt]) -> u32 {
    for p in packets {
        if p.opcode == 92 && p.depth == 0 && p.len >= 18 {
            let Some(body) = data.get(p.body..p.body + p.len) else {
                continue;
            };
            let id = u32::from_be_bytes([body[4], body[5], body[6], body[7]]);
            if id != 0 {
                return id;
            }
        }
    }
    0
}

fn stream_paths(dir: &Path) -> Vec<(usize, PathBuf)> {
    let base = dir.join("расшифровка");
    let Ok(rd) = std::fs::read_dir(&base) else {
        return Vec::new();
    };
    let mut out: Vec<(usize, PathBuf)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let (idx, path) = if name == "s2c.bin" || name == "s2c.bin.gz" {
            (1usize, entry.path())
        } else if let Some(rest) = name.strip_prefix("s2c_") {
            let Some(rest) = rest
                .strip_suffix(".bin.gz")
                .or_else(|| rest.strip_suffix(".bin"))
            else {
                continue;
            };
            let Ok(idx) = rest.parse::<usize>() else {
                continue;
            };
            (idx, entry.path())
        } else {
            continue;
        };
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if size > 0 {
            out.push((idx, path));
        }
    }
    out.sort_by_key(|(idx, _)| *idx);
    out
}

fn stream_pids(dir: &Path) -> BTreeMap<usize, u32> {
    let text = std::fs::read_to_string(dir.join("расшифровка").join("stream_pids.txt"))
        .unwrap_or_default();
    let mut out = BTreeMap::new();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let (Some(idx), Some(pid)) = (parts.next(), parts.next()) else {
            continue;
        };
        if let (Ok(idx), Ok(pid)) = (idx.parse::<usize>(), pid.parse::<u32>()) {
            if pid != 0 {
                out.insert(idx, pid);
            }
        }
    }
    out
}

fn gem_counts(entries: &[containers::Entry]) -> (bool, [Option<u64>; 3]) {
    let has_inventory = entries.iter().any(|e| e.kind == 0);
    let mut w = 0u64;
    let mut r = 0u64;
    let mut a = 0u64;
    for e in entries {
        if e.kind != 0 {
            continue;
        }
        match e.item_id {
            GEM_WEAPON => w += e.count as u64,
            GEM_RELIC => r += e.count as u64,
            GEM_ARMOR => a += e.count as u64,
            _ => {}
        }
    }
    if has_inventory {
        (true, [Some(w), Some(r), Some(a)])
    } else {
        (false, [None, None, None])
    }
}

fn nick_from_tables(data: &[u8], packets: &[frame::Pkt], observer: u32) -> Option<String> {
    let tables = super::tables::extract(packets, data);
    let wanted = observer.to_string();
    for table in tables {
        let Some(id_col) = table
            .header
            .iter()
            .position(|h| h.eq_ignore_ascii_case("id"))
        else {
            continue;
        };
        let Some(nick_col) = table
            .header
            .iter()
            .position(|h| *h == "Никнейм" || *h == "Ник")
        else {
            continue;
        };
        for row in &table.rows {
            if row.cells.get(id_col).map(|c| c.text.as_str()) != Some(wanted.as_str()) {
                continue;
            }
            let name = row.cells.get(nick_col).map(|c| c.text.trim()).unwrap_or("");
            if !name.is_empty() {
                return Some(name.to_string());
            }
        }
    }
    None
}

fn started_secs(dir: &Path, name: &str) -> i64 {
    if let Ok(text) = std::fs::read_to_string(dir.join("session_start.txt")) {
        if let Ok(ts) = text.trim().parse::<i64>() {
            if ts > 0 {
                return ts;
            }
        }
    }
    let _ = name;
    std::fs::metadata(dir)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Снимки самоцветов по всем серверным потокам записи.
pub fn scan_dir(dir: &Path) -> Vec<GemSnapshot> {
    let name = dir
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let started = started_secs(dir, &name);
    let session = name;
    let streams = stream_paths(dir);
    let stream_count = streams.len();
    let pids = stream_pids(dir);
    let mut per_char: BTreeMap<u32, GemSnapshot> = BTreeMap::new();
    for (idx, path) in streams {
        let Ok(data) = super::read_stream(&path) else {
            continue;
        };
        if data.is_empty() {
            continue;
        }
        let times = PacketTimes::default();
        let (_scan, packets) = frame::expand(&data, &mut times.cursor("s2c"));
        let observer = observer_id(&data, &packets);
        if observer == 0 {
            continue;
        }
        let character = nick_from_tables(&data, &packets, observer)
            .or_else(|| super::tables::self_nickname(&data, &packets, observer))
            .unwrap_or_else(|| format!("#{observer}"));
        let label = if stream_count > 1 {
            format!("{session} · поток {idx}")
        } else {
            session.clone()
        };
        let entries = containers::extract(&data, &packets);
        let (has_inventory, counts) = gem_counts(&entries);
        let money = containers::money(&data, &packets);
        let team = super::team::extract(&data, &packets);
        let (stats, stats_sets) = super::stats::extract_full(&data, &packets);
        let realm = super::realm::extract(&data, &packets, observer);
        let snap = GemSnapshot {
            character_id: observer,
            character,
            pid: pids.get(&idx).copied(),
            session: label,
            started,
            has_inventory,
            weapon: counts[0],
            relic: counts[1],
            armor: counts[2],
            gold: money.map(|(gold, _)| gold),
            silver: money.map(|(_, silver)| silver),
            team,
            stats,
            stats_sets,
            realm,
        };
        match per_char.get_mut(&observer) {
            Some(old) => {
                let old_has_inventory = old.has_inventory;
                if old_has_inventory && !snap.has_inventory {
                    if snap.stats.is_some() {
                        old.stats = snap.stats;
                    }
                    if snap.stats_sets.is_some() {
                        old.stats_sets = snap.stats_sets;
                    }
                    if snap.realm.is_some() {
                        old.realm = snap.realm;
                    }
                    if old.gold.is_none() && snap.gold.is_some() {
                        old.gold = snap.gold;
                        old.silver = snap.silver;
                    }
                    if old.team.is_none() && snap.team.is_some() {
                        old.team = snap.team;
                    }
                    continue;
                }
                let mut next = snap;
                if next.stats.is_none() {
                    next.stats = old.stats.take();
                }
                if next.stats_sets.is_none() {
                    next.stats_sets = old.stats_sets.take();
                }
                if next.realm.is_none() {
                    next.realm = old.realm.take();
                }
                if next.gold.is_none() {
                    next.gold = old.gold.take();
                    next.silver = old.silver.take();
                }
                if next.team.is_none() {
                    next.team = old.team.take();
                }
                *old = next;
            }
            None => {
                per_char.insert(observer, snap);
            }
        }
    }
    per_char.into_values().collect()
}
