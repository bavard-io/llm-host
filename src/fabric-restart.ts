// Relaunch policy for the supervised fabric service (spec 007 T069).
// A service that keeps dying during startup must not be relaunched every second forever: each attempt starts
// interpreters, so an endless loop exhausts memory. Quick exits back off and then stop; a healthy run resets the count.
export const HEALTHY_UPTIME_MS = 120_000;
export const MAX_QUICK_EXITS = 6;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

export class FabricRestartPolicy {
  private quickExits = 0;

  get gaveUp(): boolean {
    return this.quickExits >= MAX_QUICK_EXITS;
  }

  /** Delay before the next launch, or null when the service should stay down. */
  onExit(uptimeMs: number): number | null {
    this.quickExits = uptimeMs >= HEALTHY_UPTIME_MS ? 0 : this.quickExits + 1;
    if (this.gaveUp) return null;
    return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, this.quickExits - 1));
  }
}
