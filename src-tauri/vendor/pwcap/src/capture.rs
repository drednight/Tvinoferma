//! Живой захват средствами самой Windows: raw-сокет + SIO_RCVALL.
//!
//! * не нужен Npcap/WinPcap и вообще никакой драйвер;
//! * нужны права администратора;
//! * видит IPv4-пакеты, проходящие через выбранный локальный адрес (входящие и исходящие);
//! * кадры приходят без Ethernet-заголовка (linktype RAW).
//!
//! Winsock вызывается напрямую через FFI (ws2_32), внешние crates не нужны.
use std::net::{IpAddr, UdpSocket};
use std::sync::atomic::AtomicBool;
/// Состояние правила брандмауэра: None — ещё не проверяли.
#[cfg(windows)]
static FIREWALL_STATE: std::sync::Mutex<Option<(std::time::Instant, Firewall)>> =
    std::sync::Mutex::new(None);

/// Последнее известное состояние правила.
#[cfg(windows)]
fn firewall_state() -> Firewall {
    match FIREWALL_STATE.lock() {
        Ok(g) => g
            .as_ref()
            .map(|(_, st)| st.clone())
            .unwrap_or(Firewall::Unknown),
        Err(_) => Firewall::Unknown,
    }
}

/// Запомнить состояние правила.
#[cfg(windows)]
fn set_firewall_state(st: Firewall) {
    if let Ok(mut g) = FIREWALL_STATE.lock() {
        *g = Some((std::time::Instant::now(), st));
    }
}

/// Имя правила в брандмауэре Windows.
///
/// Имя одно и то же здесь и в командах, которые PWtool печатает для
/// ручного создания правила, — иначе правило создалось бы с другим
/// именем, и программа его не нашла бы.
pub const FIREWALL_RULE_NAME: &str = "PWtool live capture";

/// Состояние правила брандмауэра: без входящего правила raw-сокет видит
/// только исходящие кадры, и рукопожатие поймать нельзя.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Firewall {
    /// Ещё не проверяли: правило создастся при первом захвате.
    Unknown,
    /// Правило есть и разрешает входящие пакеты этой программе.
    Ready,
    /// Нет прав администратора: правило создать нельзя.
    NotAdmin,
    /// Не получилось: в сообщении — причина.
    Failed(String),
}

impl Firewall {
    /// Готово ли правило.
    pub fn ready(&self) -> bool {
        matches!(self, Firewall::Ready)
    }

    /// Короткая подпись для интерфейса.
    pub fn short(&self) -> &'static str {
        match self {
            Firewall::Unknown => "правило создастся при захвате",
            Firewall::Ready => "правило есть",
            Firewall::NotAdmin => "нужны права администратора",
            Firewall::Failed(_) => "правило не создано",
        }
    }

    /// Что сказать человеку и что сделать.
    pub fn hint(&self) -> String {
        match self {
            Firewall::Unknown => "правило создаётся автоматически при первом захвате".to_string(),
            Firewall::Ready => "правило есть — входящие кадры доходят".to_string(),
            Firewall::NotAdmin => {
                "нет прав администратора: запустите PWtool от имени администратора".to_string()
            }
            Firewall::Failed(e) => format!("не удалось создать правило: {}", e),
        }
    }
}

/// Выставляется обработчиком Ctrl+C.
pub static STOP: AtomicBool = AtomicBool::new(false);

/// TCP-порт игрового сервера Perfect World.
///
/// Raw-сокет с `SIO_RCVALL` отдаёт **весь** IPv4-трафик адаптера: браузер,
/// Discord, обновления, облака. Без фильтра запись за день вырастает до
/// гигабайт и почти целиком состоит из посторонних данных. Для расшифровки
/// нужен только TCP-поток игры, он всегда идёт через этот порт.
pub const GAME_PORT: u16 = 29000;

/// Относится ли сырой IPv4-пакет (linktype RAW, без Ethernet-заголовка)
/// к TCP-потоку игры. Всё остальное записывать не нужно.
pub fn is_game_packet(pkt: &[u8]) -> bool {
    matches!(tcp_ports(pkt), Some((sp, dp)) if sp == GAME_PORT || dp == GAME_PORT)
}

/// Относится ли сырой IPv4-пакет к TCP-потоку игры и несёт ли он полезные
/// данные. Чистые ACK без полезной нагрузки и управляющих флагов не нужны
/// ни расшифровке, ни pcap: они только раздувают запись.
pub fn is_useful_game_packet(pkt: &[u8]) -> bool {
    if !is_game_packet(pkt) || pkt.len() < 40 {
        return false;
    }
    let ihl = ((pkt[0] & 0x0f) as usize) * 4;
    if ihl < 20 || pkt.len() < ihl + 20 {
        return false;
    }
    let thl = ((pkt[ihl + 12] >> 4) as usize) * 4;
    if thl < 20 || pkt.len() < ihl + thl {
        return false;
    }
    let total = u16::from_be_bytes([pkt[2], pkt[3]]) as usize;
    let end = if total > 0 && total <= pkt.len() {
        total
    } else {
        pkt.len()
    };
    let payload_len = end.saturating_sub(ihl + thl);
    let flags = pkt[ihl + 13];
    payload_len > 0 || flags & 0x07 != 0
}

/// Порты TCP-пакета. `None` — это не IPv4/TCP или пакет обрезан.
fn tcp_ports(pkt: &[u8]) -> Option<(u16, u16)> {
    if pkt.len() < 20 || pkt[0] >> 4 != 4 {
        return None;
    }
    let ihl = ((pkt[0] & 0x0f) as usize) * 4;
    if ihl < 20 || pkt.len() < ihl + 4 {
        return None;
    }
    // Ненулевое смещение — не первый фрагмент: TCP-заголовка и портов в нём нет.
    let frag = u16::from_be_bytes([pkt[6], pkt[7]]);
    if frag & 0x1fff != 0 {
        return None;
    }
    if pkt[9] != 6 {
        // Не TCP (UDP, ICMP, служебные протоколы).
        return None;
    }
    let sport = u16::from_be_bytes([pkt[ihl], pkt[ihl + 1]]);
    let dport = u16::from_be_bytes([pkt[ihl + 2], pkt[ihl + 3]]);
    Some((sport, dport))
}

/// Адрес интерфейса, через который идёт трафик наружу (пакеты не отправляются).
pub fn default_route_ip() -> Option<[u8; 4]> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("8.8.8.8:9").ok()?;
    match s.local_addr().ok()?.ip() {
        IpAddr::V4(v) => Some(v.octets()),
        _ => None,
    }
}

/// Сведения о сетевых интерфейсах для предупреждений о режиме захвата.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NetworkOverview {
    /// Адрес основного маршрута (если его удалось определить).
    pub main_route_ip: Option<[u8; 4]>,
    /// Сколько активных интерфейсов имеют рабочий IPv4-адрес.
    pub active_interface_count: usize,
    /// Имена/описания активных VPN/TAP-адаптеров.
    pub vpn_adapters: Vec<String>,
    /// Основной маршрут проходит через VPN/TAP-адаптер.
    pub main_is_vpn: bool,
}

/// Краткая сводка по активным IPv4-интерфейсам и VPN/TAP-адаптерам.
pub fn network_overview() -> NetworkOverview {
    let main_route_ip = default_route_ip();
    let (active_interface_count, vpn_adapters, main_is_vpn) = imp::adapter_info(main_route_ip);
    NetworkOverview {
        main_route_ip,
        active_interface_count,
        vpn_adapters,
        main_is_vpn,
    }
}

#[cfg(windows)]
mod imp {
    use super::{Firewall, STOP};
    use std::os::raw::{c_char, c_int, c_void};
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::sync::atomic::Ordering;

    #[repr(C)]
    struct SockAddrIn {
        family: u16,
        port: u16,
        addr: [u8; 4],
        zero: [u8; 8],
    }

    #[repr(C)]
    struct Hostent {
        h_name: *mut c_char,
        h_aliases: *mut *mut c_char,
        h_addrtype: i16,
        h_length: i16,
        h_addr_list: *mut *mut c_char,
    }

    #[link(name = "ws2_32")]
    extern "system" {
        fn WSAStartup(version: u16, data: *mut c_void) -> c_int;
        fn WSACleanup() -> c_int;
        fn WSAGetLastError() -> c_int;
        fn gethostname(name: *mut c_char, namelen: c_int) -> c_int;
        fn gethostbyname(name: *const c_char) -> *mut Hostent;
        fn socket(af: c_int, kind: c_int, proto: c_int) -> usize;
        fn bind(s: usize, name: *const SockAddrIn, namelen: c_int) -> c_int;
        fn setsockopt(s: usize, level: c_int, name: c_int, val: *const c_char, len: c_int)
            -> c_int;
        fn WSAIoctl(
            s: usize,
            code: u32,
            inbuf: *mut c_void,
            insz: u32,
            outbuf: *mut c_void,
            outsz: u32,
            bytes: *mut u32,
            overlapped: *mut c_void,
            completion: *mut c_void,
        ) -> c_int;
        fn recv(s: usize, buf: *mut c_char, len: c_int, flags: c_int) -> c_int;
        fn closesocket(s: usize) -> c_int;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(
            handler: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
        fn SetConsoleOutputCP(cp: u32) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn IsUserAnAdmin() -> i32;
    }

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetAdaptersAddresses(
            family: u32,
            flags: u32,
            reserved: *mut c_void,
            addresses: *mut IpAdapterAddresses,
            size: *mut u32,
        ) -> u32;
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct SocketAddress {
        sockaddr: *const SockAddrIn,
        length: c_int,
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct IpAdapterUnicastAddress {
        length: u32,
        flags: u32,
        next: *mut IpAdapterUnicastAddress,
        address: SocketAddress,
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct IpAdapterAddresses {
        length: u32,
        if_index: u32,
        next: *mut IpAdapterAddresses,
        adapter_name: *mut c_char,
        first_unicast_address: *mut IpAdapterUnicastAddress,
        first_anycast_address: *mut c_void,
        first_multicast_address: *mut c_void,
        first_dns_server_address: *mut c_void,
        dns_suffix: *mut u16,
        description: *mut u16,
        friendly_name: *mut u16,
        physical_address: [u8; 8],
        physical_address_length: u32,
        flags: u32,
        mtu: u32,
        if_type: u32,
        oper_status: u32,
    }

    const AF_INET: c_int = 2;
    const SOCK_RAW: c_int = 3;
    const IPPROTO_IP: c_int = 0;
    const IP_HDRINCL: c_int = 2;
    const SOL_SOCKET: c_int = 0xffff;
    const SO_RCVTIMEO: c_int = 0x1006;
    const SIO_RCVALL: u32 = 0x9800_0001;

    const WSAETIMEDOUT: c_int = 10060;
    const WSAEMSGSIZE: c_int = 10040;
    const WSAEWOULDBLOCK: c_int = 10035;

    unsafe extern "system" fn ctrl_handler(_kind: u32) -> i32 {
        STOP.store(true, Ordering::SeqCst);
        1
    }

    /// UTF-8 в консоли и перехват Ctrl+C.
    pub fn init_console() {
        unsafe {
            SetConsoleOutputCP(65001);
            SetConsoleCtrlHandler(Some(ctrl_handler), 1);
        }
    }

    pub fn is_admin() -> bool {
        unsafe { IsUserAnAdmin() != 0 }
    }

    /// Без входящего правила Windows Firewall raw-сокет видит только исходящие
    /// кадры (рукопожатие не ловится). Правило добавляется от имени
    /// администратора и привязано к текущему файлу программы: если exe
    /// переехал, правило пересоздаётся.
    ///
    /// Проверка идёт через PowerShell и занимает заметное время, поэтому
    /// результат запоминается: интерфейс спрашивает про правило на каждом
    /// кадре, а запускать PowerShell каждый раз нельзя.
    pub fn ensure_firewall_rule() -> bool {
        matches!(refresh_firewall_rule(), Firewall::Ready)
    }

    /// Состояние правила без запуска PowerShell: последнее известное.
    pub fn firewall_rule() -> Firewall {
        super::firewall_state()
    }

    /// Проверить (и создать) правило заново, не беря кэш.
    pub fn refresh_firewall_rule() -> Firewall {
        let st = firewall_rule_now();
        super::set_firewall_state(st.clone());
        st
    }

    /// Настоящая проверка: права, наличие правила, его привязка к exe.
    fn firewall_rule_now() -> Firewall {
        if !is_admin() {
            return Firewall::NotAdmin;
        }
        let exe = match std::env::current_exe() {
            Ok(p) => p.to_string_lossy().into_owned(),
            Err(e) => {
                return Firewall::Failed(format!("не удалось узнать путь к программе: {}", e))
            }
        };
        let name = super::FIREWALL_RULE_NAME;
        // Один вызов PowerShell: и проверяем правило, и создаём, если его нет
        // или оно осталось от другой копии программы.
        //
        // Скрипт написан построчно (через `;`), потому что `-Command`
        // принимает одну строку. Кавычки внутри скрипта — одинарные:
        // подстановка путей в двойных кавычках PowerShell испортила бы
        // обратные слэши.
        let ps = format!(
            "$ErrorActionPreference='Stop'; \
             $n='{name}'; $e='{exe}'; \
             $r = Get-NetFirewallRule -DisplayName $n -ErrorAction SilentlyContinue | \
             Select-Object -First 1; \
             if ($r) {{ \
             $p = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $r | \
             Select-Object -First 1 -ExpandProperty Program; \
             if ($p -and ($p -ne $e)) {{ \
             Remove-NetFirewallRule -DisplayName $n -ErrorAction SilentlyContinue; $r = $null }} \
             elseif (($r.Enabled -eq 'False') -or ($r.Action -ne 'Allow')) {{ \
             Set-NetFirewallRule -DisplayName $n -Enabled True -Action Allow | Out-Null }} }}; \
             if (-not $r) {{ \
             New-NetFirewallRule -DisplayName $n -Direction Inbound -Action Allow \
             -Program $e -Enabled True -Profile Any | Out-Null }}; \
             if (Get-NetFirewallRule -DisplayName $n -ErrorAction SilentlyContinue) {{ 'PWTOOL_OK' }} \
             else {{ 'PWTOOL_NO' }}",
            name = name,
            exe = exe.replace('\'', "''")
        );
        match run_powershell(&ps) {
            Ok(out) if out.contains("PWTOOL_OK") => Firewall::Ready,
            Ok(out) => Firewall::Failed(format!(
                "правило «{}» не появилось (PowerShell: {})",
                name,
                out.trim()
            )),
            Err(e) => Firewall::Failed(e),
        }
    }

    /// Выполнить команду PowerShell и вернуть её вывод.
    fn run_powershell(cmd: &str) -> Result<String, String> {
        let mut p = Command::new("powershell.exe");
        // GUI-приложение не должно отдавать консоль дочернему powershell.
        p.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        p.args(["-NoProfile", "-NonInteractive", "-Command", cmd]);
        let out = p
            .output()
            .map_err(|e| format!("не удалось запустить PowerShell: {}", e))?;
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                format!("PowerShell вернул код {}", out.status.code().unwrap_or(-1))
            } else {
                err
            });
        }
        Ok(text)
    }

    unsafe fn wide_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
            if len > 2048 {
                break;
            }
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }

    pub(crate) fn looks_like_vpn(text: &str) -> bool {
        let text = text.to_lowercase();
        const MARKERS: &[&str] = &[
            "vpn",
            "tap-",
            "tap windows",
            "tap0901",
            "wintun",
            "wireguard",
            "openvpn",
            "tailscale",
            "zerotier",
            "hamachi",
            "radmin",
            "anyconnect",
            "globalprotect",
            "fortissl",
            "nordlynx",
            "proton",
            "outline",
            "softether",
            "amnezia",
            "shadowsocks",
            "v2ray",
            "tunnel",
        ];
        MARKERS.iter().any(|marker| text.contains(marker))
    }

    /// Активные интерфейсы и VPN/TAP-адаптеры. Используется только для
    /// предупреждений в интерфейсе, поэтому ошибки перечисления не критичны.
    pub fn adapter_info(main_ip: Option<[u8; 4]>) -> (usize, Vec<String>, bool) {
        const ERROR_BUFFER_OVERFLOW: u32 = 111;
        const NO_ERROR: u32 = 0;
        const GAA_FLAG_SKIP_ANYCAST: u32 = 0x0002;
        const GAA_FLAG_SKIP_MULTICAST: u32 = 0x0004;
        const GAA_FLAG_SKIP_DNS_SERVER: u32 = 0x0008;
        const IF_OPER_STATUS_UP: u32 = 1;
        const IF_TYPE_SOFTWARE_LOOPBACK: u32 = 24;
        const IF_TYPE_PPP: u32 = 23;
        const IF_TYPE_TUNNEL: u32 = 131;

        let mut active = 0usize;
        let mut vpn_names: Vec<String> = Vec::new();
        let mut main_is_vpn = false;
        unsafe {
            let mut size = 16 * 1024u32;
            let mut buf: Vec<u64>;
            loop {
                // Выравнивание под структуры Windows API, а не под u8.
                buf = vec![0u64; ((size as usize) + 7) / 8];
                let ret = GetAdaptersAddresses(
                    2,
                    GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER,
                    std::ptr::null_mut(),
                    buf.as_mut_ptr() as *mut IpAdapterAddresses,
                    &mut size,
                );
                if ret == NO_ERROR {
                    break;
                }
                if ret == ERROR_BUFFER_OVERFLOW && size > 0 && (size as usize) <= 4 * 1024 * 1024 {
                    continue;
                }
                return (active, vpn_names, main_is_vpn);
            }
            let mut ptr = buf.as_ptr() as *const IpAdapterAddresses;
            while !ptr.is_null() {
                let adapter = std::ptr::read_unaligned(ptr);
                if adapter.length < 8 {
                    break;
                }
                if adapter.oper_status == IF_OPER_STATUS_UP
                    && adapter.if_type != IF_TYPE_SOFTWARE_LOOPBACK
                {
                    let mut ips: Vec<[u8; 4]> = Vec::new();
                    let mut unicast = adapter.first_unicast_address;
                    while !unicast.is_null() {
                        let item = std::ptr::read_unaligned(unicast);
                        if !item.address.sockaddr.is_null()
                            && item.address.length >= std::mem::size_of::<SockAddrIn>() as c_int
                        {
                            let sa = std::ptr::read_unaligned(item.address.sockaddr);
                            if sa.family == AF_INET as u16 {
                                let ip = sa.addr;
                                let loopback = ip[0] == 127;
                                let apipa = ip[0] == 169 && ip[1] == 254;
                                if ip != [0, 0, 0, 0] && !loopback && !apipa {
                                    ips.push(ip);
                                }
                            }
                        }
                        unicast = item.next;
                    }
                    if !ips.is_empty() {
                        active += 1;
                        let description = wide_string(adapter.description);
                        let friendly = wide_string(adapter.friendly_name);
                        let label = if friendly.trim().is_empty() {
                            description.clone()
                        } else {
                            friendly
                        };
                        let label = label.trim().to_string();
                        let is_vpn = adapter.if_type == IF_TYPE_PPP
                            || adapter.if_type == IF_TYPE_TUNNEL
                            || looks_like_vpn(&format!("{} {}", label, description));
                        if is_vpn {
                            let shown = if label.is_empty() {
                                "VPN/TAP".to_string()
                            } else {
                                label
                            };
                            if !vpn_names.iter().any(|name| name == &shown) {
                                vpn_names.push(shown);
                            }
                            if let Some(main) = main_ip {
                                if ips.contains(&main) {
                                    main_is_vpn = true;
                                }
                            }
                        }
                    }
                }
                ptr = adapter.next;
            }
        }
        vpn_names.sort();
        (active, vpn_names, main_is_vpn)
    }

    /// Все локальные IPv4-адреса (для `SIO_RCVALL` нужен конкретный адрес, НЕ 0.0.0.0).
    pub fn local_ipv4s() -> Vec<[u8; 4]> {
        let mut out = Vec::new();
        unsafe {
            let mut wsa = [0u8; 512];
            WSAStartup(0x0202, wsa.as_mut_ptr() as *mut c_void);
            let mut name = [0i8; 256];
            if gethostname(name.as_mut_ptr(), 256) != 0 {
                WSACleanup();
                return out;
            }
            let h = gethostbyname(name.as_ptr());
            if !h.is_null() && !(*h).h_addr_list.is_null() && (*h).h_length == 4 {
                let mut p = (*h).h_addr_list;
                while !(*p).is_null() {
                    let a = *p;
                    out.push([*a as u8, *a.add(1) as u8, *a.add(2) as u8, *a.add(3) as u8]);
                    p = p.add(1);
                }
            }
            WSACleanup();
        }
        if out.is_empty() {
            if let Some(ip) = super::default_route_ip() {
                out.push(ip);
            }
        }
        out
    }

    pub struct RawCapture {
        sock: usize,
    }

    fn rcvall(sock: usize, on: u32) -> c_int {
        let mut inp: u32 = on;
        let mut got: u32 = 0;
        unsafe {
            WSAIoctl(
                sock,
                SIO_RCVALL,
                &mut inp as *mut u32 as *mut c_void,
                4,
                std::ptr::null_mut(),
                0,
                &mut got as *mut u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        }
    }

    impl RawCapture {
        pub fn open(ip: [u8; 4]) -> Result<RawCapture, String> {
            if !is_admin() {
                return Err(
                    "нужны права администратора (запустите консоль «От имени администратора»)"
                        .to_string(),
                );
            }
            // Правило создаётся один раз перед открытием сокетов
            // (refresh_firewall_rule). Здесь смотрим только кэш, чтобы
            // не запускать PowerShell на каждый адаптер.
            let _ = firewall_rule();
            unsafe {
                let mut wsa = [0u8; 512]; // с запасом под WSADATA
                let r = WSAStartup(0x0202, wsa.as_mut_ptr() as *mut c_void);
                if r != 0 {
                    return Err(format!("WSAStartup: код {}", r));
                }
                let s = socket(AF_INET, SOCK_RAW, IPPROTO_IP);
                if s == usize::MAX {
                    let e = WSAGetLastError();
                    WSACleanup();
                    return Err(format!("socket: код {}", e));
                }
                let addr = SockAddrIn {
                    family: AF_INET as u16,
                    port: 0,
                    addr: ip,
                    zero: [0u8; 8],
                };
                if bind(
                    s,
                    &addr as *const SockAddrIn,
                    std::mem::size_of::<SockAddrIn>() as c_int,
                ) != 0
                {
                    let e = WSAGetLastError();
                    closesocket(s);
                    WSACleanup();
                    return Err(format!("bind: код {}", e));
                }
                let one: c_int = 1;
                setsockopt(
                    s,
                    IPPROTO_IP,
                    IP_HDRINCL,
                    &one as *const c_int as *const c_char,
                    4,
                );
                let to: u32 = 100; // мс: короткий таймаут сбрасывает пачку и проверяет Ctrl+C
                setsockopt(
                    s,
                    SOL_SOCKET,
                    SO_RCVTIMEO,
                    &to as *const u32 as *const c_char,
                    4,
                );
                if rcvall(s, 1) != 0 {
                    let e = WSAGetLastError();
                    closesocket(s);
                    WSACleanup();
                    return Err(format!("WSAIoctl(SIO_RCVALL): код {}", e));
                }
                Ok(RawCapture { sock: s })
            }
        }

        /// Принять один IP-пакет. Ok(None) - таймаут (проверьте STOP и вызовите снова).
        pub fn recv(&mut self, buf: &mut [u8]) -> Result<Option<usize>, String> {
            unsafe {
                let n = recv(
                    self.sock,
                    buf.as_mut_ptr() as *mut c_char,
                    buf.len() as c_int,
                    0,
                );
                if n > 0 {
                    return Ok(Some(n as usize));
                }
                if n == 0 {
                    return Ok(None);
                }
                let e = WSAGetLastError();
                if e == WSAETIMEDOUT || e == WSAEWOULDBLOCK {
                    return Ok(None);
                }
                if e == WSAEMSGSIZE {
                    // пакет больше буфера: часть пришла, не падаем
                    return Ok(Some(buf.len()));
                }
                Err(format!("recv: код {}", e))
            }
        }
    }

    impl Drop for RawCapture {
        fn drop(&mut self) {
            rcvall(self.sock, 0);
            unsafe {
                closesocket(self.sock);
                WSACleanup();
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn init_console() {}

    pub fn is_admin() -> bool {
        false
    }

    pub fn ensure_firewall_rule() -> bool {
        true
    }

    pub fn firewall_rule() -> super::Firewall {
        super::Firewall::Ready
    }

    pub fn refresh_firewall_rule() -> super::Firewall {
        super::Firewall::Ready
    }

    pub fn local_ipv4s() -> Vec<[u8; 4]> {
        Vec::new()
    }

    pub fn adapter_info(_main_ip: Option<[u8; 4]>) -> (usize, Vec<String>, bool) {
        (0, Vec::new(), false)
    }

    pub struct RawCapture;

    impl RawCapture {
        pub fn open(_ip: [u8; 4]) -> Result<RawCapture, String> {
            Err(
                "живой захват через SIO_RCVALL работает только в Windows; используйте режим pcap"
                    .to_string(),
            )
        }

        pub fn recv(&mut self, _buf: &mut [u8]) -> Result<Option<usize>, String> {
            Ok(None)
        }
    }
}

pub use imp::{
    ensure_firewall_rule, firewall_rule, init_console, is_admin, local_ipv4s,
    refresh_firewall_rule, RawCapture,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn vpn_adapter_names_are_recognized() {
        assert!(imp::looks_like_vpn("WireGuard Tunnel"));
        assert!(imp::looks_like_vpn("TAP-Windows Adapter V9"));
        assert!(imp::looks_like_vpn("OpenVPN Data Channel Offload"));
        assert!(!imp::looks_like_vpn("Intel(R) Ethernet Connection"));
        assert!(!imp::looks_like_vpn("Realtek PCIe GbE Family Controller"));
    }

    #[test]
    fn only_ready_counts_as_working() {
        assert!(Firewall::Ready.ready());
        assert!(!Firewall::Unknown.ready());
        assert!(!Firewall::NotAdmin.ready());
        assert!(!Firewall::Failed("нет прав".into()).ready());
    }

    #[test]
    fn hint_explains_cause_and_action() {
        // Сообщение должно говорить, что делать, а не просто «нет».
        let not_admin = Firewall::NotAdmin.hint();
        assert!(not_admin.contains("администратор"), "{}", not_admin);

        let failed = Firewall::Failed("PowerShell не найден".into()).hint();
        assert!(failed.contains("PowerShell не найден"), "{}", failed);

        // Готовое правило — тоже с пояснением, что входящие кадры доходят.
        assert!(Firewall::Ready.hint().contains("входящие"));
        assert!(Firewall::Unknown.hint().contains("захват"));
    }

    fn ipv4_tcp(sport: u16, dport: u16) -> Vec<u8> {
        let mut p = vec![0u8; 40];
        p[0] = 0x45; // IPv4, IHL = 5
        p[2..4].copy_from_slice(&40u16.to_be_bytes());
        p[8] = 64; // TTL
        p[9] = 6; // TCP
        p[12..16].copy_from_slice(&[10, 0, 0, 1]);
        p[16..20].copy_from_slice(&[92, 38, 244, 101]);
        p[20..22].copy_from_slice(&sport.to_be_bytes());
        p[22..24].copy_from_slice(&dport.to_be_bytes());
        p
    }

    #[test]
    fn skips_empty_ack_but_keeps_data_and_control_packets() {
        let ack = ipv4_tcp(50000, GAME_PORT);
        assert!(!is_useful_game_packet(&ack));

        let mut syn = ipv4_tcp(50000, GAME_PORT);
        syn[20 + 12] = 0x50;
        syn[20 + 13] = crate::net::SYN;
        assert!(is_useful_game_packet(&syn));

        let mut data = ipv4_tcp(50000, GAME_PORT);
        data[20 + 12] = 0x50;
        data.extend_from_slice(&[1, 2, 3, 4]);
        data[2..4].copy_from_slice(&44u16.to_be_bytes());
        assert!(is_useful_game_packet(&data));
    }

    #[test]
    fn keeps_only_game_tcp() {
        assert!(is_game_packet(&ipv4_tcp(50000, GAME_PORT)));
        assert!(is_game_packet(&ipv4_tcp(GAME_PORT, 50000)));

        // Браузер, Discord и прочий фон в запись не попадают.
        assert!(!is_game_packet(&ipv4_tcp(50000, 443)));
        assert!(!is_game_packet(&ipv4_tcp(80, 50000)));
    }

    #[test]
    fn ignores_non_tcp_and_broken_packets() {
        // UDP на том же порту — не игра.
        let mut udp = ipv4_tcp(50000, GAME_PORT);
        udp[9] = 17;
        assert!(!is_game_packet(&udp));

        // Не первый фрагмент: портов в нём нет.
        let mut frag = ipv4_tcp(50000, GAME_PORT);
        frag[7] = 0x01;
        assert!(!is_game_packet(&frag));

        // Обрезанные и чужие версии IP.
        assert!(!is_game_packet(&[]));
        assert!(!is_game_packet(&[0x45, 0, 0]));
        assert!(!is_game_packet(&[0x60; 40]));
    }

    #[test]
    fn understands_ip_options() {
        // IHL = 6: после IP-заголовка идут 4 байта опций.
        let mut p = ipv4_tcp(50000, GAME_PORT);
        p[0] = 0x46;
        p[20..24].copy_from_slice(&[1, 1, 0, 0]);
        p[24..26].copy_from_slice(&50000u16.to_be_bytes());
        p[26..28].copy_from_slice(&GAME_PORT.to_be_bytes());
        assert!(is_game_packet(&p));
    }

    #[test]
    fn short_labels_are_distinct() {
        let labels = [
            Firewall::Unknown.short(),
            Firewall::Ready.short(),
            Firewall::NotAdmin.short(),
            Firewall::Failed(String::new()).short(),
        ];
        for (i, a) in labels.iter().enumerate() {
            for b in labels.iter().skip(i + 1) {
                assert_ne!(a, b, "подписи состояний должны различаться: {} / {}", a, b);
            }
        }
    }
}
