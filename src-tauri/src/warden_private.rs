//! Приватная реализация Warden: живой захват порта 29000, вывод ключей,
//! расшифровка записанного pcap. Включена в обычную сборку (feature `warden-private` по умолчанию).

use crate::warden::{
    WardenCaptureStatus, WardenDecodeResult, ARCHIVE_SUMMARY_FILE, DECODED_DIR, KEYS_FILE,
    PCAP_FILE,
};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SERVER_PORT: u16 = 29000;
const AUTO_CAPTURE_STOP_GRACE: Duration = Duration::from_secs(30);
const AUTO_CAPTURE_POLL: Duration = Duration::from_millis(1500);
const CONTINUATION_MARKER: &str = "продолжение.json";
/// Сколько пакетов копим в одной пачке перед отправкой декодеру.
const LIVE_BATCH_PACKETS: usize = 64;

type LivePcap = pwcap::pcapio::PcapWriter<BufWriter<File>>;

#[cfg(windows)]
mod tcp_owner {
    use super::SERVER_PORT;
    use std::os::raw::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MibTcpRowOwnerPid {
        state: u32,
        local_addr: u32,
        local_port: u32,
        remote_addr: u32,
        remote_port: u32,
        owning_pid: u32,
    }

    #[link(name = "iphlpapi")]
    unsafe extern "system" {
        fn GetExtendedTcpTable(
            table: *mut c_void,
            size: *mut u32,
            order: i32,
            af: u32,
            table_class: u32,
            reserved: u32,
        ) -> u32;
    }

    const AF_INET: u32 = 2;
    const TCP_TABLE_OWNER_PID_ALL: u32 = 5;
    const NO_ERROR: u32 = 0;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;

    /// PID процесса, которому принадлежит локальный TCP-порт (клиент игры).
    pub fn owner_pid(local_port: u16) -> Option<u32> {
        unsafe {
            let mut size = 0u32;
            let mut ret = GetExtendedTcpTable(
                std::ptr::null_mut(),
                &mut size,
                0,
                AF_INET,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            );
            if (ret != ERROR_INSUFFICIENT_BUFFER && ret != NO_ERROR) || size < 4 {
                return None;
            }
            let mut buf = vec![0u8; size as usize];
            ret = GetExtendedTcpTable(
                buf.as_mut_ptr() as *mut c_void,
                &mut size,
                0,
                AF_INET,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            );
            if ret != NO_ERROR {
                return None;
            }
            let count = u32::from_ne_bytes(buf.get(0..4)?.try_into().ok()?) as usize;
            let row_size = std::mem::size_of::<MibTcpRowOwnerPid>();
            let mut fallback = None;
            for i in 0..count {
                let off = 4 + i * row_size;
                if off + row_size > buf.len() {
                    break;
                }
                let row =
                    std::ptr::read_unaligned(buf.as_ptr().add(off) as *const MibTcpRowOwnerPid);
                let local = u16::from_be(row.local_port as u16);
                if local != local_port {
                    continue;
                }
                let remote = u16::from_be(row.remote_port as u16);
                if remote == SERVER_PORT {
                    return Some(row.owning_pid);
                }
                if fallback.is_none() && row.owning_pid != 0 {
                    fallback = Some(row.owning_pid);
                }
            }
            fallback
        }
    }
}

#[cfg(not(windows))]
mod tcp_owner {
    pub fn owner_pid(_local_port: u16) -> Option<u32> {
        None
    }
}

enum LiveControl {
    /// Установить новую цель записи и (при необходимости) новый pcap.
    Replace {
        generation: u64,
        pcap: LivePcap,
        target: LiveTarget,
    },
    /// Закрыть текущую запись и потоки, оставив движок тёплым.
    Stop,
}

enum LiveMsg {
    Packets {
        generation: u64,
        packets: Vec<(f64, Vec<u8>)>,
    },
    /// Барьер: дождаться обработки всех ранее отправленных пакетов.
    Flush(mpsc::Sender<()>),
    Control {
        command: LiveControl,
        ack: mpsc::Sender<()>,
    },
}

#[derive(Default)]
struct GateState {
    paused: bool,
    acks: usize,
    exited: usize,
}

/// Атомарная "пауза" потоков захвата на время переключения записи/сегмента:
/// перед паузой каждый поток отправляет накопленную пачку пакетов, после чего
/// ждёт продолжения. Пакеты в это время остаются в буфере raw-сокета.
struct CaptureGate {
    state: Mutex<GateState>,
    cv: Condvar,
    workers: usize,
}

impl CaptureGate {
    fn new(workers: usize) -> Self {
        Self {
            state: Mutex::new(GateState::default()),
            cv: Condvar::new(),
            workers,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, GateState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn pause(&self) {
        let mut state = self.lock();
        if state.paused {
            return;
        }
        state.paused = true;
        state.acks = 0;
        self.cv.notify_all();
        while state.paused && state.acks + state.exited < self.workers {
            state = self
                .cv
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    fn resume(&self) {
        let mut state = self.lock();
        state.paused = false;
        self.cv.notify_all();
    }

    fn abort(&self) {
        let mut state = self.lock();
        state.paused = false;
        self.cv.notify_all();
    }

    fn worker_exited(&self) {
        let mut state = self.lock();
        state.exited += 1;
        if state.paused {
            state.acks += 1;
        }
        self.cv.notify_all();
    }
}

struct CaptureCore {
    stop: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
    live_thread: JoinHandle<()>,
    live_tx: mpsc::Sender<LiveMsg>,
    gate: Arc<CaptureGate>,
    generation: Arc<AtomicU64>,
    packets: Arc<AtomicU64>,
    bytes: Arc<AtomicU64>,
    skipped: Arc<AtomicU64>,
    keys: Arc<Mutex<usize>>,
    decoded_packets: Arc<AtomicU64>,
    /// Известные ключи соединений, чтобы новая запись после паузы получила их в свой `ключи.txt`.
    known_keys: Arc<Mutex<Vec<String>>>,
    targets: Vec<[u8; 4]>,
}

impl CaptureCore {
    /// Выполнить управляющую команду декодеру между отправленными пачками:
    /// сначала дождаться паузы потоков захвата, затем барьер очереди и ответ декодера.
    fn run_control<F>(&self, new_generation: Option<u64>, build: F) -> Result<(), String>
    where
        F: FnOnce() -> LiveControl,
    {
        self.gate.pause();
        let result = (|| -> Result<(), String> {
            // Потоки захвата остановлены и все их пачки уже в очереди.
            let (flush_tx, flush_rx) = mpsc::channel();
            if self.live_tx.send(LiveMsg::Flush(flush_tx)).is_ok() {
                let _ = flush_rx.recv_timeout(Duration::from_secs(3));
            }
            let (ack_tx, ack_rx) = mpsc::channel();
            self.live_tx
                .send(LiveMsg::Control {
                    command: build(),
                    ack: ack_tx,
                })
                .map_err(|_| "warden_state_unavailable".to_string())?;
            ack_rx
                .recv_timeout(Duration::from_secs(3))
                .map_err(|_| "warden_state_unavailable".to_string())?;
            Ok(())
        })();
        if result.is_ok() {
            if let Some(generation) = new_generation {
                self.generation.store(generation, Ordering::SeqCst);
            }
        }
        self.gate.resume();
        result
    }
}

struct CaptureHandle {
    core: CaptureCore,
    recording_dir: PathBuf,
    recording_name: String,
    pcap: PathBuf,
    started: Instant,
}

struct CaptureInner {
    active: Option<CaptureHandle>,
    /// Тёплый захват после ручной остановки: пакеты продолжают проходить
    /// через движок в память, но не пишутся на диск.
    warm: Option<CaptureCore>,
}

static CAPTURE: Mutex<CaptureInner> = Mutex::new(CaptureInner {
    active: None,
    warm: None,
});

/// Состояние автоматической записи: принадлежит ли текущая запись Warden
/// (чтобы не останавливать ручную), идёт ли запуск персонажа/пати и с какого
/// момента клиентов игры нет.
#[derive(Default)]
struct AutoCaptureTracker {
    owned: bool,
    launch_active: usize,
    no_clients_since: Option<Instant>,
}

impl AutoCaptureTracker {
    fn launch_started(&mut self, owns_capture: bool) {
        if owns_capture {
            self.owned = true;
        }
        self.launch_active = self.launch_active.saturating_add(1);
        self.no_clients_since = None;
    }

    fn launch_finished(&mut self) {
        self.launch_active = self.launch_active.saturating_sub(1);
        self.no_clients_since = None;
    }

    fn stop_owned(&mut self) {
        self.owned = false;
        self.no_clients_since = None;
    }

    /// Один шаг наблюдения за клиентами игры.
    /// `has_clients`: `None` — проверить не удалось (не останавливаем запись).
    fn tick(&mut self, has_clients: Option<bool>, now: Instant, grace: Duration) -> bool {
        if !self.owned {
            self.no_clients_since = None;
            return false;
        }
        if self.launch_active > 0 {
            self.no_clients_since = None;
            return false;
        }
        match has_clients {
            Some(false) => {
                let since = *self.no_clients_since.get_or_insert(now);
                if now.saturating_duration_since(since) >= grace {
                    self.owned = false;
                    self.no_clients_since = None;
                    return true;
                }
                false
            }
            _ => {
                self.no_clients_since = None;
                false
            }
        }
    }
}

static AUTO_CAPTURE: Mutex<AutoCaptureTracker> = Mutex::new(AutoCaptureTracker {
    owned: false,
    launch_active: 0,
    no_clients_since: None,
});
static AUTO_WATCHER_STARTED: AtomicBool = AtomicBool::new(false);

/// Текущая запись: относительное имя и папка (для живой сводки).
pub fn active_recording() -> Option<(String, PathBuf)> {
    let guard = CAPTURE.lock().ok()?;
    let h = guard.active.as_ref()?;
    Some((h.recording_name.clone(), h.recording_dir.clone()))
}

fn now_ts() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn key_conn(line: &str) -> Option<&str> {
    line.strip_prefix("conn=")
        .and_then(|rest| rest.split('|').next())
}

fn merge_key_lines(dst: &Path, lines: impl IntoIterator<Item = String>) -> Result<usize, String> {
    let mut ordered: Vec<(String, String)> = Vec::new();
    let mut index: BTreeMap<String, usize> = BTreeMap::new();
    let existing = fs::read_to_string(dst).unwrap_or_default();
    for line in existing.lines().filter(|line| !line.trim().is_empty()) {
        if let Some(conn) = key_conn(line) {
            let conn = conn.to_string();
            if let Some(&i) = index.get(&conn) {
                ordered[i].1 = line.to_string();
            } else {
                index.insert(conn.clone(), ordered.len());
                ordered.push((conn, line.to_string()));
            }
        } else {
            ordered.push((String::new(), line.to_string()));
        }
    }
    let mut changed = 0usize;
    for line in lines {
        let Some(conn) = key_conn(&line).map(str::to_string) else {
            continue;
        };
        if let Some(&i) = index.get(&conn) {
            if ordered[i].1 != line {
                ordered[i].1 = line;
                changed += 1;
            }
        } else {
            index.insert(conn.clone(), ordered.len());
            ordered.push((conn, line));
            changed += 1;
        }
    }
    if changed > 0 {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|_| "warden_keys_write_failed".to_string())?;
        }
        let text: String = ordered
            .into_iter()
            .map(|(_, line)| format!("{line}\n"))
            .collect();
        fs::write(dst, text).map_err(|_| "warden_keys_write_failed".to_string())?;
    }
    Ok(changed)
}

fn key_line(key: &pwkeys::DerivedKey) -> String {
    format!(
        "conn={}|kc={}|ks={}",
        key.conn,
        pwkeys::hex(&key.kc),
        pwkeys::hex(&key.ks)
    )
}

struct WardenStreamSink {
    dir: PathBuf,
    dir_ready: bool,
    files: BTreeMap<String, BufWriter<File>>,
    conns: BTreeMap<String, usize>,
    pids: BTreeMap<usize, u32>,
    map_pids: bool,
    packets: Arc<AtomicU64>,
}

impl WardenStreamSink {
    fn index(&mut self, conn: &pwcap::ConnKey) -> usize {
        let key = pwcap::net::conn_str(conn);
        if let Some(i) = self.conns.get(&key) {
            return *i;
        }
        let i = self.conns.len() + 1;
        self.conns.insert(key, i);
        i
    }

    fn note_pid(&mut self, idx: usize, local_port: u16) {
        if !self.map_pids || self.pids.contains_key(&idx) {
            return;
        }
        let Some(pid) = tcp_owner::owner_pid(local_port) else {
            return;
        };
        if pid == 0 || pid == std::process::id() {
            return;
        }
        self.pids.insert(idx, pid);
        let text: String = self
            .pids
            .iter()
            .map(|(idx, pid)| format!("{idx}\t{pid}\n"))
            .collect();
        let _ = fs::write(self.dir.join("stream_pids.txt"), text);
    }

    fn flush_streams(&mut self) {
        for file in self.files.values_mut() {
            let _ = file.flush();
        }
    }
}

impl pwcap::Sink for WardenStreamSink {
    fn on_stream(&mut self, conn: &pwcap::ConnKey, name: &str, data: &[u8]) {
        let known_conn = self.conns.contains_key(&pwcap::net::conn_str(conn));
        let idx = self.index(conn);
        // Каталог создаём один раз, PID определяем только для нового соединения,
        // а не на каждом куске расшифрованного потока.
        if !self.dir_ready {
            let _ = fs::create_dir_all(&self.dir);
            self.dir_ready = true;
        }
        if !known_conn {
            self.note_pid(idx, conn.client_port);
        }
        let key = format!("{name}_{idx}");
        if !self.files.contains_key(&key) {
            if let Ok(file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.dir.join(format!("{key}.bin")))
            {
                self.files.insert(key.clone(), BufWriter::new(file));
            }
        }
        if let Some(file) = self.files.get_mut(&key) {
            let _ = file.write_all(data);
        }
    }

    fn on_packet(&mut self, _conn: &pwcap::ConnKey, _pkt: &pwcap::Packet) {
        self.packets.fetch_add(1, Ordering::Relaxed);
    }

    fn finish(&mut self) {
        self.flush_streams();
    }
}

/// Текущая цель живой расшифровки: куда писать потоки и локальные ключи.
struct LiveTarget {
    sink: WardenStreamSink,
    keys_path: PathBuf,
}

/// Приёмник живёт в потоке декодера и не использует мьютекс на каждом пакете:
/// переключение цели приходит управляющей командой в той же очереди.
struct SwitchSink {
    target: Rc<RefCell<Option<LiveTarget>>>,
    enabled: Rc<Cell<bool>>,
}

impl pwcap::Sink for SwitchSink {
    fn on_stream(&mut self, conn: &pwcap::ConnKey, name: &str, data: &[u8]) {
        if !self.enabled.get() {
            return;
        }
        let mut guard = self.target.borrow_mut();
        if let Some(target) = guard.as_mut() {
            pwcap::Sink::on_stream(&mut target.sink, conn, name, data);
        }
    }

    fn on_packet(&mut self, conn: &pwcap::ConnKey, pkt: &pwcap::Packet) {
        if !self.enabled.get() {
            return;
        }
        let mut guard = self.target.borrow_mut();
        if let Some(target) = guard.as_mut() {
            pwcap::Sink::on_packet(&mut target.sink, conn, pkt);
        }
    }
}

fn flush_batch(tx: &mpsc::Sender<LiveMsg>, generation: u64, batch: &mut Vec<(f64, Vec<u8>)>) {
    if batch.is_empty() {
        return;
    }
    let packets = std::mem::take(batch);
    let _ = tx.send(LiveMsg::Packets {
        generation,
        packets,
    });
}

/// Один поток захвата: копит полезные пакеты в пачку и на паузе переключения
/// сегмента отправляет её до подтверждения паузы.
fn capture_worker(
    mut cap: pwcap::capture::RawCapture,
    stop: Arc<AtomicBool>,
    live_tx: mpsc::Sender<LiveMsg>,
    gate: Arc<CaptureGate>,
    generation: Arc<AtomicU64>,
    packets: Arc<AtomicU64>,
    bytes: Arc<AtomicU64>,
    skipped: Arc<AtomicU64>,
    initial_generation: u64,
) {
    let mut buf = vec![0u8; 65536];
    let mut batch: Vec<(f64, Vec<u8>)> = Vec::with_capacity(LIVE_BATCH_PACKETS);
    let mut local_generation = initial_generation;
    while !stop.load(Ordering::SeqCst) {
        {
            let state = gate.lock();
            if state.paused {
                drop(state);
                flush_batch(&live_tx, local_generation, &mut batch);
                let mut state = gate.lock();
                if state.paused {
                    state.acks += 1;
                    gate.cv.notify_all();
                    while state.paused && !stop.load(Ordering::SeqCst) {
                        state = gate
                            .cv
                            .wait(state)
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                    }
                    local_generation = generation.load(Ordering::SeqCst);
                }
            }
        }
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match cap.recv(&mut buf) {
            Ok(Some(n)) => {
                if !pwcap::capture::is_useful_game_packet(&buf[..n]) {
                    skipped.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                packets.fetch_add(1, Ordering::Relaxed);
                bytes.fetch_add(n as u64, Ordering::Relaxed);
                batch.push((now_ts(), buf[..n].to_vec()));
                if batch.len() >= LIVE_BATCH_PACKETS {
                    flush_batch(&live_tx, local_generation, &mut batch);
                }
            }
            Ok(None) => flush_batch(&live_tx, local_generation, &mut batch),
            Err(_) => {
                flush_batch(&live_tx, local_generation, &mut batch);
                break;
            }
        }
    }
    flush_batch(&live_tx, local_generation, &mut batch);
    gate.worker_exited();
}

/// Фоновый декодер живой записи: выводит ключи из рукопожатий и складывает
/// расшифрованные потоки в `<запись>/расшифровка/` во время захвата.
///
/// Владеет pcap-писателем и потоками сам, без мьютекса на каждом пакете.
/// После ручной остановки записи поток продолжает работать без цели,
/// сохраняя состояние RC4/MPPC для следующей записи.
fn live_decoder_loop(
    rx: mpsc::Receiver<LiveMsg>,
    keys_path: PathBuf,
    initial: Option<(u64, LivePcap, LiveTarget)>,
    stop_live: Arc<AtomicBool>,
    keys_count: Arc<Mutex<usize>>,
    known_keys: Arc<Mutex<Vec<String>>>,
) {
    let target = Rc::new(RefCell::new(None));
    let enabled = Rc::new(Cell::new(false));
    let sink = SwitchSink {
        target: target.clone(),
        enabled: enabled.clone(),
    };
    let store = pwcap::KeyStore::new(Some(&keys_path.display().to_string()));
    let mut engine = pwcap::Engine::new(Some(store), SERVER_PORT);
    engine.add_sink(Box::new(sink));
    let mut pcap: Option<LivePcap> = None;
    let mut active_generation = 0u64;
    if let Some((generation, writer, live_target)) = initial {
        *target.borrow_mut() = Some(live_target);
        pcap = Some(writer);
        active_generation = generation;
        enabled.set(true);
    }
    let mut deriver = pwkeys::LiveDeriver::new();
    let mut key_pairs: HashSet<([u8; 16], [u8; 16])> = HashSet::new();
    let mut frames = 0u64;
    loop {
        if stop_live.load(Ordering::SeqCst) {
            break;
        }
        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(LiveMsg::Packets {
                generation,
                packets,
            }) => {
                let active = active_generation != 0 && generation == active_generation;
                for (ts, data) in packets {
                    frames += 1;
                    if active {
                        if let Some(writer) = pcap.as_mut() {
                            let _ = writer.write_packet(ts, &data);
                        }
                    }
                    enabled.set(active);
                    if let Some(seg) = pwcap::net::parse_frame(&data, 101, ts) {
                        let fresh = deriver.feed(&seg);
                        if !fresh.is_empty() {
                            let mut lines = Vec::new();
                            for key in &fresh {
                                if key_pairs.insert((key.kc, key.ks)) {
                                    if let Ok(mut count) = keys_count.lock() {
                                        *count = key_pairs.len();
                                    }
                                }
                                lines.push(key_line(key));
                            }
                            if let Ok(mut known) = known_keys.lock() {
                                for line in &lines {
                                    if !known.iter().any(|value| value == line) {
                                        known.push(line.clone());
                                    }
                                }
                            }
                            let keys_file = target
                                .borrow()
                                .as_ref()
                                .map(|target| target.keys_path.clone());
                            if let Some(keys_file) = keys_file {
                                let _ = merge_key_lines(&keys_file, lines.clone());
                            }
                            if let Some(store) = engine.keystore_mut() {
                                for line in &lines {
                                    store.add_line(line);
                                }
                            }
                            enabled.set(active_generation != 0 && pcap.is_some());
                            engine.poll();
                        }
                        engine.feed_segment(&seg);
                        if frames.is_multiple_of(256) {
                            enabled.set(active_generation != 0 && pcap.is_some());
                            engine.poll();
                        }
                    }
                }
                enabled.set(false);
            }
            Ok(LiveMsg::Flush(ack)) => {
                if let Some(writer) = pcap.as_mut() {
                    let _ = writer.flush();
                }
                {
                    let mut guard = target.borrow_mut();
                    if let Some(target) = guard.as_mut() {
                        target.sink.flush_streams();
                    }
                }
                enabled.set(active_generation != 0 && pcap.is_some());
                engine.poll();
                enabled.set(false);
                let _ = ack.send(());
            }
            Ok(LiveMsg::Control { command, ack }) => {
                if let Some(mut writer) = pcap.take() {
                    let _ = writer.flush();
                }
                if let Some(mut old) = target.borrow_mut().take() {
                    old.sink.flush_streams();
                }
                enabled.set(false);
                match command {
                    LiveControl::Replace {
                        generation,
                        pcap: writer,
                        target: new_target,
                    } => {
                        *target.borrow_mut() = Some(new_target);
                        pcap = Some(writer);
                        active_generation = generation;
                        enabled.set(true);
                    }
                    LiveControl::Stop => {
                        active_generation = 0;
                    }
                }
                let _ = ack.send(());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                enabled.set(active_generation != 0 && pcap.is_some());
                engine.poll();
                enabled.set(false);
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    enabled.set(false);
    if let Some(mut writer) = pcap.take() {
        let _ = writer.flush();
    }
    if let Some(mut old) = target.borrow_mut().take() {
        old.sink.flush_streams();
    }
    engine.close();
}

fn shutdown_capture_core(core: CaptureCore) {
    core.stop.store(true, Ordering::SeqCst);
    core.gate.abort();
    for thread in core.threads {
        let _ = thread.join();
    }
    let _ = core.live_thread.join();
}

/// Сбросить буферы потоков и pcap в активной записи, чтобы живая сводка и
/// проверка состава группы видели последние расшифрованные данные.
pub fn flush_live_output() -> Result<(), String> {
    let guard = CAPTURE
        .lock()
        .map_err(|_| "warden_state_unavailable".to_string())?;
    let Some(handle) = guard.active.as_ref() else {
        return Ok(());
    };
    let (ack_tx, ack_rx) = mpsc::channel();
    handle
        .core
        .live_tx
        .send(LiveMsg::Flush(ack_tx))
        .map_err(|_| "warden_state_unavailable".to_string())?;
    ack_rx
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| "warden_state_unavailable".to_string())?;
    Ok(())
}

pub fn is_admin() -> bool {
    pwcap::capture::is_admin()
}

fn ensure_auto_watcher() {
    if AUTO_WATCHER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| {
        let mut warm_without_game_since: Option<Instant> = None;
        loop {
            std::thread::sleep(AUTO_CAPTURE_POLL);
            let handle_to_stop = {
                let mut auto = match AUTO_CAPTURE.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                let (active_present, _warm_present) = CAPTURE
                    .lock()
                    .map(|guard| (guard.active.is_some(), guard.warm.is_some()))
                    .unwrap_or((false, false));
                if !auto.owned {
                    auto.no_clients_since = None;
                    None
                } else if !active_present {
                    auto.stop_owned();
                    None
                } else {
                    let clients = if auto.launch_active > 0 {
                        None
                    } else {
                        match crate::launcher::running_client_pids() {
                            Ok(pids) => Some(!pids.is_empty()),
                            Err(_) => None,
                        }
                    };
                    if auto.tick(clients, Instant::now(), AUTO_CAPTURE_STOP_GRACE) {
                        auto.stop_owned();
                        // Забираем запись под тем же замком, что и отметка нового запуска:
                        // запуск, пришедший в последний момент, не останется без записи.
                        CAPTURE
                            .lock()
                            .ok()
                            .and_then(|mut guard| guard.active.take())
                    } else {
                        None
                    }
                }
            };
            if let Some(handle) = handle_to_stop {
                let _ = finish_stop_capture(handle);
            }

            // Тёплый захват после ручной остановки закрываем, если игра уже не запущена.
            let (owned, active, warm) = {
                let auto = match AUTO_CAPTURE.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                match CAPTURE.lock() {
                    Ok(guard) => (auto.owned, guard.active.is_some(), guard.warm.is_some()),
                    Err(_) => (auto.owned, false, false),
                }
            };
            if !owned && !active && warm {
                let game_closed = match crate::launcher::running_client_pids() {
                    Ok(pids) => pids.is_empty(),
                    Err(_) => false,
                };
                if game_closed {
                    let since = *warm_without_game_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= AUTO_CAPTURE_STOP_GRACE {
                        let warm = CAPTURE.lock().ok().and_then(|mut guard| guard.warm.take());
                        if let Some(core) = warm {
                            shutdown_capture_core(core);
                        }
                        warm_without_game_since = None;
                    }
                } else {
                    warm_without_game_since = None;
                }
            } else {
                warm_without_game_since = None;
            }
        }
    });
}

/// Если запись уже идёт, отмечает начало запуска и возвращает её статус.
/// Проверка и отметка выполняются под одним замком, чтобы наблюдатель автозаписи
/// не остановил запись одновременно с новым запуском.
pub fn auto_capture_mark_if_running() -> Result<Option<WardenCaptureStatus>, String> {
    let mut auto = match AUTO_CAPTURE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let running = CAPTURE
        .lock()
        .map_err(|_| "warden_state_unavailable".to_string())?
        .active
        .is_some();
    if !running {
        return Ok(None);
    }
    auto.launch_started(false);
    drop(auto);
    Ok(Some(capture_status()?))
}

/// Начало запуска персонажа/пати при включённой автозаписи.
/// `owns_capture` — запись только что создана автоматически, а не шла раньше.
pub fn auto_capture_launch_begin(owns_capture: bool) -> Result<(), String> {
    let mut auto = match AUTO_CAPTURE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    auto.launch_started(owns_capture);
    drop(auto);
    if owns_capture {
        ensure_auto_watcher();
    }
    Ok(())
}

/// Запуск завершён (успешно или нет): отсчёт 30 секунд без клиентов начинается заново.
pub fn auto_capture_launch_end() -> Result<(), String> {
    let mut auto = match AUTO_CAPTURE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    auto.launch_finished();
    Ok(())
}

pub fn capture_status() -> Result<WardenCaptureStatus, String> {
    let guard = CAPTURE.lock().map_err(|_| "warden_state_unavailable")?;
    let admin = is_admin();
    if let Some(h) = guard.active.as_ref() {
        Ok(WardenCaptureStatus {
            running: true,
            admin,
            recording: Some(h.recording_name.clone()),
            pcap: h.pcap.display().to_string(),
            keys: h.recording_dir.join(KEYS_FILE).display().to_string(),
            packets: h.core.packets.load(Ordering::Relaxed),
            bytes: h.core.bytes.load(Ordering::Relaxed),
            skipped: h.core.skipped.load(Ordering::Relaxed),
            seconds: h.started.elapsed().as_secs_f64(),
            keys_count: h.core.keys.lock().map(|n| *n).unwrap_or(0),
            decoded_packets: h.core.decoded_packets.load(Ordering::Relaxed),
        })
    } else {
        Ok(WardenCaptureStatus {
            running: false,
            admin,
            recording: None,
            pcap: String::new(),
            keys: String::new(),
            packets: 0,
            bytes: 0,
            skipped: 0,
            seconds: 0.0,
            keys_count: 0,
            decoded_packets: 0,
        })
    }
}

/// Адреса, на которых открывается захват. По умолчанию — только адрес основного
/// маршрута: так Warden держит один raw-сокет вместо сокета на каждый адаптер
/// (VPN/TAP/виртуальные сети) и реже задевает сторонние сетевые фильтры.
pub fn capture_targets(all_interfaces: bool) -> Vec<[u8; 4]> {
    if all_interfaces {
        let mut targets = pwcap::capture::local_ipv4s();
        targets.sort();
        targets.dedup();
        return targets;
    }
    if let Some(ip) = pwcap::capture::default_route_ip() {
        return vec![ip];
    }
    // Если основной маршрут не определился (например, только локальная сеть),
    // всё равно не открываем сокет на каждый интерфейс.
    let mut fallback = pwcap::capture::local_ipv4s();
    fallback.sort();
    fallback.dedup();
    fallback.into_iter().take(1).collect()
}

pub fn start_capture(
    recording_dir: &Path,
    recording_name: &str,
    all_interfaces: bool,
) -> Result<WardenCaptureStatus, String> {
    let mut guard = CAPTURE.lock().map_err(|_| "warden_state_unavailable")?;
    if guard.active.is_some() {
        return Err("warden_capture_busy".to_string());
    }
    if !pwcap::capture::is_admin() {
        return Err("warden_admin_required".to_string());
    }
    // По умолчанию только основной маршрут; все интерфейсы — по явной настройке.
    let targets = capture_targets(all_interfaces);
    if targets.is_empty() {
        return Err("warden_no_ipv4".to_string());
    }
    // Тёплый захват подходит, только если слушает те же адреса.
    if let Some(warm) = guard.warm.as_ref() {
        if warm.targets != targets {
            let warm = guard.warm.take().unwrap();
            shutdown_capture_core(warm);
        }
    }
    let Some(parent) = recording_dir.parent() else {
        return Err("warden_recording_write_failed".to_string());
    };
    fs::create_dir_all(parent).map_err(|_| "warden_recording_write_failed".to_string())?;
    if recording_dir.exists() {
        return Err("warden_recording_exists".to_string());
    }
    fs::create_dir_all(recording_dir).map_err(|_| "warden_recording_write_failed".to_string())?;
    let streams_dir = recording_dir.join(DECODED_DIR);
    fs::create_dir_all(&streams_dir).map_err(|_| "warden_recording_write_failed".to_string())?;
    let keys_path = recording_dir.join(KEYS_FILE);
    let _ = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&keys_path);
    let _ = fs::write(
        recording_dir.join("session_start.txt"),
        now_secs().to_string(),
    );
    let pcap = recording_dir.join(PCAP_FILE);
    let started = Instant::now();

    if let Some(core) = guard.warm.take() {
        // Продолжаем уже идущий захват: RC4/MPPC/сборка TCP не сбрасываются.
        let writer = match pwcap::pcapio::PcapWriter::create(&pcap.display().to_string(), 101) {
            Ok(writer) => writer,
            Err(e) => {
                guard.warm = Some(core);
                return Err(format!("warden_pcap_write_failed: {e}"));
            }
        };
        // Маркер продолжения: в pcap нет рукопожатия, потоки уже расшифрованы
        // живым движком. Его же кладём в архив, чтобы запись можно было
        // разобрать заново без рукопожатия (как в PW Warden).
        let _ = fs::write(
            recording_dir.join(CONTINUATION_MARKER),
            "{\"schema\":1,\"mode\":\"live-continuation\"}\n",
        );
        if let Ok(known) = core.known_keys.lock() {
            let _ = merge_key_lines(&keys_path, known.clone());
        }
        let sink = WardenStreamSink {
            dir: streams_dir.clone(),
            dir_ready: false,
            files: BTreeMap::new(),
            conns: BTreeMap::new(),
            pids: BTreeMap::new(),
            map_pids: true,
            packets: core.decoded_packets.clone(),
        };
        let new_generation = core
            .generation
            .load(Ordering::SeqCst)
            .saturating_add(1)
            .max(1);
        let packets = core.packets.clone();
        let bytes = core.bytes.clone();
        let skipped = core.skipped.clone();
        let decoded_packets = core.decoded_packets.clone();
        let keys = core.keys.clone();
        let target_keys = keys_path.clone();
        // Переключаемся между пачками: старые пакеты не попадут в новую запись,
        // а первые новые — в старую или в никуда.
        let switched = core.run_control(Some(new_generation), move || {
            packets.store(0, Ordering::Relaxed);
            bytes.store(0, Ordering::Relaxed);
            skipped.store(0, Ordering::Relaxed);
            decoded_packets.store(0, Ordering::Relaxed);
            if let Ok(mut k) = keys.lock() {
                *k = 0;
            }
            LiveControl::Replace {
                generation: new_generation,
                pcap: writer,
                target: LiveTarget {
                    sink,
                    keys_path: target_keys,
                },
            }
        });
        if let Err(error) = switched {
            guard.warm = Some(core);
            return Err(error);
        }
        let status = WardenCaptureStatus {
            running: true,
            admin: true,
            recording: Some(recording_name.to_string()),
            pcap: pcap.display().to_string(),
            keys: keys_path.display().to_string(),
            packets: 0,
            bytes: 0,
            skipped: 0,
            seconds: 0.0,
            keys_count: 0,
            decoded_packets: 0,
        };
        guard.active = Some(CaptureHandle {
            core,
            recording_dir: recording_dir.to_path_buf(),
            recording_name: recording_name.to_string(),
            pcap,
            started,
        });
        return Ok(status);
    }

    // Правило брандмауэра нужно до открытия сокетов, иначе входящие пакеты
    // (в том числе рукопожатие) могут не дойти. Если в этом процессе оно уже
    // проверено и готово — не запускаем PowerShell повторно на каждый запуск.
    if !pwcap::capture::firewall_rule().ready() {
        pwcap::capture::refresh_firewall_rule();
    }
    let mut caps = Vec::new();
    let mut errors = Vec::new();
    for ip in &targets {
        match pwcap::capture::RawCapture::open(*ip) {
            Ok(cap) => caps.push(cap),
            Err(e) => errors.push(format!("{}: {e}", pwcap::net::ip_str(*ip))),
        }
    }
    if caps.is_empty() {
        return Err(format!("warden_capture_open_failed: {}", errors.join("; ")));
    }
    let writer = pwcap::pcapio::PcapWriter::create(&pcap.display().to_string(), 101)
        .map_err(|e| format!("warden_pcap_write_failed: {e}"))?;
    let stop = Arc::new(AtomicBool::new(false));
    let packets = Arc::new(AtomicU64::new(0));
    let bytes = Arc::new(AtomicU64::new(0));
    let skipped = Arc::new(AtomicU64::new(0));
    let keys_count = Arc::new(Mutex::new(0usize));
    let decoded_packets = Arc::new(AtomicU64::new(0));
    let known_keys = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = WardenStreamSink {
        dir: streams_dir.clone(),
        dir_ready: false,
        files: BTreeMap::new(),
        conns: BTreeMap::new(),
        pids: BTreeMap::new(),
        map_pids: true,
        packets: decoded_packets.clone(),
    };
    let worker_count = caps.len();
    let gate = Arc::new(CaptureGate::new(worker_count));
    let generation = Arc::new(AtomicU64::new(1));
    let (tx, rx) = mpsc::channel::<LiveMsg>();
    let live_thread = {
        let keys_path = keys_path.clone();
        let stop_live = stop.clone();
        let keys_count = keys_count.clone();
        let known_keys = known_keys.clone();
        let initial = Some((
            1u64,
            writer,
            LiveTarget {
                sink,
                keys_path: keys_path.clone(),
            },
        ));
        std::thread::spawn(move || {
            live_decoder_loop(rx, keys_path, initial, stop_live, keys_count, known_keys);
        })
    };
    let mut threads = Vec::new();
    for cap in caps {
        let stop = stop.clone();
        let packets = packets.clone();
        let bytes = bytes.clone();
        let skipped = skipped.clone();
        let tx = tx.clone();
        let gate = gate.clone();
        let generation = generation.clone();
        threads.push(std::thread::spawn(move || {
            capture_worker(cap, stop, tx, gate, generation, packets, bytes, skipped, 1);
        }));
    }
    let status = WardenCaptureStatus {
        running: true,
        admin: true,
        recording: Some(recording_name.to_string()),
        pcap: pcap.display().to_string(),
        keys: keys_path.display().to_string(),
        packets: 0,
        bytes: 0,
        skipped: 0,
        seconds: 0.0,
        keys_count: 0,
        decoded_packets: 0,
    };
    let core = CaptureCore {
        stop,
        threads,
        live_thread,
        live_tx: tx,
        gate,
        generation,
        packets,
        bytes,
        skipped,
        keys: keys_count,
        decoded_packets,
        known_keys,
        targets,
    };
    guard.active = Some(CaptureHandle {
        core,
        recording_dir: recording_dir.to_path_buf(),
        recording_name: recording_name.to_string(),
        pcap,
        started,
    });
    Ok(status)
}

/// Бесшовно заархивировать текущий сегмент и сразу открыть следующий на том же
/// захвате и том же состоянии движка (без промежутка и повторного входа в игру).
pub fn rotate_capture(
    recording_dir: &Path,
    recording_name: &str,
) -> Result<WardenCaptureStatus, String> {
    let mut guard = CAPTURE.lock().map_err(|_| "warden_state_unavailable")?;
    if guard.active.is_none() {
        return Err("warden_no_recording".to_string());
    }
    let Some(parent) = recording_dir.parent() else {
        return Err("warden_recording_write_failed".to_string());
    };
    fs::create_dir_all(parent).map_err(|_| "warden_recording_write_failed".to_string())?;
    if recording_dir.exists() {
        return Err("warden_recording_exists".to_string());
    }
    fs::create_dir_all(recording_dir).map_err(|_| "warden_recording_write_failed".to_string())?;
    let streams_dir = recording_dir.join(DECODED_DIR);
    fs::create_dir_all(&streams_dir).map_err(|_| "warden_recording_write_failed".to_string())?;
    let keys_path = recording_dir.join(KEYS_FILE);
    let _ = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&keys_path);
    let _ = fs::write(
        recording_dir.join("session_start.txt"),
        now_secs().to_string(),
    );
    let pcap = recording_dir.join(PCAP_FILE);
    let writer = match pwcap::pcapio::PcapWriter::create(&pcap.display().to_string(), 101) {
        Ok(writer) => writer,
        Err(e) => {
            let _ = fs::remove_dir_all(recording_dir);
            return Err(format!("warden_pcap_write_failed: {e}"));
        }
    };
    let _ = fs::write(
        recording_dir.join(CONTINUATION_MARKER),
        "{\"schema\":1,\"mode\":\"live-continuation\"}\n",
    );

    let h = guard.active.as_mut().unwrap();
    if let Ok(known) = h.core.known_keys.lock() {
        let _ = merge_key_lines(&keys_path, known.clone());
    }
    let sink = WardenStreamSink {
        dir: streams_dir.clone(),
        dir_ready: false,
        files: BTreeMap::new(),
        conns: BTreeMap::new(),
        pids: BTreeMap::new(),
        map_pids: true,
        packets: h.core.decoded_packets.clone(),
    };
    let new_generation = h
        .core
        .generation
        .load(Ordering::SeqCst)
        .saturating_add(1)
        .max(1);
    let packets = h.core.packets.clone();
    let bytes = h.core.bytes.clone();
    let skipped = h.core.skipped.clone();
    let decoded_packets = h.core.decoded_packets.clone();
    let keys = h.core.keys.clone();
    let target_keys = keys_path.clone();
    let switched = h.core.run_control(Some(new_generation), move || {
        packets.store(0, Ordering::Relaxed);
        bytes.store(0, Ordering::Relaxed);
        skipped.store(0, Ordering::Relaxed);
        decoded_packets.store(0, Ordering::Relaxed);
        if let Ok(mut k) = keys.lock() {
            *k = 0;
        }
        LiveControl::Replace {
            generation: new_generation,
            pcap: writer,
            target: LiveTarget {
                sink,
                keys_path: target_keys,
            },
        }
    });
    if let Err(error) = switched {
        let _ = fs::remove_dir_all(recording_dir);
        return Err(error);
    }
    let old_dir = h.recording_dir.clone();
    let old_name = h.recording_name.clone();
    let old_pcap = h.pcap.clone();
    let known_keys = h.core.known_keys.clone();
    h.recording_dir = recording_dir.to_path_buf();
    h.recording_name = recording_name.to_string();
    h.pcap = pcap.clone();
    h.started = Instant::now();
    let status = WardenCaptureStatus {
        running: true,
        admin: true,
        recording: Some(recording_name.to_string()),
        pcap: pcap.display().to_string(),
        keys: keys_path.display().to_string(),
        packets: 0,
        bytes: 0,
        skipped: 0,
        seconds: 0.0,
        keys_count: 0,
        decoded_packets: 0,
    };
    drop(guard);

    // Старый сегмент обрабатываем уже после переключения: новая запись идёт.
    let has_known_keys = known_keys.lock().map(|v| !v.is_empty()).unwrap_or(false);
    if !has_known_keys && old_pcap.is_file() {
        let derived = pwkeys::derive(&old_pcap);
        let lines: Vec<String> = derived.iter().map(key_line).collect();
        if !lines.is_empty() {
            let _ = merge_key_lines(&old_dir.join(KEYS_FILE), lines.clone());
            if let Ok(mut known) = known_keys.lock() {
                for line in lines {
                    if !known.iter().any(|value| value == &line) {
                        known.push(line);
                    }
                }
            }
        }
    }
    let _ = archive_recording(&old_dir, &old_name);
    Ok(status)
}

/// Краткая сводка по расшифрованным потокам сохраняется в архив: после
/// остановки дублирующие потоки не хранятся отдельно.
fn write_stop_summary(dir: &Path, recording_name: &str) -> Result<(), String> {
    let characters = crate::warden_parse::gems::scan_dir(dir);
    let value = serde_json::json!({
        "ok": true,
        "recording": recording_name,
        "parserVersion": crate::warden::SUMMARY_PARSER_VERSION,
        "characters": characters,
    });
    let bytes = serde_json::to_vec(&value).map_err(|_| "warden_summary_failed".to_string())?;
    fs::write(dir.join(ARCHIVE_SUMMARY_FILE), bytes)
        .map_err(|_| "warden_archive_failed".to_string())
}

/// Упаковать запись в один ZIP: pcap, ключи, метаданные и краткая сводка.
/// Для продолженных записей (без рукопожатия в pcap) в архив также кладутся
/// расшифрованные потоки и маркер `продолжение.json` — такую запись можно
/// разобрать заново без рукопожатия. После успешной упаковки папка удаляется.
fn archive_recording(dir: &Path, recording_name: &str) -> Result<PathBuf, String> {
    write_stop_summary(dir, recording_name)?;
    let parent = dir
        .parent()
        .ok_or_else(|| "warden_archive_failed".to_string())?;
    let name = dir
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "warden_archive_failed".to_string())?;
    let archive = parent.join(format!("{name}.zip"));
    let continuation = dir.join(CONTINUATION_MARKER).is_file();
    let mut files: Vec<(String, PathBuf)> = vec![
        (PCAP_FILE.to_string(), dir.join(PCAP_FILE)),
        (KEYS_FILE.to_string(), dir.join(KEYS_FILE)),
        (
            "session_start.txt".to_string(),
            dir.join("session_start.txt"),
        ),
        ("описание.txt".to_string(), dir.join("описание.txt")),
        (
            ARCHIVE_SUMMARY_FILE.to_string(),
            dir.join(ARCHIVE_SUMMARY_FILE),
        ),
        (
            format!("{DECODED_DIR}/stream_pids.txt"),
            dir.join(DECODED_DIR).join("stream_pids.txt"),
        ),
    ];
    if continuation {
        files.push((
            CONTINUATION_MARKER.to_string(),
            dir.join(CONTINUATION_MARKER),
        ));
        if let Ok(rd) = fs::read_dir(dir.join(DECODED_DIR)) {
            let mut streams: Vec<PathBuf> = rd
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.is_file()
                        && path
                            .extension()
                            .and_then(|ext| ext.to_str())
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("bin"))
                })
                .collect();
            streams.sort();
            for path in streams {
                if let Some(file_name) = path.file_name().and_then(|value| value.to_str()) {
                    files.push((format!("{DECODED_DIR}/{file_name}"), path));
                }
            }
        }
    }
    crate::warden_archive::write_zip(&archive, &files)?;
    fs::remove_dir_all(dir).map_err(|_| "warden_archive_failed".to_string())?;
    Ok(archive)
}

fn stop_capture_handle(h: CaptureHandle, keep_warm: bool) -> Result<WardenCaptureStatus, String> {
    let status = WardenCaptureStatus {
        running: false,
        admin: is_admin(),
        recording: Some(h.recording_name.clone()),
        pcap: h.pcap.display().to_string(),
        keys: h.recording_dir.join(KEYS_FILE).display().to_string(),
        packets: h.core.packets.load(Ordering::Relaxed),
        bytes: h.core.bytes.load(Ordering::Relaxed),
        skipped: h.core.skipped.load(Ordering::Relaxed),
        seconds: h.started.elapsed().as_secs_f64(),
        keys_count: h.core.keys.lock().map(|n| *n).unwrap_or(0),
        decoded_packets: h.core.decoded_packets.load(Ordering::Relaxed),
    };
    // Отсоединяем запись от тёплого захвата: декодер сам сбросит pcap и
    // буферы потоков, затем поток продолжит обновлять RC4/MPPC без записи.
    if let Err(error) = h.core.run_control(None, || LiveControl::Stop) {
        shutdown_capture_core(h.core);
        return Err(error);
    }
    // Дополнительно выводим ключи из pcap только если живой поток не получил
    // ни одного ключа: иначе это лишнее полное чтение pcap при остановке.
    let has_live_keys = h.core.keys.lock().map(|count| *count > 0).unwrap_or(false);
    if !has_live_keys && h.pcap.is_file() {
        let derived = pwkeys::derive(&h.pcap);
        let lines: Vec<String> = derived.iter().map(key_line).collect();
        if !lines.is_empty() {
            let _ = merge_key_lines(&h.recording_dir.join(KEYS_FILE), lines.clone());
            if let Ok(mut known) = h.core.known_keys.lock() {
                for line in lines {
                    if !known.iter().any(|value| value == &line) {
                        known.push(line);
                    }
                }
            }
        }
    }
    let _ = archive_recording(&h.recording_dir, &h.recording_name);
    let mut core = Some(h.core);
    if keep_warm {
        // Ручную остановку оставляем тёплой: следующая запись продолжится
        // без перезахода в игру. Закроется она, когда закроется игра.
        ensure_auto_watcher();
        if let Ok(mut guard) = CAPTURE.lock() {
            if guard.warm.is_none() && guard.active.is_none() {
                guard.warm = core.take();
            }
        }
    }
    if let Some(core) = core {
        shutdown_capture_core(core);
    }
    Ok(status)
}

fn finish_stop_capture(h: CaptureHandle) -> Result<WardenCaptureStatus, String> {
    stop_capture_handle(h, false)
}

pub fn stop_capture() -> Result<Option<WardenCaptureStatus>, String> {
    let handle = {
        let mut guard = CAPTURE.lock().map_err(|_| "warden_state_unavailable")?;
        guard.active.take()
    };
    if let Ok(mut auto) = AUTO_CAPTURE.lock() {
        auto.stop_owned();
    }
    let Some(h) = handle else {
        return Ok(None);
    };
    Ok(Some(stop_capture_handle(h, true)?))
}

enum PcapInput {
    Pcap(pwcap::pcapio::PcapReader<BufReader<File>>),
    Ng(pwcap::pcapio::PcapNgReader<File>),
}

impl PcapInput {
    fn open(path: &Path) -> Result<Self, String> {
        let mut magic = [0u8; 4];
        File::open(path)
            .and_then(|mut file| file.read_exact(&mut magic))
            .map_err(|_| "warden_pcap_unreadable".to_string())?;
        if magic == [0x0a, 0x0d, 0x0d, 0x0a] {
            pwcap::pcapio::PcapNgReader::open(&path.display().to_string())
                .map(PcapInput::Ng)
                .map_err(|e| e.to_string())
        } else {
            pwcap::pcapio::PcapReader::open(&path.display().to_string())
                .map(PcapInput::Pcap)
                .map_err(|e| e.to_string())
        }
    }

    fn linktype(&self) -> u32 {
        match self {
            PcapInput::Pcap(reader) => reader.linktype,
            PcapInput::Ng(reader) => reader.linktype,
        }
    }

    fn next(&mut self) -> Result<Option<(f64, Vec<u8>)>, String> {
        match self {
            PcapInput::Pcap(reader) => reader.next_packet().map_err(|e| e.to_string()),
            PcapInput::Ng(reader) => reader.next_packet().map_err(|e| e.to_string()),
        }
    }
}

fn count_key_lines(path: &Path) -> usize {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|line| line.starts_with("conn="))
        .count()
}

#[allow(dead_code)]
pub fn decode_recording(recording_dir: &Path) -> Result<WardenDecodeResult, String> {
    let pcap = recording_dir.join(PCAP_FILE);
    if !pcap.is_file() {
        return Err("warden_pcap_missing".to_string());
    }
    let keys_path = recording_dir.join(KEYS_FILE);
    let decoded_dir = recording_dir.join(DECODED_DIR);
    fs::create_dir_all(&decoded_dir).map_err(|_| "warden_decode_write_failed".to_string())?;

    let derived = pwkeys::derive(&pcap);
    let derived_n = derived.len();
    let _ = merge_key_lines(&keys_path, derived.iter().map(key_line));

    // Продолженная запись: в pcap нет рукопожатия, но рядом лежат потоки,
    // расшифрованные живым движком. Заново pcap расшифровать нельзя —
    // проверяем готовые потоки и возвращаем результат без пере-расшифровки.
    if recording_dir.join(CONTINUATION_MARKER).is_file() {
        let has_streams = fs::read_dir(&decoded_dir)
            .map(|rd| {
                rd.flatten().any(|entry| {
                    entry.file_name().to_string_lossy().ends_with(".bin")
                        && entry.metadata().map(|m| m.len() > 0).unwrap_or(false)
                })
            })
            .unwrap_or(false);
        if !has_streams {
            return Err("warden_decode_no_packets".to_string());
        }
        return Ok(WardenDecodeResult {
            recording: recording_dir
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default()
                .to_string(),
            frames: 0,
            packets: 0,
            keys: count_key_lines(&keys_path),
            derived_keys: derived_n,
            decoded_dir: decoded_dir.display().to_string(),
        });
    }

    let store = pwcap::KeyStore::new(Some(&keys_path.display().to_string()));
    let mut engine = pwcap::Engine::new(Some(store), SERVER_PORT);
    let packets = Arc::new(AtomicU64::new(0));
    engine.add_sink(Box::new(WardenStreamSink {
        dir: decoded_dir.clone(),
        dir_ready: false,
        files: BTreeMap::new(),
        conns: BTreeMap::new(),
        pids: BTreeMap::new(),
        // При разборе старого pcap текущая таблица TCP уже не относится к записи.
        map_pids: false,
        packets: packets.clone(),
    }));
    let mut reader = PcapInput::open(&pcap)?;
    let linktype = reader.linktype();
    let mut frames = 0u64;
    while let Some((ts, data)) = reader.next()? {
        frames += 1;
        if let Some(seg) = pwcap::net::parse_frame(&data, linktype, ts) {
            engine.feed_segment(&seg);
            engine.poll();
        }
    }
    engine.close();
    let packet_count = packets.load(Ordering::Relaxed);
    if packet_count == 0 {
        return Err("warden_decode_no_packets".to_string());
    }
    Ok(WardenDecodeResult {
        recording: recording_dir
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .to_string(),
        frames,
        packets: packet_count,
        keys: count_key_lines(&keys_path),
        derived_keys: derived_n,
        decoded_dir: decoded_dir.display().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn tcp_owner_pid_finds_current_process_by_local_port() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(tcp_owner::owner_pid(port), Some(std::process::id()));
    }

    #[cfg(feature = "warden-private")]
    #[test]
    fn archive_recording_packs_pcap_keys_and_summary_into_zip() {
        let root = std::env::temp_dir().join(format!("tf-warden-arch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = root.join("01-01-2026").join("запись");
        let streams = dir.join(DECODED_DIR);
        fs::create_dir_all(&streams).unwrap();
        fs::write(dir.join(PCAP_FILE), vec![7u8; 1024]).unwrap();
        fs::write(dir.join(KEYS_FILE), "conn=test\n").unwrap();
        fs::write(dir.join("session_start.txt"), "1").unwrap();
        fs::write(streams.join("s2c_1.bin"), vec![5u8; 2048]).unwrap();
        let archive = archive_recording(&dir, "01-01-2026/запись").unwrap();
        assert!(!dir.exists());
        assert_eq!(archive, root.join("01-01-2026").join("запись.zip"));
        assert!(archive.is_file());
        assert_eq!(
            crate::warden_archive::read_entry(&archive, PCAP_FILE)
                .unwrap()
                .unwrap(),
            vec![7u8; 1024]
        );
        assert_eq!(
            crate::warden_archive::read_entry(&archive, KEYS_FILE)
                .unwrap()
                .unwrap(),
            b"conn=test\n".to_vec()
        );
        let summary = crate::warden_archive::read_entry(&archive, ARCHIVE_SUMMARY_FILE)
            .unwrap()
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&summary).unwrap();
        assert_eq!(parsed["recording"], "01-01-2026/запись");
        assert!(parsed["characters"].is_array());
        assert!(
            crate::warden_archive::read_entry(&archive, "расшифровка/s2c_1.bin")
                .unwrap()
                .is_none()
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(feature = "warden-private")]
    #[test]
    fn continuation_archive_keeps_streams_and_marker() {
        let root = std::env::temp_dir().join(format!("tf-warden-cont-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = root.join("01-01-2026").join("запись-2");
        let streams = dir.join(DECODED_DIR);
        fs::create_dir_all(&streams).unwrap();
        fs::write(dir.join(PCAP_FILE), vec![7u8; 1024]).unwrap();
        fs::write(dir.join(KEYS_FILE), "conn=test\n").unwrap();
        fs::write(dir.join("session_start.txt"), "1").unwrap();
        fs::write(
            dir.join(CONTINUATION_MARKER),
            "{\"schema\":1,\"mode\":\"live-continuation\"}\n",
        )
        .unwrap();
        fs::write(streams.join("s2c_1.bin"), vec![5u8; 2048]).unwrap();
        fs::write(streams.join("c2s_1.bin"), vec![3u8; 1024]).unwrap();
        let archive = archive_recording(&dir, "01-01-2026/запись-2").unwrap();
        assert!(!dir.exists());
        assert!(archive.is_file());
        let marker = crate::warden_archive::read_entry(&archive, CONTINUATION_MARKER)
            .unwrap()
            .expect("маркер продолжения не попал в архив");
        assert!(String::from_utf8_lossy(&marker).contains("live-continuation"));
        assert_eq!(
            crate::warden_archive::read_entry(&archive, "расшифровка/s2c_1.bin")
                .unwrap()
                .unwrap(),
            vec![5u8; 2048]
        );
        assert_eq!(
            crate::warden_archive::read_entry(&archive, "расшифровка/c2s_1.bin")
                .unwrap()
                .unwrap(),
            vec![3u8; 1024]
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn capture_targets_primary_uses_at_most_one_socket() {
        let primary = capture_targets(false);
        assert!(primary.len() <= 1);
        let all = capture_targets(true);
        let mut sorted = all.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(all, sorted);
    }

    #[test]
    fn merge_key_lines_replaces_key_for_same_connection() {
        let dir = std::env::temp_dir().join(format!("tf-warden-keys-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ключи.txt");
        let wrong = "conn=92.38.244.103:29000-192.168.0.5:60002|kc=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|ks=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let right = "conn=92.38.244.103:29000-192.168.0.5:60002|kc=11111111111111111111111111111111|ks=22222222222222222222222222222222";
        fs::write(&path, format!("{wrong}\n")).unwrap();
        assert_eq!(merge_key_lines(&path, vec![right.to_string()]).unwrap(), 1);
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(text, format!("{right}\n"));
        assert_eq!(merge_key_lines(&path, vec![right.to_string()]).unwrap(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn auto_capture_stops_after_thirty_seconds_without_clients() {
        let t0 = Instant::now();
        let mut tracker = AutoCaptureTracker::default();
        tracker.launch_started(true);
        assert!(!tracker.tick(Some(false), t0, AUTO_CAPTURE_STOP_GRACE));
        tracker.launch_finished();
        assert!(!tracker.tick(Some(false), t0, AUTO_CAPTURE_STOP_GRACE));
        assert!(!tracker.tick(
            Some(false),
            t0 + Duration::from_secs(29),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(tracker.tick(
            Some(false),
            t0 + Duration::from_secs(30),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(!tracker.owned);
    }

    #[test]
    fn auto_capture_keeps_running_while_clients_exist_and_resets_grace() {
        let t0 = Instant::now();
        let mut tracker = AutoCaptureTracker::default();
        tracker.launch_started(true);
        tracker.launch_finished();
        assert!(!tracker.tick(Some(false), t0, AUTO_CAPTURE_STOP_GRACE));
        assert!(!tracker.tick(
            Some(true),
            t0 + Duration::from_secs(20),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(!tracker.tick(
            Some(false),
            t0 + Duration::from_secs(25),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(!tracker.tick(
            Some(false),
            t0 + Duration::from_secs(54),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(tracker.tick(
            Some(false),
            t0 + Duration::from_secs(55),
            AUTO_CAPTURE_STOP_GRACE
        ));
    }

    #[test]
    fn auto_capture_new_launch_resets_the_empty_clients_timer() {
        let t0 = Instant::now();
        let mut tracker = AutoCaptureTracker::default();
        tracker.launch_started(true);
        tracker.launch_finished();
        assert!(!tracker.tick(Some(false), t0, AUTO_CAPTURE_STOP_GRACE));
        tracker.launch_started(false);
        tracker.launch_finished();
        assert!(!tracker.tick(
            Some(false),
            t0 + Duration::from_secs(26),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(!tracker.tick(
            Some(false),
            t0 + Duration::from_secs(55),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(tracker.tick(
            Some(false),
            t0 + Duration::from_secs(56),
            AUTO_CAPTURE_STOP_GRACE
        ));
    }

    #[test]
    fn auto_capture_does_not_stop_during_launch_or_manual_recording() {
        let t0 = Instant::now();
        let mut tracker = AutoCaptureTracker::default();
        tracker.launch_started(true);
        assert!(!tracker.tick(
            Some(false),
            t0 + Duration::from_secs(60),
            AUTO_CAPTURE_STOP_GRACE
        ));
        tracker.launch_finished();
        assert!(!tracker.tick(
            Some(false),
            t0 + Duration::from_secs(61),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(tracker.tick(
            Some(false),
            t0 + Duration::from_secs(91),
            AUTO_CAPTURE_STOP_GRACE
        ));

        let mut manual = AutoCaptureTracker::default();
        manual.launch_started(false);
        manual.launch_finished();
        assert!(!manual.tick(Some(false), t0, AUTO_CAPTURE_STOP_GRACE));
        assert!(!manual.tick(
            Some(false),
            t0 + Duration::from_secs(3600),
            AUTO_CAPTURE_STOP_GRACE
        ));
        assert!(!manual.owned);
    }
}
