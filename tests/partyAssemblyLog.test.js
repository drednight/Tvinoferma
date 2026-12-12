// История сборок пати: новые сверху, старые вытесняются, запись переживает перезапуск.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  PARTY_ASSEMBLY_LOG_MAX,
  readPartyAssemblyLog,
  recordPartyAssemblyRun
} from '../js/modules/gameMacros/partyAssemblyLog.js';

beforeEach(() => {
  localStorage.clear();
});

describe('журнал сборок пати', () => {
  it('пишет новые записи сверху и ограничивает размер', () => {
    for (let i = 0; i < PARTY_ASSEMBLY_LOG_MAX + 5; i++) {
      recordPartyAssemblyRun({ ok: true, partyName: 'Пати', invited: i });
    }
    const list = readPartyAssemblyLog();
    expect(list).toHaveLength(PARTY_ASSEMBLY_LOG_MAX);
    expect(list[0].invited).toBe(PARTY_ASSEMBLY_LOG_MAX + 4);
    expect(list.at(-1).invited).toBe(5);
  });

  it('сохраняет ошибку и пропущенных', () => {
    recordPartyAssemblyRun({
      ok: false,
      partyName: 'Пати',
      invited: 1,
      skipped: ['Бета'],
      step: 'подтверждение у Беты',
      error: 'таймаут'
    });
    expect(readPartyAssemblyLog()[0]).toMatchObject({
      ok: false,
      invited: 1,
      skipped: ['Бета'],
      step: 'подтверждение у Беты',
      error: 'таймаут'
    });
  });
});
