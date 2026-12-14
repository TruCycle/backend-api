import { checkReadiness, requiredMigrations } from './readiness';

describe('checkReadiness', () => {
  const expected = ['A1700000000001', 'B1700000000002'];

  it('is ready when every registered migration is applied', async () => {
    await expect(checkReadiness(async () => [{ name: 'A1700000000001' }, { name: 'B1700000000002' }], expected)).resolves.toBe(true);
  });

  it('is not ready when a registered migration is pending', async () => {
    await expect(checkReadiness(async () => [{ name: 'A1700000000001' }], expected)).resolves.toBe(false);
  });

  it('is not ready when the database cannot be queried', async () => {
    await expect(checkReadiness(async () => { throw new Error('connection refused'); }, expected)).resolves.toBe(false);
  });
});

describe('Readiness while handoff v2 migration 037 may be pending', () => {
  const HANDOFF = 'CreateHandoffTokensAndCustodyEvents1700000000037';
  const registered = ['A1700000000001', 'B1700000000002', HANDOFF];
  const on = { HANDOFF_V2_ENABLED: 'true', HANDOFF_TOKEN_SECRET: 'k'.repeat(48) };
  const ledger = (...names: string[]) => async () => names.map((name) => ({ name }));

  it('does not require 037 while the flag is off', async () => {
    expect(requiredMigrations(registered, {})).toEqual(['A1700000000001', 'B1700000000002']);
    await expect(checkReadiness(ledger('A1700000000001', 'B1700000000002'), requiredMigrations(registered, {}))).resolves.toBe(true);
  });

  it('counts the flag as off without a valid secret', () => {
    expect(requiredMigrations(registered, { HANDOFF_V2_ENABLED: 'true' })).not.toContain(HANDOFF);
  });

  it('is not ready with the flag on and 037 pending', async () => {
    expect(requiredMigrations(registered, on)).toEqual(registered);
    await expect(checkReadiness(ledger('A1700000000001', 'B1700000000002'), requiredMigrations(registered, on))).resolves.toBe(false);
  });

  it('is still not ready with the flag off when a different migration is pending', async () => {
    await expect(checkReadiness(ledger('A1700000000001', HANDOFF), requiredMigrations(registered, {}))).resolves.toBe(false);
  });

  it('is ready with the flag on once 037 is applied', async () => {
    await expect(checkReadiness(ledger(...registered), requiredMigrations(registered, on))).resolves.toBe(true);
  });
});

describe('Readiness while reporting outbox migration 040 may be pending', () => {
  const OUTBOX = 'CreateReportingOutbox1700000000040';
  const registered = ['A1700000000001', 'B1700000000002', OUTBOX];
  const on = { COUNCIL_REPORTING_OUTBOX_ENABLED: 'true' };
  const ledger = (...names: string[]) => async () => names.map((name) => ({ name }));

  it('does not require 040 while the flag is off', async () => {
    expect(requiredMigrations(registered, {})).toEqual(['A1700000000001', 'B1700000000002']);
    await expect(checkReadiness(ledger('A1700000000001', 'B1700000000002'), requiredMigrations(registered, {}))).resolves.toBe(true);
  });

  it('counts non-"true" flag values as off', () => {
    expect(requiredMigrations(registered, { COUNCIL_REPORTING_OUTBOX_ENABLED: '1' })).not.toContain(OUTBOX);
    expect(requiredMigrations(registered, { COUNCIL_REPORTING_OUTBOX_ENABLED: 'false' })).not.toContain(OUTBOX);
  });

  it('is not ready with the flag on and 040 pending', async () => {
    expect(requiredMigrations(registered, on)).toEqual(registered);
    await expect(checkReadiness(ledger('A1700000000001', 'B1700000000002'), requiredMigrations(registered, on))).resolves.toBe(false);
  });

  it('is ready with the flag on once 040 is applied', async () => {
    await expect(checkReadiness(ledger(...registered), requiredMigrations(registered, on))).resolves.toBe(true);
  });

  it('gates 040 independently from HANDOFF_V2_ENABLED', () => {
    const both = [...registered, 'CreateHandoffTokensAndCustodyEvents1700000000037'];
    const handoffOnly = { HANDOFF_V2_ENABLED: 'true', HANDOFF_TOKEN_SECRET: 'k'.repeat(48) };
    expect(requiredMigrations(both, handoffOnly)).not.toContain(OUTBOX);
    expect(requiredMigrations(both, on)).toContain(OUTBOX);
    expect(requiredMigrations(both, on)).not.toContain('CreateHandoffTokensAndCustodyEvents1700000000037');
  });
});
