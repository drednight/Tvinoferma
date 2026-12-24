//! Характеристики своего персонажа из `cmd 50 (0x32)` внутри опкода 34.
//!
//! Раскладка проверена по окну «Характеристики» (как в PW Warden,
//! `docs/справка/характеристики_свои_2026-12-23.md`). Пакет приходит своему
//! клиенту, поэтому его можно однозначно привязать к запущенному персонажу
//! по PID потока. Неизвестные поля (крит. урон, скорость атаки, маг. защита)
//! не выдумываем — при обновлении карточки они сохраняют прежние значения.

use serde::Serialize;

use super::frame::Pkt;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfStats {
    pub level: u32,
    pub endurance: u32,
    pub intelligence: u32,
    pub strength: u32,
    pub agility: u32,
    pub hp: u32,
    pub mp: u32,
    pub level_bonus: u32,
    pub phys_attack: u32,
    pub phys_defense: u32,
    pub mag_attack: u32,
    pub crit_chance: u32,
    pub evasion: u32,
    pub accuracy: u32,
    pub pa: u32,
    pub pz: u32,
    pub morale: u32,
    pub phys_penetration: u32,
    pub mag_penetration: u32,
    pub pve_pa: u32,
    pub pve_pz: u32,
}

fn u32_at(b: &[u8], p: usize) -> u32 {
    b.get(p..p + 4)
        .map(|x| u32::from_le_bytes([x[0], x[1], x[2], x[3]]))
        .unwrap_or(0)
}

/// Последняя карточка своих характеристик в потоке `s2c`.
pub fn extract(s2c: &[u8], packets: &[Pkt]) -> Option<SelfStats> {
    let mut latest: Option<(f64, usize, SelfStats)> = None;
    for p in packets {
        if p.opcode != 34 || p.len < 24 {
            continue;
        }
        let Some(body) = s2c.get(p.body..p.body + p.len) else {
            continue;
        };
        let Some((size, q)) = pwcap::protocol::read_cuint(body, 0) else {
            continue;
        };
        if size as usize != p.len - q || q + 2 > body.len() {
            continue;
        }
        if u16::from_le_bytes([body[q], body[q + 1]]) != 50 {
            continue;
        }
        // Поля cmd 50 занимают 400 байт после команды.
        if q + 2 + 400 > body.len() {
            continue;
        }
        let f = |off: usize| u32_at(body, q + 2 + off);
        let stats = SelfStats {
            level: f(24),
            endurance: f(48),
            intelligence: f(52),
            strength: f(56),
            agility: f(60),
            hp: f(64),
            mp: f(72),
            level_bonus: f(392),
            phys_attack: f(104).max(f(108)),
            phys_defense: f(188),
            mag_attack: f(160).max(f(164)),
            crit_chance: f(12),
            evasion: f(192),
            accuracy: f(100),
            pa: f(4),
            pz: f(8),
            morale: f(36),
            phys_penetration: f(40),
            mag_penetration: f(44),
            pve_pa: f(28),
            pve_pz: f(32),
        };
        let ts = p.ts.unwrap_or(0.0);
        let newer = match &latest {
            Some((old_ts, old_off, _)) => {
                ts.total_cmp(old_ts).then_with(|| p.offset.cmp(old_off)) != std::cmp::Ordering::Less
            }
            None => true,
        };
        if newer {
            latest = Some((ts, p.offset, stats));
        }
    }
    latest.map(|(_, _, stats)| stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet_with_cmd50(fields: &[u8], ts: f64, offset: usize) -> (Vec<u8>, Pkt) {
        let mut payload = Vec::new();
        pwcap::protocol::write_cuint(fields.len() as u32, &mut payload);
        payload.extend_from_slice(fields);

        let mut s2c = vec![0x22];
        pwcap::protocol::write_cuint(payload.len() as u32, &mut s2c);
        let body_at = s2c.len();
        s2c.extend_from_slice(&payload);

        let pkt = Pkt {
            offset,
            opcode: 34,
            body: body_at,
            len: payload.len(),
            ts: Some(ts),
            depth: 1,
        };
        (s2c, pkt)
    }

    #[test]
    fn reads_own_stats_and_maps_card_fields() {
        let mut fields = vec![0u8; 2 + 400];
        fields[0] = 0x32;
        fields[1] = 0x00;
        let put = |f: &mut [u8], off: usize, v: u32| {
            f[2 + off..2 + off + 4].copy_from_slice(&v.to_le_bytes());
        };
        put(&mut fields, 4, 554); // ПА
        put(&mut fields, 8, 413); // ПЗ
        put(&mut fields, 12, 79); // крит %
        put(&mut fields, 24, 105); // уровень
        put(&mut fields, 28, 650); // урон по монстрам
        put(&mut fields, 32, 526); // защита от монстров
        put(&mut fields, 36, 10762); // боевой дух
        put(&mut fields, 40, 4218); // физ. пробивание
        put(&mut fields, 44, 821); // маг. пробивание
        put(&mut fields, 48, 133); // выносливость
        put(&mut fields, 52, 55); // интеллект
        put(&mut fields, 56, 109); // сила
        put(&mut fields, 60, 849); // ловкость
        put(&mut fields, 64, 99126); // HP
        put(&mut fields, 72, 5661); // MP
        put(&mut fields, 100, 33815); // меткость
        put(&mut fields, 104, 157898); // физ. атака мин
        put(&mut fields, 108, 169193); // физ. атака макс
        put(&mut fields, 160, 14038); // маг. атака мин
        put(&mut fields, 164, 15000); // маг. атака макс
        put(&mut fields, 188, 123205); // физ. защита
        put(&mut fields, 192, 7588); // уклонение
        put(&mut fields, 392, 72); // бонус к уровню
        let (s2c, pkt) = packet_with_cmd50(&fields, 10.0, 0);
        let r = extract(&s2c, &[pkt]).expect("характеристики не найдены");
        assert_eq!(r.level, 105);
        assert_eq!(r.pa, 554);
        assert_eq!(r.pz, 413);
        assert_eq!(r.hp, 99126);
        assert_eq!(r.mp, 5661);
        assert_eq!(r.phys_attack, 169193);
        assert_eq!(r.mag_attack, 15000);
        assert_eq!(r.phys_defense, 123205);
        assert_eq!(r.endurance, 133);
        assert_eq!(r.intelligence, 55);
        assert_eq!(r.strength, 109);
        assert_eq!(r.agility, 849);
        assert_eq!(r.crit_chance, 79);
        assert_eq!(r.evasion, 7588);
        assert_eq!(r.accuracy, 33815);
        assert_eq!(r.morale, 10762);
        assert_eq!(r.phys_penetration, 4218);
        assert_eq!(r.mag_penetration, 821);
        assert_eq!(r.pve_pa, 650);
        assert_eq!(r.pve_pz, 526);
        assert_eq!(r.level_bonus, 72);
    }

    #[test]
    fn takes_latest_card() {
        let mut first = vec![0u8; 2 + 400];
        first[0] = 0x32;
        first[2 + 64..2 + 68].copy_from_slice(&111u32.to_le_bytes());
        let mut second = vec![0u8; 2 + 400];
        second[0] = 0x32;
        second[2 + 64..2 + 68].copy_from_slice(&222u32.to_le_bytes());

        let (mut s2c, p1) = packet_with_cmd50(&first, 10.0, 10);
        let (s2c2, p2raw) = packet_with_cmd50(&second, 11.0, 20);
        let base = s2c.len();
        s2c.extend_from_slice(&s2c2);
        let p2 = Pkt {
            offset: base + p2raw.offset,
            body: base + p2raw.body,
            ..p2raw
        };
        let r = extract(&s2c, &[p1, p2]).expect("нет статистики");
        assert_eq!(r.hp, 222);
    }
}
