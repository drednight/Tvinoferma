//! Самоцветы грёз (проходки) и ники по расшифрованным потокам записи.
//! Учитывается только инвентарь (`cmd 43`, kind 0): оружие, реликвия, доспех.

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

use super::containers;
use super::frame::{self, PacketTimes};
use super::mail::{self, MailState};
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
    pub mail: Option<MailState>,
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

fn stream_index(name: &str) -> Option<usize> {
    if name == "s2c.bin" || name == "s2c.bin.gz" {
        return Some(1);
    }
    let rest = name.strip_prefix("s2c_")?;
    let rest = rest
        .strip_suffix(".bin.gz")
        .or_else(|| rest.strip_suffix(".bin"))?;
    rest.parse::<usize>().ok()
}

fn stream_paths(dir: &Path) -> Vec<(usize, PathBuf)> {
    let base = dir.join("расшифровка");
    let Ok(rd) = std::fs::read_dir(&base) else {
        return Vec::new();
    };
    let mut out: Vec<(usize, PathBuf)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(idx) = stream_index(&name) else {
            continue;
        };
        let path = entry.path();
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if size > 0 {
            out.push((idx, path));
        }
    }
    out.sort_by_key(|(idx, _)| *idx);
    out
}

fn parse_pids(text: &str) -> BTreeMap<usize, u32> {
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

fn stream_pids(dir: &Path) -> BTreeMap<usize, u32> {
    let text = std::fs::read_to_string(dir.join("расшифровка").join("stream_pids.txt"))
        .unwrap_or_default();
    parse_pids(&text)
}

fn decode_stream_bytes(name: &str, bytes: &[u8]) -> Option<Vec<u8>> {
    if !name.ends_with(".gz") {
        return Some(bytes.to_vec());
    }
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(BufReader::new(bytes))
        .read_to_end(&mut out)
        .ok()?;
    Some(out)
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

fn scan_one_stream(
    started: i64,
    session: &str,
    stream_count: usize,
    pids: &BTreeMap<usize, u32>,
    idx: usize,
    data: &[u8],
) -> Option<GemSnapshot> {
    if data.is_empty() {
        return None;
    }
    let times = PacketTimes::default();
    let (_scan, packets) = frame::expand(data, &mut times.cursor("s2c"));
    let observer = observer_id(data, &packets);
    if observer == 0 {
        return None;
    }
    let character = nick_from_tables(data, &packets, observer)
        .or_else(|| super::tables::self_nickname(data, &packets, observer))
        .unwrap_or_else(|| format!("#{observer}"));
    let label = if stream_count > 1 {
        format!("{session} · поток {idx}")
    } else {
        session.to_string()
    };
    let entries = containers::extract(data, &packets);
    let (has_inventory, counts) = gem_counts(&entries);
    let money = containers::money(data, &packets);
    let team = super::team::extract(data, &packets);
    let mail = mail::extract(data, &packets);
    let (stats, stats_sets) = super::stats::extract_full(data, &packets);
    let realm = super::realm::extract(data, &packets, observer);
    Some(GemSnapshot {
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
        mail,
        stats,
        stats_sets,
        realm,
    })
}

fn merge_snapshot(per_char: &mut BTreeMap<u32, GemSnapshot>, snap: GemSnapshot) {
    let observer = snap.character_id;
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
                old.mail = merge_mail(old.mail.take(), snap.mail);
                return;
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
            next.mail = merge_mail(old.mail.take(), next.mail);
            *old = next;
        }
        None => {
            per_char.insert(observer, snap);
        }
    }
}

fn scan_streams<I>(
    started: i64,
    session: &str,
    stream_count: usize,
    pids: &BTreeMap<usize, u32>,
    streams: I,
) -> Vec<GemSnapshot>
where
    I: IntoIterator<Item = (usize, Vec<u8>)>,
{
    let mut per_char: BTreeMap<u32, GemSnapshot> = BTreeMap::new();
    for (idx, data) in streams {
        if let Some(snap) = scan_one_stream(started, session, stream_count, pids, idx, &data) {
            merge_snapshot(&mut per_char, snap);
        }
    }
    per_char.into_values().collect()
}

/// Дублирующиеся потоки одного соединения содержат одинаковую почту; если
/// поток-продолжение успел получить больше пакетов, берём более полное состояние.
fn merge_mail(old: Option<MailState>, next: Option<MailState>) -> Option<MailState> {
    match (old, next) {
        (None, next) => next,
        (old, None) => old,
        (Some(old), Some(next)) => {
            let score = |state: &MailState| {
                state.events.len() * 10
                    + state.mails.len() * 100
                    + usize::from(state.count.is_some()) * 10_000
            };
            if score(&next) > score(&old) {
                Some(next)
            } else {
                Some(old)
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileSig {
    len: u64,
    mtime: u128,
}

fn file_sig(path: &Path) -> Option<FileSig> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(FileSig {
        len: meta.len(),
        mtime,
    })
}

/// Кэш разобранных потоков: при каждом опросе дочитываются только новые байты
/// изменившихся файлов, а полный кадр собирается из остатка и новых данных.
struct StreamCacheEntry {
    file_len: u64,
    /// Байты неполного последнего пакета на границе чтения.
    pending: Vec<u8>,
    snapshot: Option<GemSnapshot>,
}

struct DirStreamCache {
    dir: PathBuf,
    stream_count: usize,
    pids: BTreeMap<usize, u32>,
    files: HashMap<PathBuf, StreamCacheEntry>,
}

static DIR_CACHE: OnceLock<Mutex<Option<DirStreamCache>>> = OnceLock::new();
static ARCHIVE_CACHE: OnceLock<Mutex<Option<(PathBuf, FileSig, Option<Vec<GemSnapshot>>)>>> =
    OnceLock::new();
static LIVE_TEAM_CACHE: OnceLock<Mutex<Option<(PathBuf, FileSig, Option<TeamSnapshot>)>>> =
    OnceLock::new();

/// Отделить из буфера целые верхнеуровневые пакеты GNET, оставив неполный хвост.
fn take_complete_frames(pending: &mut Vec<u8>) -> Result<Vec<u8>, ()> {
    let mut pos = 0usize;
    while pos < pending.len() {
        let Some((opcode, q)) = pwcap::protocol::read_cuint(pending, pos) else {
            break;
        };
        if opcode > 0x000F_FFFF {
            return Err(());
        }
        let Some((len, body)) = pwcap::protocol::read_cuint(pending, q) else {
            break;
        };
        if len > pwcap::protocol::MAX_PACKET {
            return Err(());
        }
        let Some(end) = body.checked_add(len as usize) else {
            return Err(());
        };
        if end > pending.len() {
            break;
        }
        pos = end;
    }
    if pos == 0 {
        return Ok(Vec::new());
    }
    let rest = pending.split_off(pos);
    Ok(std::mem::replace(pending, rest))
}

/// Применить к сохранённому снимку потока только что дочитанный фрагмент.
/// Поля, которых во фрагменте нет, остаются из прошлого снимка.
fn apply_stream_chunk(
    prev: Option<GemSnapshot>,
    started: i64,
    session: &str,
    stream_count: usize,
    pids: &BTreeMap<usize, u32>,
    idx: usize,
    chunk: &[u8],
) -> Option<GemSnapshot> {
    if chunk.is_empty() {
        return prev;
    }
    let times = PacketTimes::default();
    let (_scan, packets) = frame::expand(chunk, &mut times.cursor("s2c"));
    let mut observer = observer_id(chunk, &packets);
    if observer == 0 {
        observer = prev.as_ref().map(|s| s.character_id).unwrap_or(0);
    }
    if observer == 0 {
        return prev;
    }
    let parsed_nick = nick_from_tables(chunk, &packets, observer)
        .or_else(|| super::tables::self_nickname(chunk, &packets, observer));
    let character = parsed_nick
        .or_else(|| prev.as_ref().map(|s| s.character.clone()))
        .unwrap_or_else(|| format!("#{observer}"));
    let entries = containers::extract(chunk, &packets);
    let (has_inv, counts) = gem_counts(&entries);
    let money = containers::money(chunk, &packets);
    let team = super::team::extract(chunk, &packets);
    let mail =
        mail::extract_incremental(prev.as_ref().and_then(|s| s.mail.clone()), chunk, &packets);
    let (chunk_stats, chunk_sets) = super::stats::extract_full(chunk, &packets);
    // Стартовые характеристики уже найдены в начале потока — не перезаписываем
    // их более поздним снимком; лишь дополняем сеты ПА/ПЗ.
    let (stats, stats_sets) = match prev.as_ref().and_then(|s| s.stats.as_ref()) {
        Some(base) => {
            let sets = super::stats::extend_sets(
                chunk,
                &packets,
                base,
                prev.as_ref().and_then(|s| s.stats_sets.as_ref()),
            )
            .or_else(|| prev.as_ref().and_then(|s| s.stats_sets.clone()));
            (Some(base.clone()), sets)
        }
        None => (chunk_stats, chunk_sets),
    };
    let realm = super::realm::extract(chunk, &packets, observer);
    let label = if stream_count > 1 {
        format!("{session} · поток {idx}")
    } else {
        session.to_string()
    };
    let pid = pids
        .get(&idx)
        .copied()
        .or_else(|| prev.as_ref().and_then(|s| s.pid));
    let Some(prev) = prev else {
        return Some(GemSnapshot {
            character_id: observer,
            character,
            pid,
            session: label,
            started,
            has_inventory: has_inv,
            weapon: counts[0],
            relic: counts[1],
            armor: counts[2],
            gold: money.map(|(gold, _)| gold),
            silver: money.map(|(_, silver)| silver),
            team,
            mail,
            stats,
            stats_sets,
            realm,
        });
    };
    Some(GemSnapshot {
        character_id: observer,
        character,
        pid,
        session: label,
        started,
        has_inventory: if has_inv { true } else { prev.has_inventory },
        weapon: if has_inv { counts[0] } else { prev.weapon },
        relic: if has_inv { counts[1] } else { prev.relic },
        armor: if has_inv { counts[2] } else { prev.armor },
        gold: money.map(|(gold, _)| gold).or(prev.gold),
        silver: money.map(|(_, silver)| silver).or(prev.silver),
        team: team.or(prev.team),
        mail: mail.or(prev.mail),
        stats: stats.or(prev.stats),
        stats_sets: stats_sets.or(prev.stats_sets),
        realm: realm.or(prev.realm),
    })
}

/// Снимки самоцветов по всем серверным потокам записи.
pub fn scan_dir(dir: &Path) -> Vec<GemSnapshot> {
    let name = dir
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let started = started_secs(dir, &name);
    let streams = stream_paths(dir);
    let stream_count = streams.len();
    let pids = stream_pids(dir);
    let mut per_char: BTreeMap<u32, GemSnapshot> = BTreeMap::new();
    for (idx, path) in streams {
        let Some(sig) = file_sig(&path) else {
            continue;
        };
        let snap = {
            let mut guard = DIR_CACHE
                .get_or_init(|| Mutex::new(None))
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let reset = match guard.as_ref() {
                Some(cache) => {
                    cache.dir != dir || cache.stream_count != stream_count || cache.pids != pids
                }
                None => true,
            };
            if reset {
                *guard = Some(DirStreamCache {
                    dir: dir.to_path_buf(),
                    stream_count,
                    pids: pids.clone(),
                    files: HashMap::new(),
                });
            }
            let cache = guard.as_mut().expect("кэш только что создан");
            let entry = cache
                .files
                .entry(path.clone())
                .or_insert_with(|| StreamCacheEntry {
                    file_len: 0,
                    pending: Vec::new(),
                    snapshot: None,
                });
            if sig.len < entry.file_len {
                // Файл укорочен/перезаписан: начинаем разбор заново.
                entry.file_len = 0;
                entry.pending.clear();
                entry.snapshot = None;
            }
            if sig.len > entry.file_len {
                let mut appended = Vec::new();
                let mut read_ok = false;
                if let Ok(mut file) = File::open(&path) {
                    if file.seek(SeekFrom::Start(entry.file_len)).is_ok() {
                        read_ok = file.read_to_end(&mut appended).is_ok();
                    }
                }
                if read_ok {
                    entry.file_len += appended.len() as u64;
                    entry.pending.extend_from_slice(&appended);
                    match take_complete_frames(&mut entry.pending) {
                        Ok(complete) => {
                            if !complete.is_empty() {
                                entry.snapshot = apply_stream_chunk(
                                    entry.snapshot.take(),
                                    started,
                                    &name,
                                    stream_count,
                                    &pids,
                                    idx,
                                    &complete,
                                );
                            }
                        }
                        Err(()) => {
                            // Повреждённая разметка: один раз перечитываем поток целиком
                            // с восстановлением синхронизации, затем продолжаем инкрементально.
                            let full = super::read_stream(&path).unwrap_or_default();
                            entry.snapshot =
                                scan_one_stream(started, &name, stream_count, &pids, idx, &full);
                            entry.file_len = full.len() as u64;
                            entry.pending.clear();
                        }
                    }
                }
            }
            entry.snapshot.clone()
        };
        if let Some(snap) = snap {
            merge_snapshot(&mut per_char, snap);
        }
    }
    per_char.into_values().collect()
}

/// Пересобрать сводку по расшифрованным потокам внутри ZIP-архива
/// (продолженные записи хранят потоки рядом с pcap). `None` — потоков в архиве нет.
pub fn scan_archive(path: &Path) -> Option<Vec<GemSnapshot>> {
    let sig = file_sig(path)?;
    {
        let guard = ARCHIVE_CACHE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((cached_path, cached_sig, rows)) = guard.as_ref() {
            if cached_path == path && *cached_sig == sig {
                return rows.clone();
            }
        }
    }
    let rows = scan_archive_uncached(path);
    let mut guard = ARCHIVE_CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = Some((path.to_path_buf(), sig, rows.clone()));
    rows
}

/// Лёгкий состав группы для PID: читается только последний фрагмент его
/// потока, без разбора инвентаря, таблиц, характеристик и почты.
/// Возвращает `(известен ли поток, последний состав)`.
pub fn scan_live_team(dir: &Path, pid: u32) -> (bool, Option<TeamSnapshot>) {
    const TAIL_BYTES: u64 = 256 * 1024;
    let pids = stream_pids(dir);
    let Some((_, path)) = stream_paths(dir)
        .into_iter()
        .filter(|(idx, _)| pids.get(idx) == Some(&pid))
        .max_by_key(|(idx, _)| *idx)
    else {
        return (false, None);
    };
    let Some(sig) = file_sig(&path) else {
        return (false, None);
    };
    {
        let guard = LIVE_TEAM_CACHE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((cached_path, cached_sig, team)) = guard.as_ref() {
            if cached_path == &path && *cached_sig == sig {
                return (true, team.clone());
            }
        }
    }
    let take = sig.len.min(TAIL_BYTES);
    let mut tail = Vec::with_capacity(take as usize);
    let parsed = (|| {
        let mut file = File::open(&path).ok()?;
        file.seek(SeekFrom::Start(sig.len - take)).ok()?;
        file.read_to_end(&mut tail).ok()?;
        let times = PacketTimes::default();
        let (_scan, packets) = frame::expand(&tail, &mut times.cursor("s2c"));
        super::team::extract(&tail, &packets)
    })();
    let mut guard = LIVE_TEAM_CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let previous = guard
        .as_ref()
        .filter(|(cached_path, _, _)| cached_path == &path)
        .and_then(|(_, _, team)| team.clone());
    let team = match parsed {
        Some(team) => Some(team),
        None => previous,
    };
    *guard = Some((path, sig, team.clone()));
    (true, team)
}

fn scan_archive_uncached(path: &Path) -> Option<Vec<GemSnapshot>> {
    let names = crate::warden_archive::entry_names(path).ok()?;
    let mut streams: Vec<(usize, String)> = Vec::new();
    for entry in names {
        let Some(file) = entry.strip_prefix("расшифровка/") else {
            continue;
        };
        if file.contains('/') || file.contains('\\') {
            continue;
        }
        let Some(idx) = stream_index(file) else {
            continue;
        };
        streams.push((idx, entry));
    }
    if streams.is_empty() {
        return None;
    }
    streams.sort_by_key(|(idx, _)| *idx);
    let stream_count = streams.len();
    let session = path.file_stem()?.to_string_lossy().into_owned();
    let started = crate::warden_archive::read_entry(path, "session_start.txt")
        .ok()
        .flatten()
        .and_then(|bytes| String::from_utf8_lossy(&bytes).trim().parse::<i64>().ok())
        .filter(|secs| *secs > 0)
        .unwrap_or(0);
    let pids = crate::warden_archive::read_entry(path, "расшифровка/stream_pids.txt")
        .ok()
        .flatten()
        .map(|bytes| parse_pids(&String::from_utf8_lossy(&bytes)))
        .unwrap_or_default();
    let decoded = streams.into_iter().filter_map(|(idx, entry)| {
        let raw = crate::warden_archive::read_entry(path, &entry)
            .ok()
            .flatten()?;
        if raw.is_empty() {
            return None;
        }
        let data = decode_stream_bytes(&entry, &raw)?;
        if data.is_empty() {
            None
        } else {
            Some((idx, data))
        }
    });
    Some(scan_streams(
        started,
        &session,
        stream_count,
        &pids,
        decoded,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_archive_reads_decoded_streams_from_continuation_zip() {
        let root = std::env::temp_dir().join(format!("tf-warden-scan-arch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let stream = root.join("s2c_1.bin");
        let mut buf = vec![92u8, 18u8];
        let mut body = [0u8; 18];
        body[4..8].copy_from_slice(&123_456u32.to_be_bytes());
        buf.extend_from_slice(&body);
        std::fs::write(&stream, &buf).unwrap();
        let pids = root.join("stream_pids.txt");
        std::fs::write(&pids, "1\t4242\n").unwrap();
        let archive = root.join("запись.zip");
        crate::warden_archive::write_zip(
            &archive,
            &[
                ("расшифровка/s2c_1.bin".to_string(), stream),
                ("расшифровка/stream_pids.txt".to_string(), pids),
                ("session_start.txt".to_string(), {
                    let p = root.join("session_start.txt");
                    std::fs::write(&p, "1700000000").unwrap();
                    p
                }),
            ],
        )
        .unwrap();
        let rows = scan_archive(&archive).expect("потоки в архиве должны разбираться");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].character_id, 123_456);
        assert_eq!(rows[0].pid, Some(4242));
        assert_eq!(rows[0].started, 1_700_000_000);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn live_team_reads_only_the_tail_of_the_leaders_stream() {
        let root = std::env::temp_dir().join(format!("tf-warden-live-team-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let streams = root.join("расшифровка");
        std::fs::create_dir_all(&streams).unwrap();
        std::fs::write(streams.join("stream_pids.txt"), "1\t4242\n").unwrap();
        let payload = [
            0x7f, 0x02, 2, 0, 0, 0, // cmd 639, 2 участника
            10, 0, 0, 0, 1, 0, 0, 0, // id 10, порядок 1
            20, 0, 0, 0, 0, 0, 0, 0, // id 20, порядок 0 (лидер)
        ];
        let mut body = Vec::new();
        pwcap::protocol::write_cuint(payload.len() as u32, &mut body);
        body.extend_from_slice(&payload);
        let mut frame = Vec::new();
        pwcap::protocol::write_cuint(34, &mut frame);
        pwcap::protocol::write_cuint(body.len() as u32, &mut frame);
        frame.extend_from_slice(&body);
        let mut stream = vec![0xFFu8; 300 * 1024];
        stream.extend_from_slice(&frame);
        std::fs::write(streams.join("s2c_1.bin"), &stream).unwrap();

        let (known, team) = scan_live_team(&root, 4242);
        assert!(known);
        let team = team.expect("состав группы должен найтись в хвосте потока");
        assert_eq!(team.leader_id, Some(20));
        assert_eq!(
            team.members.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![20, 10]
        );
        let (known_other, team_other) = scan_live_team(&root, 9999);
        assert!(!known_other);
        assert!(team_other.is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    fn framed(opcode: u32, body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        pwcap::protocol::write_cuint(opcode, &mut out);
        pwcap::protocol::write_cuint(body.len() as u32, &mut out);
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn scan_dir_reads_appended_frames_incrementally() {
        use std::io::Write;
        let root = std::env::temp_dir().join(format!("tf-warden-inc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let streams = root.join("расшифровка");
        std::fs::create_dir_all(&streams).unwrap();
        std::fs::write(streams.join("stream_pids.txt"), "1\t4242\n").unwrap();

        let mut observer_body = vec![0u8; 18];
        observer_body[4..8].copy_from_slice(&777_001u32.to_be_bytes());
        let path = streams.join("s2c_1.bin");
        std::fs::write(&path, framed(92, &observer_body)).unwrap();

        let first = scan_dir(&root);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].character_id, 777_001);
        assert_eq!(first[0].pid, Some(4242));
        assert!(first[0].team.is_none());

        let payload = [
            0x7f, 0x02, 2, 0, 0, 0, // cmd 639, 2 участника
            10, 0, 0, 0, 1, 0, 0, 0, // id 10, порядок 1
            20, 0, 0, 0, 0, 0, 0, 0, // id 20, порядок 0 (лидер)
        ];
        let mut body = Vec::new();
        pwcap::protocol::write_cuint(payload.len() as u32, &mut body);
        body.extend_from_slice(&payload);
        let team_frame = framed(34, &body);
        let split = team_frame.len() / 2;
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        file.write_all(&team_frame[..split]).unwrap();
        file.flush().unwrap();

        // Неполный кадр остаётся в ожидании; прошлые данные не теряются.
        let mid = scan_dir(&root);
        assert_eq!(mid.len(), 1);
        assert_eq!(mid[0].character_id, 777_001);
        assert!(mid[0].team.is_none());

        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        file.write_all(&team_frame[split..]).unwrap();
        file.flush().unwrap();

        let after = scan_dir(&root);
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].character_id, 777_001);
        assert_eq!(after[0].pid, Some(4242));
        let team = after[0].team.as_ref().expect("состав из нового кадра");
        assert_eq!(team.leader_id, Some(20));
        assert_eq!(team.members.len(), 2);
        let _ = std::fs::remove_dir_all(&root);
    }
}
