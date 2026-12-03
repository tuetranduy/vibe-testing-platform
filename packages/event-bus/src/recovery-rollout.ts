import type { Redis } from "ioredis";
import { bounded } from "./bounded";

const key = (tenantId: string) => `browser-use:recovery:${tenantId}`;

/** The tenant's flag for the Browser Use recovery scout, apart from discovery's. A missing flag or a Redis outage is off. */
export async function recoveryEnabled(redis: Pick<Redis, "get"> | undefined, tenantId: string): Promise<boolean> {
  if (!redis) return false;
  return bounded(redis.get(key(tenantId)).then((value) => value === "1"), false);
}

export async function setRecoveryEnabled(
  redis: Pick<Redis, "set" | "del">, tenantId: string, enabled: boolean,
): Promise<void> {
  if (enabled) await redis.set(key(tenantId), "1");
  else await redis.del(key(tenantId));
}
