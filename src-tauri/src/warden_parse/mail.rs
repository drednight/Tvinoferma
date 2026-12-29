//! Почта персонажа по расшифрованным потокам записи.
//!
//! Разбираются протоколы Perfect World:
//! `4201` (`ANNOUNCENEWMAIL`) — флаг заполненного ящика (`0x10`),
//! `4203` (`GETMAILLIST_RE`) — точный список писем,
//! `4205` (`GETMAIL_RE`) — текст письма и вложения,
//! `4209` / `4211` — удаление / сохранение письма.
//!
//! Состояние собирается по всему потоку: список из последнего `4203`
//! обновляется событиями удаления, а открытые тексты писем сохраняются
//! при повторных запросах списка.

use std::collections::HashMap;

use serde::Serialize;

use super::frame::Pkt;

/// Наблюдаемый размер ящика: в записях встречается ровно 40 писем, и тогда
/// `4201` приходит с флагом `0x10` (в клиенте он включает `Img_MailFull`).
const MAILBOX_CAPACITY: usize = 40;
const MAX_MAILS: usize = 200;
const MAX_EVENTS: usize = 200;
const MAX_BODY_BYTES: usize = 40_000;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MailAttachment {
    pub item_id: u32,
    pub count: u32,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MailLetter {
    pub index: u32,
    pub subject: String,
    pub sender: String,
    pub time: i64,
    pub opened: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub attachments: Vec<MailAttachment>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MailEvent {
    /// `deleted` или `preserved`
    pub action: String,
    pub index: u32,
    pub subject: String,
    pub sender: String,
    pub time: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct MailState {
    pub known: bool,
    /// Точное число писем из `4203`; `None`, пока список не запрашивали.
    pub count: Option<u32>,
    pub has_mail: bool,
    pub full: bool,
    /// После последнего списка `4203` приходил `4201`: содержимое ящика
    /// могло измениться, поэтому список — только снимок на момент открытия.
    pub snapshot_stale: bool,
    pub mails: Vec<MailLetter>,
    pub events: Vec<MailEvent>,
}

#[derive(Clone, Debug)]
struct Header {
    index: u32,
    subject: String,
    sender: String,
    time: i64,
}

fn read_cu(b: &[u8], pos: &mut usize) -> Option<usize> {
    let x = *b.get(*pos)?;
    if x < 0x80 {
        *pos += 1;
        return Some(x as usize);
    }
    if x < 0xC0 {
        let y = *b.get(*pos + 1)?;
        *pos += 2;
        return Some((((x & 0x3F) as usize) << 8) | y as usize);
    }
    if x < 0xE0 {
        let y = b.get(*pos + 1..*pos + 4)?;
        *pos += 4;
        return Some(
            (((x & 0x1F) as usize) << 24)
                | ((y[0] as usize) << 16)
                | ((y[1] as usize) << 8)
                | y[2] as usize,
        );
    }
    let y = b.get(*pos + 1..*pos + 5)?;
    *pos += 5;
    Some(u32::from_be_bytes([y[0], y[1], y[2], y[3]]) as usize)
}

fn u16_at(b: &[u8], pos: usize) -> Option<u16> {
    Some(u16::from_le_bytes([*b.get(pos)?, *b.get(pos + 1)?]))
}

fn u32_be_at(b: &[u8], pos: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *b.get(pos)?,
        *b.get(pos + 1)?,
        *b.get(pos + 2)?,
        *b.get(pos + 3)?,
    ]))
}

fn u32_le_at(b: &[u8], pos: usize) -> Option<u32> {
    Some(u32::from_le_bytes([
        *b.get(pos)?,
        *b.get(pos + 1)?,
        *b.get(pos + 2)?,
        *b.get(pos + 3)?,
    ]))
}

fn utf16(bytes: &[u8]) -> String {
    let usable = bytes.len() & !1;
    let units: Vec<u16> = bytes[..usable]
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    String::from_utf16_lossy(&units)
        .trim_end_matches('\u{0}')
        .to_string()
}

fn parse_header(d: &[u8], pos: &mut usize) -> Option<Header> {
    let index = u16_at(d, *pos)? as u32;
    *pos += 2;
    // Поле отправителя/аккаунта (4 байта) для отображения не нужно.
    if *pos + 8 > d.len() {
        return None;
    }
    *pos += 4;
    let time1 = u32_be_at(d, *pos)? as i64;
    *pos += 4;
    let subj_len = *d.get(*pos)? as usize;
    *pos += 1;
    let subject = utf16(d.get(*pos..*pos + subj_len)?);
    *pos += subj_len;
    let time2 = u32_be_at(d, *pos)? as i64;
    *pos += 4;
    // Байт флагов письма и длина имени отправителя.
    *pos += 1;
    let sender_len = *d.get(*pos)? as usize;
    *pos += 1;
    let sender = utf16(d.get(*pos..*pos + sender_len)?);
    *pos += sender_len;
    Some(Header {
        index,
        subject,
        sender,
        time: if time1 > 0 { time1 } else { time2 },
    })
}

fn parse_4203(d: &[u8]) -> Option<Vec<Header>> {
    if d.len() < 13 {
        return None;
    }
    let count = d[12] as usize;
    if count > MAX_MAILS {
        return None;
    }
    let mut pos = 13usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(parse_header(d, &mut pos)?);
    }
    Some(out)
}

/// Хвост `4205` после текста письма: вложения.
///
/// Наблюдаемая раскладка: первая запись — `item_id: u32 BE`, `count: u32 BE`;
/// далее при нескольких вложениях идёт байт длины блока и пары
/// `(item_id: u32 LE, count: u32 LE)`; оставшийся хвост — служебные поля.
fn parse_attachments(tail: &[u8]) -> Vec<MailAttachment> {
    let mut out = Vec::new();
    let valid =
        |id: u32, count: u32| (1..=1_000_000).contains(&id) && (1..=2_000_000).contains(&count);
    if tail.len() >= 8 {
        if let (Some(id), Some(count)) = (u32_be_at(tail, 0), u32_be_at(tail, 4)) {
            if valid(id, count) {
                out.push(MailAttachment { item_id: id, count });
            }
        }
    }
    if tail.len() > 41 {
        let extra_len = tail[16] as usize;
        let start = 17usize;
        let end = start.saturating_add(extra_len).min(tail.len());
        let mut pos = start;
        while pos + 8 <= end {
            let Some(id) = u32_le_at(tail, pos) else {
                break;
            };
            let Some(count) = u32_le_at(tail, pos + 4) else {
                break;
            };
            if !valid(id, count) {
                break;
            }
            if !out.iter().any(|a| a.item_id == id && a.count == count) {
                out.push(MailAttachment { item_id: id, count });
            }
            pos += 8;
        }
    }
    out
}

fn parse_4205(d: &[u8]) -> Option<(Header, Option<String>, Vec<MailAttachment>)> {
    if d.len() < 12 {
        return None;
    }
    let mut pos = 12usize;
    let header = parse_header(d, &mut pos)?;
    let body_len = read_cu(d, &mut pos)?;
    if pos
        .checked_add(body_len)
        .map(|e| e > d.len())
        .unwrap_or(true)
    {
        return None;
    }
    let body = utf16(&d[pos..pos + body_len]);
    pos += body_len;
    let attachments = parse_attachments(d.get(pos..).unwrap_or_default());
    Some((
        header,
        Some(body.chars().take(MAX_BODY_BYTES / 2).collect()),
        attachments,
    ))
}

fn cache_key(h: &Header) -> String {
    format!("{}:{}:{}:{}", h.index, h.time, h.subject, h.sender)
}

fn make_letter(h: Header, opened: Option<(Option<String>, Vec<MailAttachment>)>) -> MailLetter {
    let (body, attachments) = match opened {
        Some((body, attachments)) => (body, attachments),
        None => (None, Vec::new()),
    };
    MailLetter {
        index: h.index,
        subject: h.subject,
        sender: h.sender,
        time: h.time,
        opened: body.is_some() || !attachments.is_empty(),
        body,
        attachments,
    }
}

fn event_from_letter(action: &str, letter: &MailLetter) -> MailEvent {
    MailEvent {
        action: action.to_string(),
        index: letter.index,
        subject: letter.subject.clone(),
        sender: letter.sender.clone(),
        time: letter.time,
    }
}

/// Собрать состояние почты по одному расшифрованному потоку `s2c`.
/// `None` — в потоке нет почтовых пакетов.
pub fn extract(s2c: &[u8], packets: &[Pkt]) -> Option<MailState> {
    extract_incremental(None, s2c, packets)
}

/// Продолжить состояние почты новым фрагментом потока (для инкрементального
/// разбора живой записи). Открытые письма из прежнего состояния сохраняются
/// при повторном `4203`, а действия `4209`/`4211` применяются к старому списку.
pub fn extract_incremental(
    initial: Option<MailState>,
    s2c: &[u8],
    packets: &[Pkt],
) -> Option<MailState> {
    let mut ordered: Vec<&Pkt> = packets
        .iter()
        .filter(|p| matches!(p.opcode, 4201 | 4203 | 4205 | 4209 | 4211))
        .collect();
    if ordered.is_empty() {
        return initial;
    }
    ordered.sort_by_key(|p| p.offset);

    let mut state = initial.unwrap_or_default();
    let mut opened: HashMap<String, (Option<String>, Vec<MailAttachment>)> = HashMap::new();
    for mail in &state.mails {
        if mail.opened {
            opened.insert(
                format!(
                    "{}:{}:{}:{}",
                    mail.index, mail.time, mail.subject, mail.sender
                ),
                (mail.body.clone(), mail.attachments.clone()),
            );
        }
    }

    for p in ordered {
        let Some(body) = s2c.get(p.body..p.body + p.len) else {
            continue;
        };
        match p.opcode {
            4201 => {
                if body.len() < 13 {
                    continue;
                }
                state.known = true;
                state.has_mail = true;
                state.full = body[12] & 0x10 != 0;
                if state.count.is_some() {
                    state.snapshot_stale = true;
                }
            }
            4203 => {
                let Some(list) = parse_4203(body) else {
                    continue;
                };
                let mut mails = Vec::with_capacity(list.len());
                for h in list {
                    let cached = opened.get(&cache_key(&h)).cloned();
                    mails.push(make_letter(h, cached));
                }
                state.known = true;
                state.mails = mails;
                state.count = Some(state.mails.len() as u32);
                state.has_mail = !state.mails.is_empty();
                state.full = state.mails.len() >= MAILBOX_CAPACITY;
                state.snapshot_stale = false;
            }
            4205 => {
                let Some((h, body_text, attachments)) = parse_4205(body) else {
                    continue;
                };
                let key = cache_key(&h);
                opened.insert(key, (body_text.clone(), attachments.clone()));
                state.known = true;
                state.has_mail = true;
                let letter = make_letter(h, Some((body_text, attachments)));
                if let Some(existing) = state.mails.iter_mut().find(|m| m.index == letter.index) {
                    *existing = letter;
                } else {
                    state.mails.push(letter);
                    state.mails.sort_by_key(|m| m.index);
                    if state.mails.len() > MAX_MAILS {
                        state.mails.truncate(MAX_MAILS);
                    }
                }
            }
            4209 => {
                if body.len() < 13 {
                    continue;
                }
                let index = body[12] as u32;
                state.known = true;
                let removed = state
                    .mails
                    .iter()
                    .position(|m| m.index == index)
                    .map(|pos| state.mails.remove(pos));
                if let Some(letter) = removed {
                    state.events.push(event_from_letter("deleted", &letter));
                    state.count = Some(state.mails.len() as u32);
                    state.has_mail = !state.mails.is_empty();
                    state.full = state.mails.len() >= MAILBOX_CAPACITY;
                } else {
                    state.events.push(MailEvent {
                        action: "deleted".to_string(),
                        index,
                        subject: String::new(),
                        sender: String::new(),
                        time: 0,
                    });
                    if let Some(count) = state.count {
                        state.count = Some(count.saturating_sub(1));
                    }
                }
                if state.events.len() > MAX_EVENTS {
                    let excess = state.events.len() - MAX_EVENTS;
                    state.events.drain(0..excess);
                }
            }
            4211 => {
                if body.len() < 13 {
                    continue;
                }
                let index = body[12] as u32;
                state.known = true;
                let event = match state.mails.iter().find(|m| m.index == index) {
                    Some(letter) => event_from_letter("preserved", letter),
                    None => MailEvent {
                        action: "preserved".to_string(),
                        index,
                        subject: String::new(),
                        sender: String::new(),
                        time: 0,
                    },
                };
                state.events.push(event);
                if state.events.len() > MAX_EVENTS {
                    let excess = state.events.len() - MAX_EVENTS;
                    state.events.drain(0..excess);
                }
            }
            _ => {}
        }
    }

    state.known.then_some(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cu(v: usize, out: &mut Vec<u8>) {
        if v < 0x80 {
            out.push(v as u8);
        } else if v < 0x4000 {
            out.push(0x80 | ((v >> 8) as u8));
            out.push((v & 0xff) as u8);
        } else if v < 0x2000_0000 {
            out.extend_from_slice(&((v as u32) | 0xC000_0000).to_be_bytes());
        } else {
            out.push(0xE0);
            out.extend_from_slice(&(v as u32).to_be_bytes());
        }
    }

    fn push_utf16(out: &mut Vec<u8>, text: &str) {
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
    }

    fn header_bytes() -> Vec<u8> {
        let mut d = vec![0u8; 12];
        d[4..8].copy_from_slice(&0x7b60e130u32.to_le_bytes());
        d
    }

    fn mail_record(index: u16, time: u32, subject: &str, sender: &str) -> Vec<u8> {
        let mut r = Vec::new();
        r.extend_from_slice(&index.to_le_bytes());
        r.extend_from_slice(&[0xca, 0xc1, 0x02, 0x00]);
        r.extend_from_slice(&time.to_be_bytes());
        let subj: Vec<u8> = {
            let mut b = Vec::new();
            push_utf16(&mut b, subject);
            b
        };
        r.push(subj.len() as u8);
        r.extend_from_slice(&subj);
        r.extend_from_slice(&time.to_be_bytes());
        r.push(1);
        let snd: Vec<u8> = {
            let mut b = Vec::new();
            push_utf16(&mut b, sender);
            b
        };
        r.push(snd.len() as u8);
        r.extend_from_slice(&snd);
        r
    }

    fn payload_4203(records: &[Vec<u8>]) -> Vec<u8> {
        let mut d = header_bytes();
        d.push(records.len() as u8);
        for r in records {
            d.extend_from_slice(r);
        }
        d
    }

    fn payload_4205(rec: &[u8], body: &str, attachment: Option<(u32, u32)>) -> Vec<u8> {
        let mut d = header_bytes();
        d.extend_from_slice(rec);
        let mut text = Vec::new();
        push_utf16(&mut text, body);
        cu(text.len(), &mut d);
        d.extend_from_slice(&text);
        let mut tail = vec![0u8; 41];
        if let Some((id, count)) = attachment {
            tail[0..4].copy_from_slice(&id.to_be_bytes());
            tail[4..8].copy_from_slice(&count.to_be_bytes());
        }
        d.extend_from_slice(&tail);
        d
    }

    fn pkt(data: &mut Vec<u8>, opcode: u32, payload: &[u8]) -> Pkt {
        let offset = data.len();
        data.extend_from_slice(payload);
        Pkt {
            offset,
            opcode,
            body: offset,
            len: payload.len(),
            ts: None,
            depth: 0,
        }
    }

    #[test]
    fn collects_list_body_attachments_and_events() {
        let mut data = Vec::new();
        let mut announce = header_bytes();
        announce.push(0x10);
        let p1 = pkt(&mut data, 4201, &announce);
        let r0 = mail_record(0, 1_798_000_000, "Активка", "Crаg_Hack");
        let r1 = mail_record(1, 1_798_000_100, "Подарок", "GM");
        let p2 = pkt(&mut data, 4203, &payload_4203(&[r0.clone(), r1.clone()]));
        let p3 = pkt(
            &mut data,
            4205,
            &payload_4205(&r0, "Привет", Some((42_765, 25))),
        );
        let mut del = header_bytes();
        del.push(0);
        let p4 = pkt(&mut data, 4209, &del);
        let mut keep = header_bytes();
        keep.push(1);
        let p5 = pkt(&mut data, 4211, &keep);

        let state = extract(&data, &[p1, p2, p3, p4, p5]).expect("почта разобрана");
        assert!(state.known);
        assert!(!state.full, "в списке из двух писем ящик ещё не полон");
        assert_eq!(state.count, Some(1));
        assert!(state.has_mail);
        assert_eq!(state.mails.len(), 1);
        let letter = &state.mails[0];
        assert_eq!(letter.index, 1);
        assert_eq!(letter.subject, "Подарок");
        assert_eq!(letter.sender, "GM");
        assert_eq!(letter.time, 1_798_000_100);
        assert!(!letter.opened);
        let actions: Vec<&str> = state.events.iter().map(|e| e.action.as_str()).collect();
        assert_eq!(actions, vec!["deleted", "preserved"]);
        assert_eq!(state.events[0].subject, "Активка");
        assert_eq!(state.events[1].subject, "Подарок");
        assert_eq!(opened_attachment_count(&state), 0);

        // Текст и вложение должны оставаться в письме после его открытия.
        let mut data2 = Vec::new();
        let p1 = pkt(&mut data2, 4203, &payload_4203(&[r0.clone()]));
        let p2 = pkt(
            &mut data2,
            4205,
            &payload_4205(&r0, "Текст письма", Some((42_765, 25))),
        );
        let state2 = extract(&data2, &[p1, p2]).unwrap();
        let l = &state2.mails[0];
        assert!(l.opened);
        assert_eq!(l.body.as_deref(), Some("Текст письма"));
        assert_eq!(
            l.attachments,
            vec![MailAttachment {
                item_id: 42_765,
                count: 25
            }]
        );
        assert_eq!(opened_attachment_count(&state2), 1);
        assert_eq!(state2.count, Some(1));
    }

    fn opened_attachment_count(state: &MailState) -> usize {
        state.mails.iter().map(|m| m.attachments.len()).sum()
    }

    #[test]
    fn announce_flag_marks_full_mailbox() {
        let mut data = Vec::new();
        let mut announce = header_bytes();
        announce.push(0x10);
        let pkt1 = pkt(&mut data, 4201, &announce);
        let state = extract(&data, &[pkt1]).expect("флаг почты разобран");
        assert!(state.known);
        assert!(state.has_mail);
        assert!(state.full);
        assert_eq!(state.count, None);

        let mut data2 = Vec::new();
        let mut clear = header_bytes();
        clear.push(0x00);
        let pkt2 = pkt(&mut data2, 4201, &clear);
        let state2 = extract(&data2, &[pkt2]).unwrap();
        assert!(state2.has_mail);
        assert!(!state2.full);
    }

    #[test]
    fn announce_after_list_marks_snapshot_stale() {
        let mut data = Vec::new();
        let r0 = mail_record(0, 1_798_000_000, "Активка", "Crаg_Hack");
        let p1 = pkt(&mut data, 4203, &payload_4203(&[r0.clone()]));
        let mut announce = header_bytes();
        announce.push(0x00);
        let p2 = pkt(&mut data, 4201, &announce);
        let state = extract(&data, &[p1, p2]).unwrap();
        assert!(state.snapshot_stale);
        assert_eq!(state.count, Some(1));

        // Свежий список после уведомления снова актуален.
        let mut data2 = Vec::new();
        let p3 = pkt(&mut data2, 4201, &announce);
        let p4 = pkt(&mut data2, 4203, &payload_4203(&[r0]));
        let state2 = extract(&data2, &[p3, p4]).unwrap();
        assert!(!state2.snapshot_stale);
        assert_eq!(state2.count, Some(1));
    }

    #[test]
    fn incremental_chunk_keeps_list_and_applies_actions() {
        let r0 = mail_record(0, 1_798_000_000, "Активка", "GM");
        let r1 = mail_record(1, 1_798_000_100, "Подарок", "GM");
        let mut data1 = Vec::new();
        let p1 = pkt(&mut data1, 4203, &payload_4203(&[r0.clone(), r1]));
        let first = extract(&data1, &[p1]).expect("список почты");

        let mut data2 = Vec::new();
        let p2 = pkt(
            &mut data2,
            4205,
            &payload_4205(&r0, "Текст письма", Some((42_765, 25))),
        );
        let second = extract_incremental(Some(first), &data2, &[p2]).expect("почта после 4205");
        assert_eq!(second.count, Some(2));
        assert_eq!(second.mails.len(), 2);
        let opened = &second.mails[0];
        assert_eq!(opened.subject, "Активка");
        assert_eq!(opened.body.as_deref(), Some("Текст письма"));
        assert_eq!(
            opened.attachments,
            vec![MailAttachment {
                item_id: 42_765,
                count: 25
            }]
        );

        let mut data3 = Vec::new();
        let mut del = header_bytes();
        del.push(1);
        let p3 = pkt(&mut data3, 4209, &del);
        let third = extract_incremental(Some(second), &data3, &[p3]).expect("почта после 4209");
        assert_eq!(third.count, Some(1));
        assert_eq!(third.mails.len(), 1);
        assert_eq!(third.mails[0].subject, "Активка");
        assert_eq!(
            third.events.last().map(|e| e.action.as_str()),
            Some("deleted")
        );
        assert_eq!(
            third.events.last().map(|e| e.subject.as_str()),
            Some("Подарок")
        );
    }

    #[test]
    fn no_mail_packets_returns_none() {
        assert!(extract(&[], &[]).is_none());
    }
}
