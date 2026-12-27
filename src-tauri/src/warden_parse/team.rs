//! Состав группы/рейда из команды `639` (`0x27f`) внутри опкода `34`.
//!
//! Тело пакета:
//! `[u16 cmd = 639][u32 количество][пары (u32 id персонажа, u32 порядковый номер)…]`.
//! Количество `0` означает, что персонаж вышел из группы. Клиент присылает
//! полный порядок участников при каждом изменении состава.

use serde::Serialize;

use super::frame::Pkt;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct TeamMember {
    pub id: u32,
    pub order: u32,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct TeamSnapshot {
    pub leader_id: Option<u32>,
    pub members: Vec<TeamMember>,
}

fn read_cu(b: &[u8], i: usize) -> Option<(usize, usize)> {
    let x = *b.get(i)?;
    if x < 0x80 {
        return Some((x as usize, i + 1));
    }
    if x < 0xC0 {
        let y = *b.get(i + 1)?;
        return Some(((((x & 0x3F) as usize) << 8) | y as usize, i + 2));
    }
    if x < 0xE0 {
        let y = b.get(i + 1..i + 4)?;
        return Some((
            (((x & 0x1F) as usize) << 24)
                | ((y[0] as usize) << 16)
                | ((y[1] as usize) << 8)
                | y[2] as usize,
            i + 4,
        ));
    }
    let y = b.get(i + 1..i + 5)?;
    Some((u32::from_be_bytes([y[0], y[1], y[2], y[3]]) as usize, i + 5))
}

/// Последний состав группы из потока. `None` — пакетов `639` в потоке не было.
pub fn extract(s2c: &[u8], packets: &[Pkt]) -> Option<TeamSnapshot> {
    let mut sorted: Vec<&Pkt> = packets.iter().filter(|p| p.opcode == 34).collect();
    sorted.sort_by_key(|p| p.offset);
    let mut last: Option<Vec<TeamMember>> = None;
    for p in sorted {
        let Some(body) = s2c.get(p.body..p.body + p.len) else {
            continue;
        };
        let Some((plen, q)) = read_cu(body, 0) else {
            continue;
        };
        if plen < 6 || q.checked_add(plen).map(|e| e > body.len()).unwrap_or(true) {
            continue;
        }
        let payload = &body[q..q + plen];
        if u16::from_le_bytes([payload[0], payload[1]]) != 639 {
            continue;
        }
        let count = u32::from_le_bytes([payload[2], payload[3], payload[4], payload[5]]) as usize;
        if count == 0 {
            last = Some(Vec::new());
            continue;
        }
        if count > 64 || plen < 6 + count * 8 {
            continue;
        }
        let mut members = Vec::with_capacity(count);
        for i in 0..count {
            let at = 6 + i * 8;
            let id = u32::from_le_bytes([
                payload[at],
                payload[at + 1],
                payload[at + 2],
                payload[at + 3],
            ]);
            let order = u32::from_le_bytes([
                payload[at + 4],
                payload[at + 5],
                payload[at + 6],
                payload[at + 7],
            ]);
            if id != 0 {
                members.push(TeamMember { id, order });
            }
        }
        members.sort_by_key(|m| m.order);
        last = Some(members);
    }
    last.map(|members| TeamSnapshot {
        leader_id: members.first().map(|m| m.id),
        members,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(s2c: &mut Vec<u8>, payload: &[u8]) -> Pkt {
        let mut body = Vec::new();
        if payload.len() < 0x80 {
            body.push(payload.len() as u8);
        } else {
            body.push(0x80 | ((payload.len() >> 8) as u8));
            body.push((payload.len() & 0xff) as u8);
        }
        body.extend_from_slice(payload);
        let mut pkt_body = vec![0x22];
        pkt_body.extend_from_slice(&body);
        let offset = s2c.len();
        s2c.extend_from_slice(&pkt_body);
        Pkt {
            offset,
            opcode: 34,
            body: offset + 1,
            len: body.len(),
            ts: Some(100.0),
            depth: 1,
        }
    }

    fn team_payload(members: &[(u32, u32)]) -> Vec<u8> {
        let mut p = vec![0x7f, 0x02];
        p.extend_from_slice(&(members.len() as u32).to_le_bytes());
        for &(id, order) in members {
            p.extend_from_slice(&id.to_le_bytes());
            p.extend_from_slice(&order.to_le_bytes());
        }
        p
    }

    #[test]
    fn reads_ordered_team_and_clears_on_zero() {
        let mut s2c = Vec::new();
        let p1 = packet(&mut s2c, &team_payload(&[(10, 1), (20, 0), (30, 2)]));
        let team = extract(&s2c, &[p1]).unwrap();
        assert_eq!(team.leader_id, Some(20));
        assert_eq!(
            team.members
                .iter()
                .map(|m| (m.id, m.order))
                .collect::<Vec<_>>(),
            vec![(20, 0), (10, 1), (30, 2)]
        );
        let p2 = packet(&mut s2c, &team_payload(&[]));
        let cleared = extract(&s2c, &[p2]).unwrap();
        assert_eq!(cleared.members.len(), 0);
        assert_eq!(cleared.leader_id, None);
    }

    #[test]
    fn no_team_packet_returns_none() {
        assert!(extract(&[], &[]).is_none());
    }
}
