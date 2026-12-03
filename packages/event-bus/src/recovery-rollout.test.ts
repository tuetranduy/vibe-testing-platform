import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoveryEnabled, setDiscoveryEnabled } from "./discovery-rollout";
import { recoveryEnabled, setRecoveryEnabled } from "./recovery-rollout";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/15";
let redis: Redis;
const tenant = `t_recovery_${Date.now().toString(36)}`;
beforeAll(() => { redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null }); });
afterAll(async () => {
  await redis.del(`browser-use:recovery:${tenant}`, `browser-use:enabled:${tenant}`);
  redis.disconnect();
});

describe("Browser Use recovery rollout", () => {
  it("recoveryEnabled is false by default and independent of discovery's key", async () => {
    expect(await recoveryEnabled(redis, tenant)).toBe(false);
    await setDiscoveryEnabled(redis, tenant, true);
    expect(await recoveryEnabled(redis, tenant)).toBe(false);
    await setRecoveryEnabled(redis, tenant, true);
    await setDiscoveryEnabled(redis, tenant, false);
    expect(await recoveryEnabled(redis, tenant)).toBe(true);
    expect(await discoveryEnabled(redis, tenant)).toBe(false);
    expect(await redis.exists(`browser-use:recovery:${tenant}`)).toBe(1);
    await setRecoveryEnabled(redis, tenant, false);
    expect(await recoveryEnabled(redis, tenant)).toBe(false);
  });

  it("is off without Redis or when Redis errors", async () => {
    expect(await recoveryEnabled(undefined, tenant)).toBe(false);
    const broken = { get: async () => { throw new Error("down"); } } as unknown as Pick<Redis, "get">;
    expect(await recoveryEnabled(broken, tenant)).toBe(false);
  });
});
