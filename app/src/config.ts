import os from 'node:os';

const num = (name: string, def: number) => {
  const v = process.env[name];
  return v === undefined || v === '' ? def : Number(v);
};

export const config = {
  port: num('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory',
  replicaId: process.env.REPLICA_ID ?? `${os.hostname()}-${process.pid}`,
  holdTtlSeconds: num('HOLD_TTL_SECONDS', 300),
  paymentUrl: process.env.PAYMENT_URL ?? 'http://localhost:4000',
  paymentTimeoutMs: num('PAYMENT_TIMEOUT_MS', 1500),
  leaseSeconds: num('LEASE_SECONDS', 15),
  sweepIntervalMs: num('SWEEP_INTERVAL_MS', 1000),
  recoveryIntervalMs: num('RECOVERY_INTERVAL_MS', 1000),
  allocMaxExpansions: num('ALLOC_MAX_EXPANSIONS', 20000),
  reserveMaxAttempts: num('RESERVE_MAX_ATTEMPTS', 4),
  idemWaitMs: num('IDEM_WAIT_MS', 30000),
  workersEnabled: (process.env.WORKERS ?? 'on') !== 'off',
};
