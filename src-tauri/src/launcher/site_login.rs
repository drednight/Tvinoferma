//! Вход на сайт через сохранённый вход GameCenter: расшифровка и обмен токена
//! выполняются в памяти Rust. Наружу (в JS/IPC/журналы) не возвращаются токены,
//! cookies и ссылки авторизации — только безопасный код результата.
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

const TOKEN_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.5414.120 Downloader/19310 MyComGameCenter/1931 Safari/537.36";
const PORTAL_USER_AGENT: &str = "Downloader/19310";
const PORTAL_PROJECT_ID: &str = "61";
const PORTAL_TYPE_ID: &str = "0";
const PORTAL_VK_URL: &str = "https://authdl.vkplay.ru/gem.php?hint=Portal";
const PORTAL_ASTRUM_URL: &str = "https://authdl.astrum-play.ru/gem.php?hint=Portal";
const PORTAL_VK_TARGETS: [&str; 3] = [
    "https://pw.vkplay.ru/bill.php?_1lp=0&_1ld=2046937_0",
    "https://pw.vkplay.ru/bill.php",
    "https://vkplay.ru/",
];
const PORTAL_ASTRUM_TARGETS: [&str; 3] = [
    "https://pwonline.ru/bill.php?_1lp=0&_1ld=2046937_0",
    "https://pwonline.ru/",
    "https://pw.astrum-play.ru/bill.php",
];
const MIN_TOKEN_LEN: usize = 16;
const MAX_TOKEN_LEN: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq)]
enum TokenService {
    VkPlay,
    AstrumPlay,
}
struct AccessToken {
    token: Sensitive,
    service: TokenService,
}

struct Attempt {
    id: String,
    phase: Arc<AtomicU8>,
}
static ATTEMPT: Mutex<Option<Attempt>> = Mutex::new(None);
struct AttemptGuard(String);
impl Drop for AttemptGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = ATTEMPT.lock() {
            if let Some(attempt) = slot.as_ref().filter(|attempt| attempt.id == self.0) {
                let _ = attempt
                    .phase
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst);
                *slot = None;
            }
        }
    }
}
// Best effort for owned buffers only; OS, URL parser and WebView can retain copies.
struct Sensitive(String);
impl Drop for Sensitive {
    fn drop(&mut self) {
        unsafe {
            for byte in self.0.as_mut_vec() {
                std::ptr::write_volatile(byte, 0);
            }
        }
    }
}
fn wipe_bytes(bytes: &mut [u8]) {
    for byte in bytes {
        unsafe {
            std::ptr::write_volatile(byte, 0);
        }
    }
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
fn stored_value<'a>(stored: &'a str, key: &str, error: &'static str) -> Result<&'a str, String> {
    let mut values = stored
        .lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(name, _)| *name == key)
        .map(|(_, value)| value.trim());
    let value = values
        .next()
        .filter(|value| !value.is_empty())
        .ok_or(error)?;
    if values.next().is_some() {
        return Err(error.into());
    }
    Ok(value)
}
fn stored_uid(stored: &str) -> Result<String, String> {
    let uid = stored_value(stored, "MyComUserUid", "missing_uid")?;
    if uid.len() > 32 || !uid.bytes().all(|b| b.is_ascii_digit()) {
        return Err("missing_uid".into());
    }
    Ok(uid.to_string())
}
fn account_uid(key: &str) -> Result<String, String> {
    let stored = Sensitive(
        super::get_magic(key)
            .map_err(|_| "account_unavailable")?
            .ok_or("missing_account")?,
    );
    stored_uid(&stored.0)
}
fn exchange_uid(value: &str) -> Option<String> {
    if value.len() > 16384 {
        return None;
    }
    let url = tauri::Url::parse(value).ok()?;
    let host_ok = matches!(
        url.host_str(),
        Some(
            "auth-ac.vkplay.ru"
                | "auth.vkplay.ru"
                | "auth-ac.vk.ru"
                | "auth.vk.ru"
                | "auth-ac.astrum-play.ru"
                | "auth.astrum-play.ru"
        )
    );
    if url.scheme() != "https"
        || !host_ok
        || url.path().trim_end_matches('/') != "/oauth2/session/exchange/confirm/init"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let mut uid = None;
    let mut token = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "user_id"
                if uid.is_none()
                    && !value.is_empty()
                    && value.len() <= 32
                    && value.bytes().all(|c| c.is_ascii_digit()) =>
            {
                uid = Some(value.into_owned())
            }
            "user_id" => return None,
            "token" if !token && !value.is_empty() && value.len() <= 8192 => token = true,
            "token" => return None,
            // VK Play добавляет служебные параметры (например, state/client_id); они не
            // участвуют в проверке аккаунта и не должны ломать весь перехват перехода.
            _ => {}
        }
    }
    if token {
        uid
    } else {
        None
    }
}
fn ensure_active(phase: &AtomicU8) -> Result<(), String> {
    if phase.load(Ordering::SeqCst) != 0 {
        Err("cancelled".into())
    } else {
        Ok(())
    }
}

// MD5 нужен только для проверки контрольного префикса GameCenter (`MyComUserMagic2`).
// Реализация минимальная и покрыта тестовыми векторами RFC 1321.
fn md5(data: &[u8]) -> [u8; 16] {
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_le_bytes());
    let mut state = [0x67452301u32, 0xefcdab89, 0x98badcfe, 0x10325476];
    for chunk in padded.as_chunks::<64>().0 {
        let mut m = [0u32; 16];
        for (index, word) in m.iter_mut().enumerate() {
            let offset = index * 4;
            *word = u32::from_le_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        let [mut a, mut b, mut c, mut d] = state;
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let next = b.wrapping_add(
                a.wrapping_add(f)
                    .wrapping_add(K[i])
                    .wrapping_add(m[g])
                    .rotate_left(S[i]),
            );
            a = d;
            d = c;
            c = b;
            b = next;
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
    }
    let mut digest = [0u8; 16];
    for (index, word) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_le_bytes());
    }
    wipe_bytes(&mut padded);
    digest
}
fn magic_prefix(token: &[u8]) -> String {
    let digest = md5(token);
    let mut prefix = String::with_capacity(8);
    for byte in [digest[7], digest[6], digest[5], digest[4]] {
        use std::fmt::Write;
        let _ = write!(prefix, "{byte:02X}");
    }
    prefix
}
fn decode_magic2(value: &str, key: &[u8; 8]) -> Result<Sensitive, String> {
    let bytes = value.as_bytes();
    if bytes.len() < 8 + 1 + MIN_TOKEN_LEN * 2
        || bytes.len() > 8 + 1 + MAX_TOKEN_LEN * 2
        || bytes.get(8) != Some(&b'G')
        || !(bytes.len() - 9).is_multiple_of(2)
    {
        return Err("invalid_magic".into());
    }
    let Some(prefix) = value.get(..8) else {
        return Err("invalid_magic".into());
    };
    let Some(payload) = value.get(9..) else {
        return Err("invalid_magic".into());
    };
    if !prefix.bytes().all(|byte| byte.is_ascii_hexdigit())
        || !payload.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("invalid_magic".into());
    }
    let expected_len = payload.len() / 2;
    let mut decoded = Vec::with_capacity(expected_len);
    for pair in payload.as_bytes().as_chunks::<2>().0 {
        let Some(high) = (pair[0] as char).to_digit(16) else {
            wipe_bytes(&mut decoded);
            return Err("invalid_magic".into());
        };
        let Some(low) = (pair[1] as char).to_digit(16) else {
            wipe_bytes(&mut decoded);
            return Err("invalid_magic".into());
        };
        decoded.push(((high << 4) | low) as u8);
    }
    if decoded.len() != expected_len {
        wipe_bytes(&mut decoded);
        return Err("invalid_magic".into());
    }
    for (index, byte) in decoded.iter_mut().enumerate() {
        *byte ^= key[index % key.len()];
    }
    let prefix_ok = magic_prefix(&decoded).eq_ignore_ascii_case(prefix);
    if !prefix_ok || decoded.iter().any(|byte| !(0x21..=0x7e).contains(byte)) {
        wipe_bytes(&mut decoded);
        return Err("invalid_magic".into());
    }
    match String::from_utf8(decoded) {
        Ok(token) => Ok(Sensitive(token)),
        Err(error) => {
            let mut bytes = error.into_bytes();
            wipe_bytes(&mut bytes);
            Err("invalid_magic".into())
        }
    }
}
fn decode_magic2_any(value: &str, keys: &[[u8; 8]]) -> Result<Sensitive, String> {
    for key in keys {
        if let Ok(token) = decode_magic2(value, key) {
            return Ok(token);
        }
    }
    Err("invalid_magic".into())
}

// Ключ XOR для `MyComUserMagic2` GameCenter собирает на этом ПК:
// 64-битные половины GUID из MachineGuid и SMBIOS SystemInformation XOR серийный
// номер системного диска. Формула сверена с несколькими сохранёнными входами.
fn fold_uuid(bytes: &[u8; 16]) -> u64 {
    let d0 = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
    let d1 = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as u64;
    let d2 = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as u64;
    let d3 = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as u64;
    (d0 ^ d2) | ((d1 ^ d3) << 32)
}
fn derive_xor_key(machine_guid: &[u8; 16], smbios_uuid: &[u8; 16], volume: u32) -> [u8; 8] {
    (fold_uuid(machine_guid) ^ (volume as u64) ^ fold_uuid(smbios_uuid)).to_le_bytes()
}
fn parse_guid_bytes(text: &str) -> Option<[u8; 16]> {
    let text = text.trim().trim_matches(|c| c == '{' || c == '}');
    let parts: Vec<&str> = text.split('-').collect();
    if parts.len() != 5
        || parts[0].len() != 8
        || parts[1].len() != 4
        || parts[2].len() != 4
        || parts[3].len() != 4
        || parts[4].len() != 12
        || !parts
            .iter()
            .all(|part| part.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        return None;
    }
    let g1 = u32::from_str_radix(parts[0], 16).ok()?;
    let g2 = u16::from_str_radix(parts[1], 16).ok()?;
    let g3 = u16::from_str_radix(parts[2], 16).ok()?;
    let tail = format!("{}{}", parts[3], parts[4]);
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&g1.to_le_bytes());
    out[4..6].copy_from_slice(&g2.to_le_bytes());
    out[6..8].copy_from_slice(&g3.to_le_bytes());
    for (index, byte) in tail.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let high = (byte[0] as char).to_digit(16)?;
        let low = (byte[1] as char).to_digit(16)?;
        out[8 + index] = ((high << 4) | low) as u8;
    }
    Some(out)
}

#[cfg(windows)]
mod windows_key {
    use super::{derive_xor_key, parse_guid_bytes, wipe_bytes};
    use std::ffi::c_void;
    type Handle = *mut c_void;
    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegOpenKeyExW(
            key: Handle,
            sub_key: *const u16,
            options: u32,
            access: u32,
            result: *mut Handle,
        ) -> i32;
        fn RegQueryValueExW(
            key: Handle,
            name: *const u16,
            reserved: *mut u32,
            kind: *mut u32,
            data: *mut u8,
            len: *mut u32,
        ) -> i32;
        fn RegCloseKey(key: Handle) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetVolumeInformationW(
            root: *const u16,
            volume_name: *mut u16,
            name_size: u32,
            serial: *mut u32,
            max_component: *mut u32,
            flags: *mut u32,
            fs_name: *mut u16,
            fs_size: u32,
        ) -> i32;
        fn GetSystemFirmwareTable(
            provider: u32,
            table_id: u32,
            buffer: *mut c_void,
            size: u32,
        ) -> u32;
    }
    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }
    fn hklm() -> Handle {
        0x8000_0002u32 as i32 as isize as *mut c_void
    }
    fn machine_guid_raw(view_flag: u32) -> Result<[u8; 16], ()> {
        const KEY_READ: u32 = 0x20019;
        const REG_SZ: u32 = 1;
        const REG_EXPAND_SZ: u32 = 2;
        let sub_key = wide(r"SOFTWARE\Microsoft\Cryptography");
        let name = wide("MachineGuid");
        let mut key: Handle = std::ptr::null_mut();
        let code = unsafe {
            RegOpenKeyExW(
                hklm(),
                sub_key.as_ptr(),
                0,
                KEY_READ | view_flag,
                &mut key as *mut Handle,
            )
        };
        if code != 0 || key.is_null() {
            return Err(());
        }
        let mut kind = 0u32;
        let mut len = 0u32;
        let probe = unsafe {
            RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null_mut(),
                &mut kind as *mut u32,
                std::ptr::null_mut(),
                &mut len as *mut u32,
            )
        };
        if probe != 0 || !matches!(kind, REG_SZ | REG_EXPAND_SZ) || !(2..=512).contains(&len) {
            unsafe {
                RegCloseKey(key);
            }
            return Err(());
        }
        let mut buffer = vec![0u16; (len as usize).div_ceil(2)];
        let code = unsafe {
            RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null_mut(),
                &mut kind as *mut u32,
                buffer.as_mut_ptr() as *mut u8,
                &mut len as *mut u32,
            )
        };
        unsafe {
            RegCloseKey(key);
        }
        if code != 0 {
            return Err(());
        }
        let chars = (len as usize / 2).min(buffer.len());
        let text = String::from_utf16_lossy(&buffer[..chars]);
        for word in &mut buffer {
            unsafe {
                std::ptr::write_volatile(word, 0);
            }
        }
        parse_guid_bytes(text.trim_end_matches('\0')).ok_or(())
    }
    fn smbios_uuid_raw() -> Result<[u8; 16], ()> {
        const RSMB: u32 = 0x5253_4D42;
        const MAX: u32 = 4 * 1024 * 1024;
        let size = unsafe { GetSystemFirmwareTable(RSMB, 0, std::ptr::null_mut(), 0) };
        if !(12..=MAX).contains(&size) {
            return Err(());
        }
        let mut buffer = vec![0u8; size as usize];
        let got =
            unsafe { GetSystemFirmwareTable(RSMB, 0, buffer.as_mut_ptr() as *mut c_void, size) };
        if got < 12 || got > size {
            return Err(());
        }
        let raw_len = u32::from_le_bytes([buffer[4], buffer[5], buffer[6], buffer[7]]) as usize;
        let end = (8 + raw_len).min(got as usize).min(buffer.len());
        if end < 12 {
            return Err(());
        }
        let table = &buffer[8..end];
        let mut pos = 0usize;
        while pos + 4 <= table.len() {
            let kind = table[pos];
            let len = table[pos + 1] as usize;
            if len < 4 || pos + len > table.len() {
                break;
            }
            if kind == 1 {
                if len < 24 {
                    break;
                }
                let mut out = [0u8; 16];
                out.copy_from_slice(&table[pos + 8..pos + 24]);
                wipe_bytes(&mut buffer);
                return Ok(out);
            }
            if kind == 127 {
                break;
            }
            pos += len;
            while pos + 1 < table.len() && !(table[pos] == 0 && table[pos + 1] == 0) {
                pos += 1;
            }
            if pos + 1 >= table.len() {
                break;
            }
            pos += 2;
        }
        wipe_bytes(&mut buffer);
        Err(())
    }
    fn volume_serial_for(drive: &str) -> Result<u32, ()> {
        let root = format!("{}\\", drive.trim_end_matches('\\'));
        let root = wide(&root);
        let mut serial = 0u32;
        let ok = unsafe {
            GetVolumeInformationW(
                root.as_ptr(),
                std::ptr::null_mut(),
                0,
                &mut serial as *mut u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
            )
        };
        if ok == 0 {
            Err(())
        } else {
            Ok(serial)
        }
    }
    fn valid_drive(value: &str) -> bool {
        let bytes = value.as_bytes();
        bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
    }
    pub(super) fn machine_keys() -> Result<Vec<[u8; 8]>, ()> {
        let mut machine_variants = Vec::new();
        for view in [0u32, 0x0200, 0x0100] {
            if let Ok(guid) = machine_guid_raw(view) {
                if !machine_variants.contains(&guid) {
                    machine_variants.push(guid);
                }
            }
        }
        if machine_variants.is_empty() {
            return Err(());
        }
        let smbios = smbios_uuid_raw()?;
        let mut smbios_variants = vec![smbios];
        let mut reversed = smbios;
        reversed.reverse();
        if !smbios_variants.contains(&reversed) {
            smbios_variants.push(reversed);
        }
        let system_drive = std::env::var("SystemDrive")
            .ok()
            .filter(|value| valid_drive(value))
            .unwrap_or_else(|| "C:".to_string());
        let mut drives = vec![system_drive];
        if !drives.iter().any(|drive| drive.eq_ignore_ascii_case("C:")) {
            drives.push("C:".to_string());
        }
        let mut volumes = Vec::new();
        for drive in &drives {
            if let Ok(serial) = volume_serial_for(drive) {
                if !volumes.contains(&serial) {
                    volumes.push(serial);
                }
            }
        }
        if volumes.is_empty() {
            return Err(());
        }
        let mut keys: Vec<[u8; 8]> = Vec::new();
        for machine in &machine_variants {
            for smbios_variant in &smbios_variants {
                for volume in &volumes {
                    let key = derive_xor_key(machine, smbios_variant, *volume);
                    if !keys.contains(&key) {
                        keys.push(key);
                    }
                }
            }
        }
        if keys.is_empty() {
            Err(())
        } else {
            Ok(keys)
        }
    }
}

fn http_client() -> Result<reqwest::Client, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .tls_backend_rustls()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "network_unavailable".to_string())
}
fn parse_token_response(bytes: &[u8], expected_uid: &str) -> Result<Sensitive, String> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| "invalid_response".to_string())?;
    if value.get("access_token").is_none()
        && (value.get("error").is_some() || value.get("error_code").is_some())
    {
        return Err("login_expired".into());
    }
    let token = value
        .get("access_token")
        .and_then(|item| item.as_str())
        .filter(|token| {
            (MIN_TOKEN_LEN..=MAX_TOKEN_LEN).contains(&token.len())
                && token.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
        .ok_or("invalid_response")?;
    let returned_uid = match value.get("user_id") {
        Some(serde_json::Value::Number(number)) => number.as_u64().ok_or("invalid_response")?,
        Some(serde_json::Value::String(text)) => {
            text.parse::<u64>().map_err(|_| "invalid_response")?
        }
        _ => return Err("invalid_response".into()),
    };
    let expected_uid = expected_uid
        .parse::<u64>()
        .map_err(|_| "missing_uid".to_string())?;
    if returned_uid != expected_uid {
        return Err("wrong_account".into());
    }
    Ok(Sensitive(token.to_string()))
}
fn xml_escape_attr(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}
fn unescape_xml_attr(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut result = String::with_capacity(raw.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] != b'&' {
            let ch = raw[index..].chars().next()?;
            result.push(ch);
            index += ch.len_utf8();
            continue;
        }
        let semicolon = raw[index + 1..].find(';')? + index + 1;
        if semicolon - index > 6 {
            return None;
        }
        match &raw[index + 1..semicolon] {
            "amp" => result.push('&'),
            "lt" => result.push('<'),
            "gt" => result.push('>'),
            "quot" => result.push('"'),
            "apos" => result.push('\''),
            _ => return None,
        }
        index = semicolon + 1;
    }
    Some(result)
}
fn portal_redirect_url(xml: &str) -> Option<String> {
    if xml.len() > 32768 {
        return None;
    }
    let bytes = xml.as_bytes();
    let start = xml.find("<Portal")?;
    let mut index = start + "<Portal".len();
    if index >= bytes.len()
        || !(bytes[index].is_ascii_whitespace() || bytes[index] == b'>' || bytes[index] == b'/')
    {
        return None;
    }
    let mut redirect: Option<String> = None;
    let mut closed = false;
    while index < bytes.len() {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        if bytes[index] == b'>' {
            closed = true;
            break;
        }
        if bytes[index] == b'/' {
            if bytes.get(index + 1) == Some(&b'>') {
                closed = true;
            }
            break;
        }
        let name_start = index;
        while index < bytes.len()
            && !bytes[index].is_ascii_whitespace()
            && bytes[index] != b'='
            && bytes[index] != b'>'
            && bytes[index] != b'/'
        {
            index += 1;
        }
        if index == name_start {
            return None;
        }
        let name = &xml[name_start..index];
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if bytes.get(index) != Some(&b'=') {
            return None;
        }
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        let quote = *bytes.get(index)?;
        if quote != b'"' && quote != b'\'' {
            return None;
        }
        index += 1;
        let value_start = index;
        while index < bytes.len() && bytes[index] != quote {
            index += 1;
        }
        if bytes.get(index) != Some(&quote) {
            return None;
        }
        let raw_value = &xml[value_start..index];
        index += 1;
        if name == "RedirectUrl" {
            if redirect.is_some() {
                return None;
            }
            let decoded = unescape_xml_attr(raw_value)?;
            if decoded.is_empty() || decoded.len() > 16384 {
                return None;
            }
            redirect = Some(decoded);
        }
    }
    if closed {
        redirect
    } else {
        None
    }
}
async fn fetch_access_token(
    refresh_token: &Sensitive,
    expected_uid: &str,
) -> Result<AccessToken, String> {
    let client = http_client()?;
    let mut last_error = "token_failed".to_string();
    for (service, url) in [
        (TokenService::VkPlay, "https://o2-ac.vkplay.ru/token"),
        (
            TokenService::AstrumPlay,
            "https://o2-ac.astrum-play.ru/token",
        ),
    ] {
        let form = format!(
            "client_id=gc.my.com&grant_type=refresh_token&refresh_token={}",
            urlencoding::encode(&refresh_token.0)
        );
        let response = match client
            .post(url)
            .header(reqwest::header::ACCEPT, "*/*")
            .header(reqwest::header::USER_AGENT, TOKEN_USER_AGENT)
            .header("Sec-Downloader", "1931")
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(form)
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => {
                last_error = "network_unavailable".into();
                continue;
            }
        };
        let status = response.status();
        if !status.is_success() {
            last_error = if matches!(status.as_u16(), 400 | 401 | 403) {
                "login_expired"
            } else {
                "token_failed"
            }
            .into();
            continue;
        }
        if response
            .content_length()
            .is_some_and(|length| length > 8192)
        {
            last_error = "invalid_response".into();
            continue;
        }
        let bytes = match response.bytes().await {
            Ok(bytes) => bytes,
            Err(_) => {
                last_error = "network_unavailable".into();
                continue;
            }
        };
        if bytes.len() > 8192 {
            last_error = "invalid_response".into();
            continue;
        }
        match parse_token_response(&bytes, expected_uid) {
            Ok(token) => {
                return Ok(AccessToken { token, service });
            }
            Err(code) if code == "wrong_account" => return Err(code),
            Err(code) => last_error = code,
        }
    }
    Err(last_error)
}
async fn fetch_portal_redirect(
    access: &AccessToken,
    expected_uid: &str,
) -> Result<Sensitive, String> {
    let client = http_client()?;
    let (url, targets): (&str, &[&str]) = match access.service {
        TokenService::VkPlay => (PORTAL_VK_URL, &PORTAL_VK_TARGETS),
        TokenService::AstrumPlay => (PORTAL_ASTRUM_URL, &PORTAL_ASTRUM_TARGETS),
    };
    let mut last_error = "portal_failed".to_string();
    for target in targets {
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Portal SessionKey=\"{}\" TypeId=\"{}\" ProjectId=\"{}\" Confirm=\"1\" Url=\"{}\"/>",
            access.token.0,
            PORTAL_TYPE_ID,
            PORTAL_PROJECT_ID,
            xml_escape_attr(target)
        );
        let response = match client
            .post(url)
            .header(reqwest::header::ACCEPT, "*/*")
            .header(reqwest::header::USER_AGENT, PORTAL_USER_AGENT)
            .header(reqwest::header::CONTENT_TYPE, "text/xml")
            .body(body)
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => {
                last_error = "network_unavailable".into();
                continue;
            }
        };
        if !response.status().is_success() {
            last_error = "portal_failed".into();
            continue;
        }
        if response
            .content_length()
            .is_some_and(|length| length > 32768)
        {
            last_error = "invalid_response".into();
            continue;
        }
        let bytes = match response.bytes().await {
            Ok(bytes) => bytes,
            Err(_) => {
                last_error = "network_unavailable".into();
                continue;
            }
        };
        if bytes.len() > 32768 {
            last_error = "invalid_response".into();
            continue;
        }
        let xml = match std::str::from_utf8(&bytes) {
            Ok(xml) => xml,
            Err(_) => {
                last_error = "invalid_response".into();
                continue;
            }
        };
        if xml.contains("<Error") {
            last_error = "portal_failed".into();
            continue;
        }
        let Some(redirect) = portal_redirect_url(xml) else {
            last_error = "invalid_response".into();
            continue;
        };
        if exchange_uid(&redirect).as_deref() != Some(expected_uid) {
            return Err("wrong_account".into());
        }
        return Ok(Sensitive(redirect));
    }
    Err(last_error)
}

#[tauri::command]
pub async fn gc_site_login_cancel(
    window: tauri::WebviewWindow,
    request_id: String,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("forbidden".into());
    }
    let slot = ATTEMPT.lock().map_err(|_| "unavailable")?;
    Ok(slot
        .as_ref()
        .filter(|attempt| attempt.id == request_id)
        .is_some_and(|attempt| {
            attempt
                .phase
                .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        }))
}
#[tauri::command]
pub async fn gc_site_login_open(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    request_id: String,
    char_id: String,
    char_nick: String,
    account_key: String,
    hidden: Option<bool>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("forbidden".into());
    }
    if !valid_id(&char_id)
        || !valid_id(&request_id)
        || account_key.len() > 128
        || !(account_key == char_id
            || account_key
                .strip_prefix(&format!("{char_id}@"))
                .is_some_and(valid_id))
    {
        return Err("invalid_request".into());
    }
    #[cfg(not(windows))]
    {
        let _ = (app, char_nick, hidden);
        Err("windows_only".into())
    }
    #[cfg(windows)]
    {
        let phase = Arc::new(AtomicU8::new(0));
        {
            let mut slot = ATTEMPT.lock().map_err(|_| "unavailable")?;
            if slot.is_some() {
                return Err("busy".into());
            }
            *slot = Some(Attempt {
                id: request_id.clone(),
                phase: phase.clone(),
            });
        }
        let _guard = AttemptGuard(request_id.clone());
        let control = phase.clone();
        let key = account_key.clone();
        let (uid, refresh) =
            tauri::async_runtime::spawn_blocking(move || -> Result<(String, Sensitive), String> {
                ensure_active(&control)?;
                let stored = Sensitive(
                    super::get_magic(&key)
                        .map_err(|_| "account_unavailable".to_string())?
                        .ok_or("missing_account")?,
                );
                let uid = stored_uid(&stored.0)?;
                let magic = stored_value(&stored.0, "MyComUserMagic2", "missing_magic")?;
                let keys = windows_key::machine_keys().map_err(|_| "machine_key_unavailable")?;
                ensure_active(&control)?;
                let refresh = decode_magic2_any(magic, &keys)?;
                ensure_active(&control)?;
                Ok((uid, refresh))
            })
            .await
            .map_err(|_| "unavailable")??;
        ensure_active(&phase)?;
        let access = fetch_access_token(&refresh, &uid).await?;
        drop(refresh);
        ensure_active(&phase)?;
        let redirect = fetch_portal_redirect(&access, &uid).await?;
        drop(access);
        ensure_active(&phase)?;
        let check_key = account_key.clone();
        let expected_uid = uid;
        let check_phase = phase.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            ensure_active(&check_phase)?;
            if account_uid(&check_key)? != expected_uid {
                return Err("account_changed".into());
            }
            ensure_active(&check_phase)?;
            Ok(())
        })
        .await
        .map_err(|_| "unavailable")??;
        // Commit navigation atomically against cancellation. No secret is returned to JS.
        if phase
            .compare_exchange(0, 2, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("cancelled".into());
        }
        crate::windows::open_gamecenter_site_login(
            app,
            redirect.0.clone(),
            Some(char_id),
            Some(char_nick),
            request_id,
            hidden.unwrap_or(false),
        )
        .await
        .map_err(|_| "open_failed")?;
        Ok("opened".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hex(bytes: &[u8]) -> String {
        use std::fmt::Write;
        let mut out = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            let _ = write!(out, "{byte:02x}");
        }
        out
    }
    fn encode_magic2(token: &[u8], key: &[u8; 8]) -> String {
        let payload: Vec<u8> = token
            .iter()
            .enumerate()
            .map(|(index, byte)| byte ^ key[index % key.len()])
            .collect();
        format!("{}G{}", magic_prefix(token), hex(&payload).to_uppercase())
    }
    #[test]
    fn md5_matches_rfc_vectors() {
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            hex(&md5(b"message digest")),
            "f96b697d7cb7938d525a2f31aaf161d0"
        );
        assert_eq!(
            hex(&md5(
                b"12345678901234567890123456789012345678901234567890123456789012345678901234567890"
            )),
            "57edf4a22be3c955ac49da2e2107b67a"
        );
    }
    #[test]
    fn decodes_synthetic_magic2_and_rejects_damage() {
        let key = *b"KEY12345";
        let token = b"0123456789abcdef0123456789abcdef0123456789abcdef";
        let encoded = encode_magic2(token, &key);
        assert_eq!(encoded.len(), 105);
        let decoded = decode_magic2(&encoded, &key).expect("synthetic magic");
        assert_eq!(decoded.0.as_bytes(), token);
        assert!(decode_magic2(&encoded, b"WRONGKEY").is_err());
        assert!(decode_magic2_any(&encoded, &[*b"WRONGKEY", key]).is_ok());
        let mut damaged = encoded.clone();
        damaged.replace_range(9..11, "00");
        assert!(decode_magic2(&damaged, &key).is_err());
        // Старый формат без разделителя 'G' и произвольная длина отклоняются.
        let old_style = format!("{}X{}", &encoded[..8], &encoded[9..]);
        assert!(decode_magic2(&old_style, &key).is_err());
        assert!(decode_magic2("short", &key).is_err());
    }
    #[test]
    fn parses_guid_and_derives_hardware_key_layout() {
        let parsed = parse_guid_bytes("00112233-4455-6677-8899-aabbccddeeff").unwrap();
        assert_eq!(
            parsed,
            [
                0x33, 0x22, 0x11, 0x00, 0x55, 0x44, 0x77, 0x66, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
                0xee, 0xff
            ]
        );
        assert!(parse_guid_bytes("not-a-guid").is_none());
        let sequential = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let key = derive_xor_key(&sequential, &sequential, 0x11223344);
        assert_eq!(key, [0x44, 0x33, 0x22, 0x11, 0, 0, 0, 0]);
    }
    #[test]
    fn parses_portal_xml_and_escapes_attributes() {
        let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Portal Url=\"https://pw.vkplay.ru/bill.php?_1lp=0&amp;_1ld=2046937_0\" RedirectUrl=\"https://auth-ac.vkplay.ru/oauth2/session/exchange/confirm/init?token=SYNTHETIC&amp;user_id=123\" ActCookie=\"act=x; Domain=.vkplay.ru\"/>";
        let redirect = portal_redirect_url(xml).expect("portal redirect");
        assert_eq!(
            redirect,
            "https://auth-ac.vkplay.ru/oauth2/session/exchange/confirm/init?token=SYNTHETIC&user_id=123"
        );
        assert_eq!(exchange_uid(&redirect).as_deref(), Some("123"));
        assert_eq!(
            xml_escape_attr("https://a.test/?a=1&b=2"),
            "https://a.test/?a=1&amp;b=2"
        );
        for invalid in [
            xml.replace(
                "RedirectUrl",
                "RedirectUrl=\"https://evil.test/\" RedirectUrl",
            ),
            xml.replace("&amp;user_id", "&unknown;user_id"),
            xml.trim_end_matches("/>").to_string(),
        ] {
            assert!(portal_redirect_url(&invalid).is_none());
        }
        let foreign =
            portal_redirect_url(&xml.replace("auth-ac.vkplay.ru", "auth-ac.vkplay.ru.evil.test"))
                .expect("well-formed XML with foreign host");
        assert!(exchange_uid(&foreign).is_none());
    }
    #[test]
    fn parses_token_response_and_checks_user() {
        let body = br#"{"access_token":"0123456789abcdef0123456789abcdef0123456789abcdef","expires_in":3600,"user_id":231446816}"#;
        let token = parse_token_response(body, "231446816").expect("valid token");
        assert_eq!(token.0.len(), 48);
        assert_eq!(
            parse_token_response(body, "1").err().as_deref(),
            Some("wrong_account")
        );
        assert_eq!(
            parse_token_response(
                br#"{"access_token":"bad","user_id":231446816}"#,
                "231446816"
            )
            .err()
            .as_deref(),
            Some("invalid_response")
        );
        assert_eq!(
            parse_token_response(
                br#"{"error":"token not found","error_code":6}"#,
                "231446816"
            )
            .err()
            .as_deref(),
            Some("login_expired")
        );
        assert_eq!(
            parse_token_response(
                br#"{"access_token":"0123456789abcdef0123456789abcdef0123456789abcdef","user_id":"231446816"}"#,
                "231446816"
            )
            .map(|token| token.0.len()),
            Ok(48)
        );
    }
    #[test]
    fn accepts_only_exact_exchange_and_unique_parameters() {
        let good = "https://auth-ac.vkplay.ru/oauth2/session/exchange/confirm/init?token=SYNTHETIC&user_id=123";
        assert_eq!(exchange_uid(good).as_deref(), Some("123"));
        // Служебные параметры VK Play не мешают проверке; нужные ключи по-прежнему обязательны и уникальны.
        assert_eq!(
            exchange_uid(&format!("{good}&state=abc&client_id=123")).as_deref(),
            Some("123")
        );
        assert_eq!(
            exchange_uid(&good.replace("auth-ac.vkplay.ru", "auth.vkplay.ru")).as_deref(),
            Some("123")
        );
        assert_eq!(
            exchange_uid(&good.replace("auth-ac.vkplay.ru", "auth-ac.astrum-play.ru")).as_deref(),
            Some("123")
        );
        for invalid in [
            good.replace("https:", "http:"),
            good.replace("auth-ac.vkplay.ru", "auth-ac.vkplay.ru.evil.test"),
            format!("{good}&user_id=123"),
            format!("{good}&token=SECOND"),
            format!("{good}#fragment"),
            good.replace("user_id=123", "user_id=bad"),
            good.replace("token=SYNTHETIC&", ""),
        ] {
            assert!(exchange_uid(&invalid).is_none());
        }
    }
    #[test]
    fn ids_are_bounded_and_account_values_are_unique() {
        assert!(valid_id("character_1"));
        assert!(!valid_id("a@b"));
        let stored = "MyComUserLogin=x@example.com\nMyComUserUid=123\nCurrentUserNick=A\nMyComUserMagic2=MAGIC\n";
        assert_eq!(stored_uid(stored), Ok("123".to_string()));
        assert_eq!(
            stored_value(stored, "MyComUserMagic2", "missing_magic"),
            Ok("MAGIC")
        );
        assert_eq!(
            stored_uid("MyComUserUid=1\nMyComUserUid=2\n"),
            Err("missing_uid".to_string())
        );
    }
}
