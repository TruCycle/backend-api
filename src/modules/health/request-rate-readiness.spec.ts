import { ServiceUnavailableException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import { ReadinessController } from './readiness.controller';
import { withoutDisabledRequestRateMigration } from './request-rate-readiness';

const RATE = 'CreateRequestRateCounters1700000000038';
const registeredMigrationNames = ['A1700000000001', 'CreateHandoffTokensAndCustodyEvents1700000000037', RATE];
// Unit runs may not import migration modules; the controller sees this registry instead.
jest.mock('../../database/migration-registry', () => ({
  registeredMigrationNames: ['A1700000000001', 'CreateHandoffTokensAndCustodyEvents1700000000037', 'CreateRequestRateCounters1700000000038'],
}));
const saved = { ...process.env };

describe('readiness and the request rate counter migration', () => {
  afterEach(() => { process.env = { ...saved }; });

  it('requires migration 038 only while REQUEST_RATE_LIMITS is set', () => {
    expect(withoutDisabledRequestRateMigration(['A1700000000001', RATE], {})).toEqual(['A1700000000001']);
    expect(withoutDisabledRequestRateMigration(['A1700000000001', RATE], { REQUEST_RATE_LIMITS: ' ' })).toEqual(['A1700000000001']);
    expect(withoutDisabledRequestRateMigration(['A1700000000001', RATE], { REQUEST_RATE_LIMITS: '{}' })).toEqual(['A1700000000001', RATE]);
  });

  it('keeps /health/ready green before 038 is applied while the limits are off, and red once they are on', async () => {
    const ledger = registeredMigrationNames.filter((name) => name !== RATE).map((name) => ({ name }));
    const controller = new ReadinessController({ query: async () => ledger } as unknown as DataSource);
    delete process.env.REQUEST_RATE_LIMITS;
    await expect(controller.ready()).resolves.toEqual({ ready: true });
    process.env.REQUEST_RATE_LIMITS = '{}';
    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('still requires every other migration', async () => {
    const ledger = registeredMigrationNames.slice(1).map((name) => ({ name }));
    delete process.env.REQUEST_RATE_LIMITS;
    await expect(new ReadinessController({ query: async () => ledger } as unknown as DataSource).ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
