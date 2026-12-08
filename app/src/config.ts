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
  /** how long a replica owns an order it is driving; kept short so a crash is noticed fast */
  leaseSeconds: num('LEASE_SECONDS', 4),
  /** while driving an order, renew its lease this often (well inside leaseSeconds) */
  leaseRenewMs: num('LEASE_RENEW_MS', 1000),
  sweepIntervalMs: num('SWEEP_INTERVAL_MS', 1000),
  recoveryIntervalMs: num('RECOVERY_INTERVAL_MS', 1000),
  allocMaxExpansions: num('ALLOC_MAX_EXPANSIONS', 20000),
  /** wall-time budget for one allocation search (it runs on the event loop) */
  allocMaxMs: num('ALLOC_MAX_MS', 25),
  reserveMaxAttempts: num('RESERVE_MAX_ATTEMPTS', 4),
  idemWaitMs: num('IDEM_WAIT_MS', 30000),
  /** assumed cost of one parcel, used only to put a price on parcels saved */
  parcelCostMinor: num('PARCEL_COST_MINOR', 800),
  /** warn when an order has been PAYMENT_UNKNOWN this long: the provider is not answering, and its stock stays held */
  unknownAlertSeconds: num('UNKNOWN_ALERT_SECONDS', 120),
  workersEnabled: (process.env.WORKERS ?? 'on') !== 'off',
};
