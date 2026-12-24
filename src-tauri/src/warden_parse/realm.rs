//! Небо (realm / «небеса») своего персонажа из `cmd 8`, `cmd 373` и `cmd 374`.
//!
//! В `SELF_INFO_1` (cmd 8) уровень неба лежит в `state2`-расширении, если
//! выставлен бит `REALM` (0x8). `REALM_EXP` (cmd 373) приносит текущее и
//! дневное духовное знание, а `REALM_LEVEL` (cmd 374) — повышение уровня
//! неба (учитываем только свой WID). Уровень неба — 1…100: 10 небес по
//! 10 подуровней.

use serde::Serialize;

use super::frame::Pkt;

const CMD_SELF_INFO_1: u16 = 8;
const CMD_REALM_EXP: u16 = 373;
const CMD_REALM_LEVEL: u16 = 374;

const STATE2_TITLE: u32 = 0x2;
const STATE2_REINCARNATION: u32 = 0x4;
const STATE2_REALM: u32 = 0x8;

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RealmInfo {
    /// Уровень неба 1…100 (0 — ещё не определён).
    pub level: u32,
    /// Накопленное духовное знание в текущем уровне неба.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exp: Option<u32>,
    /// Дневное (дополнительное) духовное знание, если пришло в пакете.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receive_exp: Option<u32>,
}

fn read_u32(b: &[u8], p: usize) -> Option<u32> {
    let x = b.get(p..p + 4)?;
    Some(u32::from_le_bytes([x[0], x[1], x[2], x[3]]))
}

/// Поля серверной команды из опкода 34: тело — `[cuint размер][u16 cmd][поля]`.
fn cmd_fields<'a>(s2c: &'a [u8], p: &Pkt) -> Option<(u16, &'a [u8])> {
    if p.opcode != 34 || p.len < 4 {
        return None;
    }
    let body = s2c.get(p.body..p.body + p.len)?;
    let (size, q) = pwcap::protocol::read_cuint(body, 0)?;
    if size as usize != p.len - q || q + 2 > body.len() {
        return None;
    }
    let cmd = u16::from_le_bytes([body[q], body[q + 1]]);
    Some((cmd, body.get(q + 2..)?))
}

/// Сколько байт занимают поля `state` перед `state2`-полями в `SELF_INFO_1`.
///
/// Раскладка совпадает с клиентом: `ADV_MODE`, `SHAPE`, `EMOTE`,
/// `EXTEND_PROPERTY`, служебное поле `0x8000`, фракция, `BOOTH`, эффекты,
/// `PARIAH`, транспорт, связка, супруг, отключённая экипировка, `PLAYERFORCE`,
/// мультиобъектные эффекты и страна. `STATE_FASHION_MODE` (0x2000) пишет
/// один байт уже после `state2` и здесь не учитывается.
fn state_fields_len(state: u32, ext: &[u8]) -> Option<usize> {
    let mut pos = 0usize;
    let skip = |pos: &mut usize, n: usize| -> Option<()> {
        *pos = pos.checked_add(n)?;
        if *pos > ext.len() {
            None
        } else {
            Some(())
        }
    };

    if state & 0x0000_0400 != 0 {
        skip(&mut pos, 8)?;
    }
    if state & 0x0000_0001 != 0 {
        skip(&mut pos, 1)?;
    }
    if state & 0x0000_0002 != 0 {
        skip(&mut pos, 1)?;
    }
    if state & 0x0000_0040 != 0 {
        // extend_state..extend_state9 (9 DWORD)
        skip(&mut pos, 36)?;
    }
    // Новое четырёхбайтовое поле состояния (встречается у персонажей с
    // 0x8000 до фракции).
    if state & 0x0000_8000 != 0 {
        skip(&mut pos, 4)?;
    }
    if state & 0x0000_0800 != 0 {
        // idFaction: int + char
        skip(&mut pos, 5)?;
    }
    if state & 0x0000_1000 != 0 {
        skip(&mut pos, 1)?;
    }
    if state & 0x0001_0000 != 0 {
        let count = *ext.get(pos)? as usize;
        skip(&mut pos, 1 + count * 2)?;
    }
    if state & 0x0000_0008 != 0 {
        skip(&mut pos, 1)?;
    }
    if state & 0x0008_0000 != 0 {
        skip(&mut pos, 6)?;
    }
    if state & 0x0010_0000 != 0 {
        skip(&mut pos, 5)?;
    }
    if state & 0x0080_0000 != 0 {
        skip(&mut pos, 4)?;
    }
    if state & 0x0800_0000 != 0 {
        skip(&mut pos, 8)?;
    }
    if state & 0x2000_0000 != 0 {
        skip(&mut pos, 4)?;
    }
    if state & 0x4000_0000 != 0 {
        let count = read_u32(ext, pos)? as usize;
        skip(&mut pos, 4)?;
        skip(&mut pos, count.checked_mul(5)?)?;
    }
    if state & 0x8000_0000 != 0 {
        skip(&mut pos, 4)?;
    }
    Some(pos)
}

/// Уровень неба из `SELF_INFO_1` (cmd 8). `None`, если бит REALM не выставлен.
fn realm_from_self_info(rest: &[u8]) -> Option<u32> {
    if rest.len() < 38 {
        return None;
    }
    let state = read_u32(rest, 30)?;
    let state2 = read_u32(rest, 34)?;
    if state2 & STATE2_REALM == 0 {
        return None;
    }
    let ext = rest.get(38..)?;
    let mut pos = state_fields_len(state, ext)?;
    if state2 & STATE2_TITLE != 0 {
        pos = pos.checked_add(2)?;
    }
    if state2 & STATE2_REINCARNATION != 0 {
        pos = pos.checked_add(1)?;
    }
    let level = *ext.get(pos)? as u32;
    (1..=100).contains(&level).then_some(level)
}

/// Уровень неба, духовное знание и его дневная часть из потока `s2c`.
pub fn extract(s2c: &[u8], packets: &[Pkt], observer: u32) -> Option<RealmInfo> {
    let mut ps: Vec<&Pkt> = packets.iter().filter(|p| p.opcode == 34).collect();
    ps.sort_by_key(|p| p.offset);

    let mut level: Option<(usize, u32)> = None;
    let mut exp: Option<(usize, u32, u32)> = None;

    for p in ps {
        let Some((cmd, fields)) = cmd_fields(s2c, p) else {
            continue;
        };
        match cmd {
            CMD_SELF_INFO_1 => {
                if let Some(lvl) = realm_from_self_info(fields) {
                    if level.is_none_or(|(off, _)| p.offset >= off) {
                        level = Some((p.offset, lvl));
                    }
                }
            }
            CMD_REALM_EXP => {
                if fields.len() >= 12 {
                    let Some(value) = read_u32(fields, 0) else {
                        continue;
                    };
                    let Some(receive) = read_u32(fields, 4) else {
                        continue;
                    };
                    if exp.is_none_or(|(off, _, _)| p.offset >= off) {
                        exp = Some((p.offset, value, receive));
                    }
                }
            }
            CMD_REALM_LEVEL => {
                if observer != 0 && fields.len() >= 5 {
                    let role = read_u32(fields, 0).unwrap_or(0);
                    let lvl = fields[4] as u32;
                    if role == observer && (1..=100).contains(&lvl) {
                        if level.is_none_or(|(off, _)| p.offset >= off) {
                            level = Some((p.offset, lvl));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if level.is_none() && exp.is_none() {
        return None;
    }
    let (level_value, exp_value, receive_value) = match (level, exp) {
        (Some((lo, lvl)), Some((eo, value, receive))) => {
            // Если после последнего пакета опыта был ап уровня, опыт нового
            // уровня ещё не приходил — считаем его нулевым.
            if lo > eo {
                (lvl, Some(0), Some(0))
            } else {
                (lvl, Some(value), Some(receive))
            }
        }
        (Some((_, lvl)), None) => (lvl, None, None),
        (None, Some((_, value, receive))) => (0, Some(value), Some(receive)),
        (None, None) => return None,
    };
    Some(RealmInfo {
        level: level_value,
        exp: exp_value,
        receive_exp: receive_value,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields_with_cmd(cmd: u16, body: &[u8]) -> Vec<u8> {
        let mut fields = vec![0u8; 2 + body.len()];
        fields[0..2].copy_from_slice(&cmd.to_le_bytes());
        fields[2..].copy_from_slice(body);
        fields
    }

    fn push_cmd(s2c: &mut Vec<u8>, cmd: u16, body: &[u8], offset: usize) -> Pkt {
        let fields = fields_with_cmd(cmd, body);
        let mut payload = Vec::new();
        pwcap::protocol::write_cuint(fields.len() as u32, &mut payload);
        payload.extend_from_slice(&fields);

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

    fn self_info(state: u32, state2: u32, ext: &[u8]) -> Vec<u8> {
        let mut out = vec![0u8; 38];
        out[30..34].copy_from_slice(&state.to_le_bytes());
        out[34..38].copy_from_slice(&state2.to_le_bytes());
        out.extend_from_slice(ext);
        out
    }

    #[test]
    fn reads_realm_level_from_self_info_state2() {
        // state: 0x8000 (4 байта), фракция (5), PLAYERFORCE (4).
        // state2: TITLE (2), REINCARNATION (1), REALM (1), остальное не важно.
        let mut ext = Vec::new();
        ext.extend_from_slice(&123u32.to_le_bytes());
        ext.extend_from_slice(&[1, 2, 3, 4, 5]);
        ext.extend_from_slice(&1004u32.to_le_bytes());
        ext.extend_from_slice(&6802u16.to_le_bytes());
        ext.push(2);
        ext.push(30);
        ext.extend_from_slice(&[0; 16]);
        let body = self_info(0x2000_a800, 0x803ce, &ext);
        let mut s2c = Vec::new();
        let p = push_cmd(&mut s2c, CMD_SELF_INFO_1, &body, 0);
        let info = extract(&s2c, &[p], 0x7b60e130).expect("небо не найдено");
        assert_eq!(info.level, 30);
    }

    #[test]
    fn reads_realm_exp_and_level_up_packets() {
        let mut ext = Vec::new();
        ext.extend_from_slice(&123u32.to_le_bytes());
        ext.extend_from_slice(&[1, 2, 3, 4, 5]);
        ext.extend_from_slice(&1004u32.to_le_bytes());
        ext.extend_from_slice(&6802u16.to_le_bytes());
        ext.push(0);
        ext.push(45);
        let self_body = self_info(0x2000_a800, 0x000803ce, &ext);

        let mut exp_body = vec![0u8; 12];
        exp_body[0..4].copy_from_slice(&777u32.to_le_bytes());
        exp_body[4..8].copy_from_slice(&55u32.to_le_bytes());

        let mut level_body = vec![0u8; 5];
        level_body[0..4].copy_from_slice(&0x7b60_e130u32.to_le_bytes());
        level_body[4] = 46;

        let mut s2c = Vec::new();
        let packets = vec![
            push_cmd(&mut s2c, CMD_SELF_INFO_1, &self_body, 0),
            push_cmd(&mut s2c, CMD_REALM_EXP, &exp_body, 100),
            push_cmd(&mut s2c, CMD_REALM_LEVEL, &level_body, 200),
        ];
        let info = extract(&s2c, &packets, 0x7b60_e130).expect("небо не найдено");
        assert_eq!(info.level, 46);
        assert_eq!(info.exp, Some(0), "после апа опыт нового уровня обнуляется");
        assert_eq!(info.receive_exp, Some(0));

        // Чужой уровень неба игнорируется.
        let mut other_body = vec![0u8; 5];
        other_body[0..4].copy_from_slice(&0x1234_5678u32.to_le_bytes());
        other_body[4] = 90;
        let mut s2c2 = Vec::new();
        let packets2 = vec![
            push_cmd(&mut s2c2, CMD_SELF_INFO_1, &self_body, 0),
            push_cmd(&mut s2c2, CMD_REALM_LEVEL, &other_body, 100),
        ];
        assert_eq!(
            extract(&s2c2, &packets2, 0x7b60_e130).expect("небо").level,
            45
        );
    }
}
