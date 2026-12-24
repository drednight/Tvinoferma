//! Бои «Арены Авроры» из расшифрованных потоков записи:
//! команды 442 (состав), 446 (итог), 92 (ники `Ник[сторона]`),
//! 4815 и команда 4 (гильдии). Урон/лечение/эффекты не разбираются.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::frame::{self, PacketTimes, Pkt};

const CLASSES: [&str; 17] = [
    "Воин",
    "Маг",
    "Шаман",
    "Друид",
    "Оборотень",
    "Убийца",
    "Лучник",
    "Жрец",
    "Страж",
    "Мистик",
    "Призрак",
    "Жнец",
    "Стрелок",
    "Паладин",
    "Странник",
    "Бард",
    "Дух Крови",
];

const APPEARANCE_GUILD_OFFSETS: &[usize] = &[34, 39, 42, 47, 78, 83, 86, 91];

#[derive(Clone, Debug, Serialize)]
pub struct ArenaReport {
    pub matches: Vec<ArenaMatch>,
    pub sessions: usize,
    pub note: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct ArenaMatch {
    pub session: String,
    pub session_path: String,
    pub stream: u32,
    pub status: String,
    pub teams: Vec<String>,
    pub winner: u8,
    pub local_team: u8,
    pub score: Vec<u32>,
    pub deaths: Vec<u32>,
    pub team_rating: Vec<i64>,
    pub team_rating_delta: Vec<i32>,
    pub team_games: Vec<u32>,
    pub team_damage: Vec<u64>,
    pub participants: Vec<ArenaPlayer>,
    pub started_at: Option<f64>,
    pub duration: f64,
    pub note: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct ArenaPlayer {
    pub side: u8,
    pub name: String,
    pub class: String,
    pub clan: String,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub rating: u32,
    pub wins: u32,
    pub games: u32,
    pub local: bool,
}

#[derive(Clone, Debug, Default)]
struct RawResult {
    hdr: [u32; 13],
    teams: [String; 2],
    records: Vec<RawRecord>,
}

#[derive(Clone, Debug, Default)]
struct RawRecord {
    side: u8,
    class_id: u32,
    rating: u32,
    wins: u32,
    games: u32,
    kills: u32,
    deaths: u32,
    name: String,
}

fn be32(b: &[u8], p: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *b.get(p)?,
        *b.get(p + 1)?,
        *b.get(p + 2)?,
        *b.get(p + 3)?,
    ]))
}

fn le32(b: &[u8], p: usize) -> Option<u32> {
    Some(u32::from_le_bytes([
        *b.get(p)?,
        *b.get(p + 1)?,
        *b.get(p + 2)?,
        *b.get(p + 3)?,
    ]))
}

fn f32_at(b: &[u8], p: usize) -> Option<f32> {
    Some(f32::from_le_bytes([
        *b.get(p)?,
        *b.get(p + 1)?,
        *b.get(p + 2)?,
        *b.get(p + 3)?,
    ]))
}

fn decode_utf16(raw: &[u8]) -> String {
    let mut units = Vec::with_capacity(raw.len() / 2);
    for c in raw.chunks_exact(2) {
        units.push(u16::from_le_bytes([c[0], c[1]]));
    }
    String::from_utf16_lossy(&units)
        .trim_matches('\0')
        .trim()
        .to_string()
}

fn decode_utf16_fixed(raw: &[u8]) -> String {
    let end = raw.len() - raw.len() % 2;
    decode_utf16(&raw[..end])
}

fn strip_arena_suffix(name: &str) -> Option<String> {
    let s = name.trim_end_matches('\0').trim();
    let open = s.rfind('[')?;
    let close = s.rfind(']')?;
    if close + 1 != s.len() || close <= open + 1 {
        return None;
    }
    let inside = &s[open + 1..close];
    if !inside.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let base = s[..open].trim();
    (!base.is_empty()).then(|| base.to_string())
}

fn cmd34_payload<'a>(buf: &'a [u8], p: &Pkt) -> Option<(u16, &'a [u8])> {
    if p.opcode != 34 || p.len < 3 {
        return None;
    }
    let body = buf.get(p.body..p.body + p.len)?;
    let (plen, pos) = pwcap::protocol::read_cuint(body, 0)?;
    let plen = plen as usize;
    if plen < 2 || pos.checked_add(plen)? > body.len() {
        return None;
    }
    let payload = &body[pos..pos + plen];
    Some((u16::from_le_bytes([payload[0], payload[1]]), payload))
}

fn parse_442(data: &[u8]) -> Option<(String, String)> {
    if data.len() < 92 {
        return None;
    }
    Some((
        decode_utf16_fixed(&data[20..56]),
        decode_utf16_fixed(&data[56..92]),
    ))
}

fn parse_446(data: &[u8]) -> Option<RawResult> {
    if data.len() < 0x7c {
        return None;
    }
    let mut hdr = [0u32; 13];
    for (i, v) in hdr.iter_mut().enumerate() {
        *v = le32(data, i * 4)?;
    }
    let teams = [
        decode_utf16_fixed(&data[0x34..0x58]),
        decode_utf16_fixed(&data[0x58..0x7c]),
    ];
    let rest = &data[0x7c..];
    let total = rest.len() / 68;
    if hdr[11] as usize + hdr[12] as usize > total {
        return None;
    }
    let mut records = Vec::with_capacity(total);
    for idx in 0..total {
        let rec = &rest[idx * 68..(idx + 1) * 68];
        let class_id = le32(rec, 0)?;
        let rating = le32(rec, 4)?;
        let wins = le32(rec, 8)?;
        let games = le32(rec, 12)?;
        let kills = le32(rec, 16)?;
        let deaths = le32(rec, 20)?;
        let name = decode_utf16_fixed(&rec[28..68]);
        if name.is_empty() {
            continue;
        }
        let side = if idx < hdr[11] as usize { 1 } else { 2 };
        records.push(RawRecord {
            side,
            class_id,
            rating,
            wins,
            games,
            kills,
            deaths,
            name,
        });
    }
    Some(RawResult {
        hdr,
        teams,
        records,
    })
}

fn parse_guild_4815(body: &[u8]) -> Option<(u32, String)> {
    if body.len() < 17 {
        return None;
    }
    let gid = be32(body, 12)?;
    let nlen = body[16] as usize;
    if gid == 0 || nlen == 0 || nlen % 2 != 0 || 17 + nlen > body.len() {
        return None;
    }
    let name = decode_utf16(&body[17..17 + nlen]);
    (!name.is_empty()).then_some((gid, name))
}

fn sane_xyz(x: f32, y: f32, z: f32) -> bool {
    [x, y, z]
        .iter()
        .all(|v| v.is_finite() && v.abs() > 0.01 && v.abs() < 10_000.0)
}

fn parse_cmd4_guilds(
    payload: &[u8],
    runtime_ids: &HashSet<u32>,
    guilds: &HashMap<u32, String>,
    out: &mut HashMap<u32, String>,
) {
    if payload.len() < 4 {
        return;
    }
    let count = u16::from_le_bytes([payload[2], payload[3]]) as usize;
    if count == 0 || count > 64 {
        return;
    }
    let mut starts: Vec<(usize, u32)> = Vec::new();
    for &eid in runtime_ids {
        let nb = eid.to_le_bytes();
        let mut pos = 4usize;
        while pos + 16 <= payload.len() {
            if payload[pos..pos + 4] == nb {
                if let (Some(x), Some(y), Some(z)) = (
                    f32_at(payload, pos + 4),
                    f32_at(payload, pos + 8),
                    f32_at(payload, pos + 12),
                ) {
                    if sane_xyz(x, y, z) {
                        starts.push((pos, eid));
                        break;
                    }
                }
            }
            pos += 1;
        }
    }
    starts.sort_by_key(|x| x.0);
    starts.dedup_by_key(|x| x.0);
    if starts.len() != count {
        return;
    }
    for k in 0..starts.len() {
        let (st, eid) = starts[k];
        let en = starts.get(k + 1).map(|x| x.0).unwrap_or(payload.len());
        for &o in APPEARANCE_GUILD_OFFSETS {
            if st + o + 5 > en {
                continue;
            }
            let Some(gid) = le32(payload, st + o) else {
                continue;
            };
            let post = payload[st + o + 4];
            if (2..=6).contains(&post) {
                if let Some(name) = guilds.get(&gid) {
                    out.insert(eid, name.clone());
                    break;
                }
            }
        }
    }
}

fn class_name(id: u32) -> String {
    CLASSES.get(id as usize).copied().unwrap_or("").to_string()
}

fn analyze_stream(
    path: &Path,
    session: &str,
    session_path: &str,
    stream: u32,
    my_nick: &str,
) -> Option<ArenaMatch> {
    let buf = super::read_stream(path).ok()?;
    if buf.is_empty() {
        return None;
    }
    let times = PacketTimes::default();
    let (_scan, packets) = frame::expand(&buf, &mut times.cursor("s2c"));
    if packets.is_empty() {
        return None;
    }
    let mut op92: HashMap<u32, String> = HashMap::new();
    let mut local_id: Option<u32> = None;
    let mut guilds: HashMap<u32, String> = HashMap::new();
    let mut start_teams: Option<(String, String)> = None;
    let mut result: Option<RawResult> = None;
    for p in &packets {
        if p.opcode == 92 && p.depth == 0 && p.len >= 18 {
            let bb = &buf[p.body..p.body + p.len];
            let Some(eid) = be32(bb, 13) else { continue };
            let nlen = bb[17] as usize;
            if nlen == 0 || nlen % 2 != 0 || 18 + nlen > bb.len() {
                continue;
            }
            let full = decode_utf16(&bb[18..18 + nlen]);
            if let Some(base) = strip_arena_suffix(&full) {
                local_id = Some(be32(bb, 4).unwrap_or(0));
                op92.insert(eid, base);
            }
        } else if p.opcode == 4815 && p.depth == 0 {
            if let Some((gid, name)) = parse_guild_4815(&buf[p.body..p.body + p.len]) {
                guilds.insert(gid, name);
            }
        } else if p.opcode == 34 {
            let Some((cmd, payload)) = cmd34_payload(&buf, p) else {
                continue;
            };
            let data = &payload[2..];
            match cmd {
                442 => {
                    if let Some(pair) = parse_442(data) {
                        start_teams = Some(pair);
                    }
                }
                446 => {
                    if let Some(r) = parse_446(data) {
                        result = Some(r);
                    }
                }
                _ => {}
            }
        }
    }
    if result.is_none() && start_teams.is_none() {
        return None;
    }
    let mut runtime_ids: HashSet<u32> = op92.keys().copied().collect();
    if let Some(id) = local_id {
        runtime_ids.insert(id);
    }
    let mut guild_by_id: HashMap<u32, String> = HashMap::new();
    if !guilds.is_empty() {
        for p in &packets {
            if p.opcode != 34 {
                continue;
            }
            let Some((4, payload)) = cmd34_payload(&buf, p) else {
                continue;
            };
            parse_cmd4_guilds(payload, &runtime_ids, &guilds, &mut guild_by_id);
        }
    }
    let Some(res) = result else {
        let teams = start_teams
            .map(|(a, b)| vec![a, b])
            .unwrap_or_else(|| vec![String::new(), String::new()]);
        let mut participants: Vec<String> = op92.values().cloned().collect();
        participants.sort();
        return Some(ArenaMatch {
            session: session.to_string(),
            session_path: session_path.to_string(),
            stream,
            status: "unfinished".into(),
            teams,
            winner: 0,
            local_team: 0,
            score: vec![0, 0],
            deaths: vec![0, 0],
            team_rating: vec![0, 0],
            team_rating_delta: vec![0, 0],
            team_games: vec![0, 0],
            team_damage: vec![0, 0],
            participants: Vec::new(),
            started_at: None,
            duration: 0.0,
            note: format!(
                "Бой начат, но пакета итогов 446 нет. В стартовом списке: {}.",
                participants.join(", ")
            ),
        });
    };
    let hdr = res.hdr;
    let team1 = res.teams[0].clone();
    let team2 = res.teams[1].clone();
    let winner = if (1..=2).contains(&hdr[0]) {
        hdr[0] as u8
    } else {
        0
    };
    let team_damage = [hdr[3] as u64, hdr[1] as u64];
    let team_rating = [hdr[5] as i64, hdr[6] as i64];
    let team_rating_delta = [hdr[7] as i32, hdr[8] as i32];
    let team_games = [hdr[9], hdr[10]];
    let mut by_name: HashMap<String, Vec<u32>> = HashMap::new();
    for (eid, base) in &op92 {
        by_name.entry(base.clone()).or_default().push(*eid);
    }
    let mut used: HashSet<u32> = HashSet::new();
    let mut eid_of: Vec<Option<u32>> = vec![None; res.records.len()];
    for (i, rec) in res.records.iter().enumerate() {
        let mut found = None;
        if let Some(list) = by_name.get(&rec.name) {
            if let Some(&eid) = list.iter().find(|e| !used.contains(e)) {
                found = Some(eid);
            }
        }
        if found.is_none() {
            for (base, list) in &by_name {
                if base.starts_with(&rec.name) || rec.name.starts_with(base) {
                    if let Some(&eid) = list.iter().find(|e| !used.contains(e)) {
                        found = Some(eid);
                        break;
                    }
                }
            }
        }
        if let Some(eid) = found {
            used.insert(eid);
            eid_of[i] = Some(eid);
        }
    }
    let mut local_idx: Option<usize> = None;
    let unmatched: Vec<usize> = (0..res.records.len())
        .filter(|&i| eid_of[i].is_none())
        .collect();
    if unmatched.len() == 1 {
        local_idx = Some(unmatched[0]);
    } else if !my_nick.trim().is_empty() {
        let need = my_nick.trim().trim_start_matches('#');
        let hits: Vec<usize> = unmatched
            .iter()
            .copied()
            .filter(|&i| res.records[i].name.trim_start_matches('#') == need)
            .collect();
        if hits.len() == 1 {
            local_idx = Some(hits[0]);
        }
    }
    if let (Some(li), Some(lid)) = (local_idx, local_id) {
        if eid_of[li].is_none() {
            eid_of[li] = Some(lid);
        }
    }
    let local_team = local_idx.map(|i| res.records[i].side).unwrap_or(0);
    let mut score = [0u32; 2];
    let mut deaths = [0u32; 2];
    let mut participants = Vec::with_capacity(res.records.len());
    for (i, rec) in res.records.iter().enumerate() {
        let s = (rec.side.saturating_sub(1)) as usize;
        if s < 2 {
            score[s] = score[s].saturating_add(rec.kills);
            deaths[s] = deaths[s].saturating_add(rec.deaths);
        }
        let clan = eid_of[i]
            .and_then(|eid| guild_by_id.get(&eid).cloned())
            .unwrap_or_default();
        participants.push(ArenaPlayer {
            side: rec.side,
            name: rec.name.clone(),
            class: class_name(rec.class_id),
            clan,
            kills: rec.kills,
            deaths: rec.deaths,
            assists: 0,
            rating: rec.rating,
            wins: rec.wins,
            games: rec.games,
            local: local_idx == Some(i),
        });
    }
    Some(ArenaMatch {
        session: session.to_string(),
        session_path: session_path.to_string(),
        stream,
        status: "finished".into(),
        teams: vec![team1, team2],
        winner,
        local_team,
        score: score.to_vec(),
        deaths: deaths.to_vec(),
        team_rating: team_rating.to_vec(),
        team_rating_delta: team_rating_delta.to_vec(),
        team_games: team_games.to_vec(),
        team_damage: team_damage.to_vec(),
        participants,
        started_at: None,
        duration: 0.0,
        note: String::new(),
    })
}

/// Бои Арены в одной записи (по всем потокам `расшифровка/s2c*.bin`).
pub fn scan_dir(dir: &Path, my_nick: &str) -> Vec<ArenaMatch> {
    let streams_dir = dir.join("расшифровка");
    let Ok(rd) = std::fs::read_dir(&streams_dir) else {
        return Vec::new();
    };
    let mut streams: Vec<(u32, std::path::PathBuf)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let (idx, path) = if name == "s2c.bin" || name == "s2c.bin.gz" {
            (1u32, e.path())
        } else if let Some(rest) = name.strip_prefix("s2c_") {
            let Some(rest) = rest
                .strip_suffix(".bin.gz")
                .or_else(|| rest.strip_suffix(".bin"))
            else {
                continue;
            };
            if rest.chars().all(|c| c.is_ascii_digit()) {
                match rest.parse::<u32>() {
                    Ok(n) => (n, e.path()),
                    Err(_) => continue,
                }
            } else {
                continue;
            }
        } else {
            continue;
        };
        streams.push((idx, path));
    }
    streams.sort_by_key(|(n, _)| *n);
    let session = dir
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let session_path = dir.display().to_string();
    let mut matches: Vec<ArenaMatch> = Vec::new();
    for (stream, path) in streams {
        if let Some(m) = analyze_stream(&path, &session, &session_path, stream, my_nick) {
            matches.push(m);
        }
    }
    // Копии одного боя из разных потоков/наблюдателей оставляем одной строкой.
    let mut seen = HashSet::new();
    matches.retain(|m| {
        let key = format!(
            "{}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{}",
            m.teams.join("\u{1f}"),
            m.winner,
            m.score,
            m.deaths,
            m.team_rating,
            m.team_rating_delta,
            m.team_games,
            m.participants
                .iter()
                .map(|p| format!(
                    "{}:{}:{}:{}:{}",
                    p.side, p.name, p.kills, p.deaths, p.rating
                ))
                .collect::<Vec<_>>()
                .join(",")
        );
        seen.insert(key)
    });
    matches.sort_by(|a, b| {
        a.status
            .cmp(&b.status)
            .then_with(|| b.stream.cmp(&a.stream))
    });
    matches
}

pub fn scan_dirs(dirs: &[PathBuf], my_nick: &str) -> ArenaReport {
    let mut matches = Vec::new();
    let mut sessions = 0usize;
    for dir in dirs {
        let found = scan_dir(dir, my_nick);
        if !found.is_empty() {
            sessions += 1;
            matches.extend(found);
        }
    }
    ArenaReport {
        matches,
        sessions,
        note: "Бои Арены Авроры: итоги из 442/446, гильдии из появления игроков и команды 4."
            .into(),
    }
}
