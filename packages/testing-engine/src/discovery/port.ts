import type { DiscoveryInput, DiscoveryResult } from "@platform/contracts";

export interface AutonomousDiscoveryPort {
  discover(input: DiscoveryInput, context: { signal: AbortSignal; onProgress?: (steps: number) => Promise<void> }): Promise<DiscoveryResult>;
}

/**
 * A discovery attempt that ended without a broker result. `busy`: the broker had no capacity (backpressure, not a
 * fault). `unavailable`: the transport failed or the broker is cooling down. `invalid_result`: the reply broke the
 * contract. Other errors are treated as `unavailable`.
 */
export type DiscoveryPortFailure = "busy" | "unavailable" | "invalid_result";

export class DiscoveryPortError extends Error {
  /**
   * `detail`: for a refused reply, which checks failed, as schema paths and codes only ("result.candidates.0.title:
   * too_big (max 80)"), never the values, so the fallback warning can say why without carrying page text.
   */
  constructor(readonly failure: DiscoveryPortFailure, message: string, readonly notStarted = false, readonly detail: string[] = []) {
    super(message);
    this.name = "DiscoveryPortError";
  }
}
