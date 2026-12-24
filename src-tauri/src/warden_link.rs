//! Локальный пульт PW Warden: запуск записи трафика при запуске персонажей.
//!
//! Warden слушает 127.0.0.1:47832. Соединение короткое, запрос простой HTTP/1.1
//! без тела. Если Warden не запущен или запущен без прав администратора,
//! команда возвращает понятную ошибку, а запуск игры в Твиноферме не падает.
//!
//! Модуль отдельный от скрытого `warden`/`warden_private` (встроенный захват
//! приватной сборки) и управляет внешним приложением PW Warden по HTTP.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::{json, Value};

const WARDEN_CONTROL_PORT: u16 = 47832;

fn request(method: &str, path: &str) -> Result<Value, String> {
    let addr: SocketAddr = format!("127.0.0.1:{WARDEN_CONTROL_PORT}")
        .parse()
        .map_err(|e| format!("адрес пульта PW Warden: {e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(600))
        .map_err(|e| format!("PW Warden не запущен или пульт недоступен: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    )
    .map_err(|e| format!("запрос к PW Warden: {e}"))?;
    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|e| format!("ответ PW Warden: {e}"))?;
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((raw.as_str(), ""));
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);
    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    if status == 200 {
        return Ok(parsed);
    }
    let error = parsed
        .get("error")
        .and_then(|v| v.as_str())
        .unwrap_or("не удалось управлять записью PW Warden")
        .to_string();
    Err(error)
}

/// Начать запись в PW Warden. Если запись уже идёт — Warden вернёт `already: true`.
#[tauri::command]
pub fn warden_link_capture_start() -> Result<Value, String> {
    let result = request("POST", "/capture/start")?;
    let ok = result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ok {
        let error = result
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("PW Warden отклонил запуск записи");
        return Err(error.to_string());
    }
    Ok(json!({
        "ok": true,
        "already": result.get("already").and_then(|v| v.as_bool()).unwrap_or(false),
        "running": result.get("running").and_then(|v| v.as_bool()).unwrap_or(true),
        "pcap": result.get("pcap").and_then(|v| v.as_str()).unwrap_or(""),
    }))
}

/// Состояние записи PW Warden (для диагностики/интерфейса).
#[tauri::command]
pub fn warden_link_capture_status() -> Result<Value, String> {
    request("GET", "/capture/status")
}
