import type { Config } from 'jest';

// HTTP-level security tests (test/security). They boot a Nest test app on a
// loopback port with supertest, which the unit-test safety runner forbids, so
// they run under their own config. No database, no external network.
const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test/security'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  testMatch: ['<rootDir>/test/security/*.spec.ts'],
  moduleNameMapper: { '^src/(.*)$': '<rootDir>/src/$1' },
  clearMocks: true,
};

export default config;
