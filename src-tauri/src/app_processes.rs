//! Диагностика процессов Твинофермы для настроек.
//!
//! Показывает основной процесс, временного помощника администратора и дочерние
//! процессы WebView2 (browser/GPU/renderer/utility/crashpad), их CPU, память,
//! потоки, дескрипторы и I/O. Игровые окна, GameCenter и чужие программы в
//! выборку не попадают. Снимок делается по требованию, пока панель настроек
//! открыта; в фоне ничего не опрашивается.

use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppProcessInfo {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
    /// `main`, `helper`, `webview_browser`, `webview_gpu`, `webview_renderer`,
    /// `webview_utility`, `webview_crashpad`, `webview_other`.
    pub role: String,
    /// Имя профиля WebView2 (например, основной или профиль скрытого окна).
    pub profile: Option<String>,
    /// Корневой процесс окружения: основной процесс, помощник или browser WebView2.
    pub group_pid: u32,
    pub start_time_ms: Option<u64>,
    pub cpu_percent: f64,
    pub working_set_bytes: u64,
    pub peak_working_set_bytes: u64,
    pub private_bytes: u64,
    pub pagefile_bytes: u64,
    pub threads: u32,
    pub handles: u32,
    pub io_read_bytes: u64,
    pub io_write_bytes: u64,
    pub accessible: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppProcessGroup {
    pub root_pid: u32,
    /// `main`, `helper` или `webview`.
    pub root_role: String,
    pub profile: Option<String>,
    pub process_count: usize,
    pub cpu_percent: f64,
    pub working_set_bytes: u64,
    pub private_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppProcessesSnapshot {
    pub supported: bool,
    pub sampled_at_ms: u64,
    pub process_count: usize,
    pub total_cpu_percent: f64,
    pub total_working_set_bytes: u64,
    pub total_private_bytes: u64,
    pub processes: Vec<AppProcessInfo>,
    pub groups: Vec<AppProcessGroup>,
    pub warning: Option<String>,
}

#[tauri::command]
pub fn app_processes_snapshot() -> AppProcessesSnapshot {
    imp::snapshot()
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Разбор аргумента `--name=value` из командной строки Chromium/WebView2.
/// Учитывает кавычки вокруг значения с пробелами.
pub(crate) fn command_line_arg(command_line: &str, name: &str) -> Option<String> {
    let lower = command_line.to_ascii_lowercase();
    let needle = format!("--{}=", name.to_ascii_lowercase());
    let mut from = 0usize;
    while let Some(rel) = lower[from..].find(&needle) {
        let start = from + rel;
        let boundary_ok = start == 0 || command_line.as_bytes()[start - 1].is_ascii_whitespace();
        if boundary_ok {
            let rest = &command_line[start + needle.len()..];
            if let Some(quoted) = rest.strip_prefix('"') {
                let value = quoted.split('"').next().unwrap_or("");
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            } else {
                let value = rest.split_whitespace().next().unwrap_or("");
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
        from = start + 1;
    }
    None
}

pub(crate) fn profile_label(user_data_dir: &str) -> String {
    let clean = user_data_dir.trim().trim_matches('"');
    let parts: Vec<&str> = clean
        .split(['\\', '/'])
        .filter(|part| !part.is_empty())
        .collect();
    let mut idx = parts.len().saturating_sub(1);
    // WebView2 создаёт внутри указанной папки подпапку EBWebView, поэтому берём
    // родительскую папку — именно она различает основное окно, пул и профили.
    if parts
        .get(idx)
        .is_some_and(|part| part.eq_ignore_ascii_case("EBWebView"))
        && idx > 0
    {
        idx -= 1;
    }
    let raw = parts.get(idx).copied().unwrap_or("");
    let lower = raw.to_ascii_lowercase();
    if raw.is_empty() || lower.contains("tvinoferma") {
        "основной".to_string()
    } else if lower == "anonymous-public-news" {
        "новости (фон)".to_string()
    } else if lower == "public-promo-news-viewer-v1" {
        "просмотр новости".to_string()
    } else if let Some(slot) = raw.strip_prefix("_pool_") {
        format!("пул {}", slot)
    } else if raw == "_server_status_" {
        "статус серверов".to_string()
    } else if raw == "_title_scanner_v4_" {
        "сканер марафонов".to_string()
    } else if raw == "_detail_parser_v4_" {
        "разбор марафона".to_string()
    } else if raw == "_news_reader_" {
        "чтение новости".to_string()
    } else {
        format!("профиль {}", raw)
    }
}

pub(crate) fn classify_webview_role(command_line: &str) -> &'static str {
    let command = command_line.to_lowercase();
    if command.contains("--type=renderer") {
        "webview_renderer"
    } else if command.contains("--type=gpu-process") {
        "webview_gpu"
    } else if command.contains("--type=utility") {
        "webview_utility"
    } else if command.contains("--type=crashpad-handler") {
        "webview_crashpad"
    } else if command.contains("--type=") {
        "webview_other"
    } else {
        "webview_browser"
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::ffi::c_void;
    use std::sync::Mutex;
    use std::time::Instant;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    impl FileTime {
        fn ticks(self) -> u64 {
            (u64::from(self.high) << 32) | u64::from(self.low)
        }
        fn unix_ms(self) -> u64 {
            const WINDOWS_TO_UNIX_MS: u64 = 11_644_473_600_000;
            self.ticks() / 10_000 - WINDOWS_TO_UNIX_MS
        }
    }

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    impl ProcessEntry32W {
        fn blank() -> Self {
            // SAFETY: структура из целых чисел и массива u16, нулевое значение корректно.
            unsafe { std::mem::zeroed() }
        }
    }

    #[repr(C)]
    struct ProcessMemoryCountersEx {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
        private_usage: usize,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
        #[link_name = "GetProcessTimes"]
        fn tf_get_process_times(
            process: *mut c_void,
            creation: *mut FileTime,
            exit: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn GetProcessIoCounters(process: *mut c_void, counters: *mut IoCounters) -> i32;
        fn GetProcessHandleCount(process: *mut c_void, count: *mut u32) -> i32;
        fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> *mut c_void;
        fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn QueryFullProcessImageNameW(
            process: *mut c_void,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn GetSystemTimeAsFileTime(time: *mut FileTime);
    }

    #[link(name = "psapi")]
    unsafe extern "system" {
        fn GetProcessMemoryInfo(
            process: *mut c_void,
            counters: *mut ProcessMemoryCountersEx,
            cb: u32,
        ) -> i32;
    }

    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtQueryInformationProcess(
            process: *mut c_void,
            class: u32,
            info: *mut c_void,
            len: u32,
            returned: *mut u32,
        ) -> i32;
    }

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const INVALID_HANDLE_VALUE: isize = -1;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_VM_READ: u32 = 0x0010;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const WEBVIEW_EXE: &str = "msedgewebview2.exe";

    #[derive(Clone)]
    struct ProcEntry {
        pid: u32,
        ppid: u32,
        name: String,
        threads: u32,
    }

    fn scan_processes() -> Vec<ProcEntry> {
        let mut out = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot as isize == INVALID_HANDLE_VALUE {
                return out;
            }
            let size = std::mem::size_of::<ProcessEntry32W>() as u32;
            let mut entry = ProcessEntry32W {
                dw_size: size,
                ..ProcessEntry32W::blank()
            };
            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    let len = entry
                        .sz_exe_file
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.sz_exe_file.len());
                    out.push(ProcEntry {
                        pid: entry.th32_process_id,
                        ppid: entry.th32_parent_process_id,
                        name: String::from_utf16_lossy(&entry.sz_exe_file[..len]),
                        threads: entry.cnt_threads,
                    });
                    entry.dw_size = size;
                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snapshot);
        }
        out
    }

    fn process_image_path(pid: u32) -> Option<String> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 32768];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0;
            CloseHandle(handle);
            ok.then(|| String::from_utf16_lossy(&buf[..len as usize]))
        }
    }

    fn open_process(pid: u32) -> *mut c_void {
        unsafe {
            let mut handle =
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
            if handle.is_null() {
                handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            }
            handle
        }
    }

    fn command_line(handle: *mut c_void) -> Option<String> {
        unsafe {
            let mut needed = 0u32;
            let _ = NtQueryInformationProcess(
                handle,
                PROCESS_COMMAND_LINE_INFORMATION,
                std::ptr::null_mut(),
                0,
                &mut needed,
            );
            if needed == 0 || needed > 256 * 1024 {
                return None;
            }
            // Первый вызов может вернуть STATUS_INFO_LENGTH_MISMATCH с нужным размером.
            let bytes = needed as usize;
            let mut buf = vec![0u64; bytes.div_ceil(8)];
            let mut returned = 0u32;
            let status = NtQueryInformationProcess(
                handle,
                PROCESS_COMMAND_LINE_INFORMATION,
                buf.as_mut_ptr() as *mut c_void,
                (buf.len() * 8) as u32,
                &mut returned,
            );
            if status != 0 {
                return None;
            }
            let text = std::ptr::read_unaligned(buf.as_ptr() as *const UnicodeString);
            if text.buffer.is_null() || text.length == 0 || text.length > 32768 {
                return None;
            }
            let slice = std::slice::from_raw_parts(text.buffer, text.length as usize / 2);
            Some(String::from_utf16_lossy(slice))
        }
    }

    #[derive(Clone, Copy)]
    struct CpuSample {
        start_ticks: u64,
        cpu_ticks: u64,
    }

    static CPU_SAMPLES: Mutex<Option<(Instant, HashMap<u32, CpuSample>)>> = Mutex::new(None);

    fn current_file_ticks() -> u64 {
        unsafe {
            let mut now = FileTime::default();
            GetSystemTimeAsFileTime(&mut now);
            now.ticks()
        }
    }

    fn cpu_percent(
        cpu_ticks: u64,
        creation_ticks: u64,
        prev: Option<(Instant, &CpuSample)>,
        now_instant: Instant,
        now_ticks: u64,
        cores: f64,
    ) -> f64 {
        let raw = match prev {
            Some((prev_at, sample))
                if sample.start_ticks == creation_ticks && now_instant > prev_at =>
            {
                let elapsed_ticks = now_instant.duration_since(prev_at).as_nanos() as f64 / 100.0;
                if elapsed_ticks > 0.0 {
                    cpu_ticks.saturating_sub(sample.cpu_ticks) as f64 / elapsed_ticks * 100.0
                } else {
                    0.0
                }
            }
            _ => {
                let life = now_ticks.saturating_sub(creation_ticks);
                if life > 0 {
                    cpu_ticks as f64 / life as f64 * 100.0
                } else {
                    0.0
                }
            }
        };
        let normalized = raw / cores.max(1.0);
        (normalized.clamp(0.0, 100.0) * 100.0).round() / 100.0
    }

    fn role_priority(role: &str) -> u8 {
        match role {
            "main" => 0,
            "helper" => 1,
            "webview_browser" => 2,
            "webview_gpu" => 3,
            "webview_renderer" => 4,
            "webview_utility" => 5,
            "webview_crashpad" => 6,
            _ => 7,
        }
    }

    fn collect_process(
        entry: &ProcEntry,
        role: &str,
        profile: Option<String>,
        group_pid: u32,
        now_instant: Instant,
        prev_at: Option<Instant>,
        prev: &HashMap<u32, CpuSample>,
        now_ticks: u64,
        cores: f64,
    ) -> (AppProcessInfo, Option<CpuSample>) {
        let handle = open_process(entry.pid);
        let mut accessible = false;
        let mut creation_ticks = 0u64;
        let mut start_time_ms = None;
        let mut cpu_ticks = 0u64;
        let mut working_set_bytes = 0u64;
        let mut peak_working_set_bytes = 0u64;
        let mut private_bytes = 0u64;
        let mut pagefile_bytes = 0u64;
        let mut handles = 0u32;
        let mut io_read_bytes = 0u64;
        let mut io_write_bytes = 0u64;
        if !handle.is_null() {
            unsafe {
                let mut creation = FileTime::default();
                let mut exit = FileTime::default();
                let mut kernel = FileTime::default();
                let mut user = FileTime::default();
                if tf_get_process_times(handle, &mut creation, &mut exit, &mut kernel, &mut user)
                    != 0
                {
                    accessible = true;
                    creation_ticks = creation.ticks();
                    start_time_ms = (creation_ticks > 0).then(|| creation.unix_ms());
                    cpu_ticks = kernel.ticks().saturating_add(user.ticks());
                }
                let mut memory = ProcessMemoryCountersEx {
                    cb: std::mem::size_of::<ProcessMemoryCountersEx>() as u32,
                    page_fault_count: 0,
                    peak_working_set_size: 0,
                    working_set_size: 0,
                    quota_peak_paged_pool_usage: 0,
                    quota_paged_pool_usage: 0,
                    quota_peak_non_paged_pool_usage: 0,
                    quota_non_paged_pool_usage: 0,
                    pagefile_usage: 0,
                    peak_pagefile_usage: 0,
                    private_usage: 0,
                };
                if GetProcessMemoryInfo(
                    handle,
                    &mut memory,
                    std::mem::size_of::<ProcessMemoryCountersEx>() as u32,
                ) != 0
                {
                    working_set_bytes = memory.working_set_size as u64;
                    peak_working_set_bytes = memory.peak_working_set_size as u64;
                    private_bytes = memory.private_usage as u64;
                    pagefile_bytes = memory.pagefile_usage as u64;
                }
                let mut io = IoCounters::default();
                if GetProcessIoCounters(handle, &mut io) != 0 {
                    io_read_bytes = io.read_transfer_count;
                    io_write_bytes = io.write_transfer_count;
                }
                let mut handle_count = 0u32;
                if GetProcessHandleCount(handle, &mut handle_count) != 0 {
                    handles = handle_count;
                }
            }
            unsafe {
                CloseHandle(handle);
            }
        }
        let percent = if accessible {
            cpu_percent(
                cpu_ticks,
                creation_ticks,
                prev_at.zip(prev.get(&entry.pid)),
                now_instant,
                now_ticks,
                cores,
            )
        } else {
            0.0
        };
        let sample = accessible.then_some(CpuSample {
            start_ticks: creation_ticks,
            cpu_ticks,
        });
        (
            AppProcessInfo {
                pid: entry.pid,
                parent_pid: entry.ppid,
                name: entry.name.clone(),
                role: role.to_string(),
                profile,
                group_pid,
                start_time_ms,
                cpu_percent: percent,
                working_set_bytes,
                peak_working_set_bytes,
                private_bytes,
                pagefile_bytes,
                threads: entry.threads,
                handles,
                io_read_bytes,
                io_write_bytes,
                accessible,
            },
            sample,
        )
    }

    pub fn snapshot() -> AppProcessesSnapshot {
        let entries = scan_processes();
        let by_pid: HashMap<u32, ProcEntry> = entries.iter().cloned().map(|e| (e.pid, e)).collect();
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for entry in &entries {
            children.entry(entry.ppid).or_default().push(entry.pid);
        }
        let current_pid = std::process::id();
        let current_exe = std::env::current_exe().ok();
        let current_exe_string = current_exe
            .as_ref()
            .map(|p| p.to_string_lossy().to_ascii_lowercase());
        let current_name = current_exe
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_else(|| "tvinoferma.exe".to_string());

        // Основной процесс → только собственные дочерние WebView2 и помощник.
        // GameCenter и игровые клиенты, которые тоже могут быть дочерними, сюда не попадают.
        let mut selected = HashSet::new();
        let mut queue = VecDeque::new();
        selected.insert(current_pid);
        queue.push_back(current_pid);
        while let Some(pid) = queue.pop_front() {
            let Some(kids) = children.get(&pid) else {
                continue;
            };
            for &kid in kids {
                let Some(entry) = by_pid.get(&kid) else {
                    continue;
                };
                let name = entry.name.to_ascii_lowercase();
                if name == WEBVIEW_EXE || name == current_name {
                    if selected.insert(kid) {
                        queue.push_back(kid);
                    }
                }
            }
        }
        // Помощник UAC запускается оболочкой Windows и может не быть дочерним процессом
        // приложения; находим его по тому же пути к exe.
        if let Some(exe) = &current_exe_string {
            for entry in &entries {
                if selected.contains(&entry.pid) || !entry.name.eq_ignore_ascii_case(&current_name)
                {
                    continue;
                }
                if process_image_path(entry.pid)
                    .map(|path| path.to_ascii_lowercase() == *exe)
                    .unwrap_or(false)
                {
                    selected.insert(entry.pid);
                }
            }
        }

        let now_instant = Instant::now();
        let now_ticks = current_file_ticks();
        let cores = std::thread::available_parallelism()
            .map(|n| n.get() as f64)
            .unwrap_or(1.0);
        let (prev_at, prev) = {
            let guard = CPU_SAMPLES.lock().unwrap_or_else(|p| p.into_inner());
            match guard.as_ref() {
                Some((at, map)) => (Some(*at), map.clone()),
                None => (None, HashMap::new()),
            }
        };
        let mut next_samples = HashMap::new();
        let mut roles: HashMap<u32, (&'static str, Option<String>)> = HashMap::new();
        for pid in &selected {
            let Some(entry) = by_pid.get(pid) else {
                continue;
            };
            let name_lower = entry.name.to_ascii_lowercase();
            let role = if *pid == current_pid {
                ("main", None)
            } else if name_lower == current_name {
                ("helper", None)
            } else if name_lower == WEBVIEW_EXE {
                // Роль WebView2 и профиль определяем за один проход по командной строке.
                let handle = open_process(*pid);
                if handle.is_null() {
                    ("webview_other", None)
                } else {
                    let cmd = command_line(handle);
                    unsafe {
                        CloseHandle(handle);
                    }
                    let cmd = cmd.as_deref().unwrap_or("");
                    let profile =
                        command_line_arg(cmd, "user-data-dir").map(|dir| profile_label(&dir));
                    (classify_webview_role(cmd), profile)
                }
            } else {
                continue;
            };
            roles.insert(*pid, role);
        }
        let group_root = |pid: u32| -> u32 {
            let mut current = pid;
            for _ in 0..16 {
                let parent = by_pid.get(&current).map(|entry| entry.ppid).unwrap_or(0);
                let parent_is_webview = roles
                    .get(&parent)
                    .is_some_and(|(role, _)| role.starts_with("webview_"));
                if !parent_is_webview {
                    break;
                }
                current = parent;
            }
            current
        };
        let mut processes = Vec::new();
        for pid in &selected {
            let Some(entry) = by_pid.get(pid) else {
                continue;
            };
            let Some((role, profile)) = roles.get(pid) else {
                continue;
            };
            let (info, sample) = collect_process(
                entry,
                role,
                profile.clone(),
                group_root(*pid),
                now_instant,
                prev_at,
                &prev,
                now_ticks,
                cores,
            );
            if let Some(sample) = sample {
                next_samples.insert(info.pid, sample);
            }
            processes.push(info);
        }
        processes.sort_by_key(|p| (role_priority(&p.role), p.pid));
        let mut group_map: HashMap<u32, Vec<&AppProcessInfo>> = HashMap::new();
        for process in &processes {
            group_map
                .entry(process.group_pid)
                .or_default()
                .push(process);
        }
        let mut groups: Vec<AppProcessGroup> = group_map
            .into_iter()
            .map(|(root_pid, list)| {
                let root_role = if root_pid == current_pid {
                    "main".to_string()
                } else if roles
                    .get(&root_pid)
                    .is_some_and(|(role, _)| *role == "helper")
                {
                    "helper".to_string()
                } else {
                    "webview".to_string()
                };
                let profile = roles
                    .get(&root_pid)
                    .and_then(|(_, profile)| profile.clone())
                    .or_else(|| list.iter().find_map(|p| p.profile.clone()));
                let cpu_percent =
                    ((list.iter().map(|p| p.cpu_percent).sum::<f64>()) * 100.0).round() / 100.0;
                AppProcessGroup {
                    root_pid,
                    root_role,
                    profile,
                    process_count: list.len(),
                    cpu_percent,
                    working_set_bytes: list.iter().map(|p| p.working_set_bytes).sum(),
                    private_bytes: list.iter().map(|p| p.private_bytes).sum(),
                }
            })
            .collect();
        groups.sort_by(|a, b| {
            let order = |role: &str| match role {
                "main" => 0,
                "webview" => 1,
                _ => 2,
            };
            order(&a.root_role)
                .cmp(&order(&b.root_role))
                .then_with(|| b.private_bytes.cmp(&a.private_bytes))
                .then_with(|| a.root_pid.cmp(&b.root_pid))
        });
        let total_cpu_percent =
            ((processes.iter().map(|p| p.cpu_percent).sum::<f64>()) * 100.0).round() / 100.0;
        let total_working_set_bytes = processes.iter().map(|p| p.working_set_bytes).sum();
        let total_private_bytes = processes.iter().map(|p| p.private_bytes).sum();
        let inaccessible_important = processes
            .iter()
            .any(|p| !p.accessible && p.role != "helper");
        if let Ok(mut guard) = CPU_SAMPLES.lock() {
            *guard = Some((now_instant, next_samples));
        }
        AppProcessesSnapshot {
            supported: true,
            sampled_at_ms: now_ms(),
            process_count: processes.len(),
            total_cpu_percent,
            total_working_set_bytes,
            total_private_bytes,
            processes,
            groups,
            warning: inaccessible_important.then(|| {
                "Часть данных процессов недоступна: возможно, они запущены от имени администратора."
                    .to_string()
            }),
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub fn snapshot() -> AppProcessesSnapshot {
        AppProcessesSnapshot {
            supported: false,
            sampled_at_ms: now_ms(),
            process_count: 0,
            total_cpu_percent: 0.0,
            total_working_set_bytes: 0,
            total_private_bytes: 0,
            processes: Vec::new(),
            groups: Vec::new(),
            warning: Some("Диагностика процессов доступна только в Windows.".to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_webview_arguments_and_profile() {
        let cmd = r#""C:\Program Files\App\msedgewebview2.exe" --type=renderer --user-data-dir="C:\Users\Me\AppData\Local\com.tvinoferma.desktop\EBWebView" --embedded-browser-webview=1"#;
        assert_eq!(command_line_arg(cmd, "type").as_deref(), Some("renderer"));
        let dir = command_line_arg(cmd, "user-data-dir").unwrap();
        assert_eq!(
            dir,
            r"C:\Users\Me\AppData\Local\com.tvinoferma.desktop\EBWebView"
        );
        assert_eq!(profile_label(&dir), "основной");
        assert_eq!(profile_label(r"C:\x\_pool_2"), "пул 2");
        assert_eq!(
            profile_label(r"C:\Users\Me\AppData\Roaming\pw-sync-profiles\_pool_2\EBWebView"),
            "пул 2"
        );
        assert_eq!(
            profile_label(r"C:\Users\Me\AppData\Local\pw-sync-profiles\abc123\EBWebView"),
            "профиль abc123"
        );
        assert_eq!(
            profile_label(r"C:\Users\Me\AppData\Local\cache\anonymous-public-news\EBWebView"),
            "новости (фон)"
        );
        assert_eq!(
            profile_label(r"C:\Users\Me\AppData\Local\cache\public-promo-news-viewer-v1\EBWebView"),
            "просмотр новости"
        );
        assert_eq!(
            profile_label(
                r"C:\Users\Me\AppData\Roaming\pw-sync-profiles\_server_status_\EBWebView"
            ),
            "статус серверов"
        );
    }

    #[test]
    fn classifies_webview_roles() {
        assert_eq!(
            classify_webview_role("msedgewebview2.exe --type=gpu-process"),
            "webview_gpu"
        );
        assert_eq!(
            classify_webview_role("msedgewebview2.exe --type=renderer"),
            "webview_renderer"
        );
        assert_eq!(
            classify_webview_role("msedgewebview2.exe --type=utility --utility-sub-type=network"),
            "webview_utility"
        );
        assert_eq!(
            classify_webview_role("msedgewebview2.exe --type=crashpad-handler"),
            "webview_crashpad"
        );
        assert_eq!(
            classify_webview_role("msedgewebview2.exe --embedded-browser-webview=1"),
            "webview_browser"
        );
    }

    #[cfg(windows)]
    #[test]
    fn snapshot_contains_current_process_as_main() {
        let snap = app_processes_snapshot();
        assert!(snap.supported);
        assert!(snap.process_count >= 1);
        let main = snap
            .processes
            .iter()
            .find(|p| p.pid == std::process::id())
            .expect("текущий процесс должен быть в снимке");
        assert_eq!(main.role, "main");
        assert_eq!(main.group_pid, main.pid);
        assert!(main.accessible);
        let main_group = snap
            .groups
            .iter()
            .find(|group| group.root_pid == main.pid)
            .expect("группа основного процесса должна быть в снимке");
        assert_eq!(main_group.root_role, "main");
        assert!(main_group.process_count >= 1);
    }
}
