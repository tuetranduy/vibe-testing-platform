const REDIS_TIMEOUT_MS = 1_000;

/** The fallback when Redis fails or takes longer than a second. */
export async function bounded<T>(work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), REDIS_TIMEOUT_MS); })]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
