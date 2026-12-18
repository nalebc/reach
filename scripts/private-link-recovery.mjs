import { ownsServeRoute, assertUnusedPort } from "./tailscale.mjs";

// Recover only our private route; never replace another service or enable Funnel.
export class PrivateLinkRecovery {
  constructor({
    origin,
    target,
    inspect,
    probe,
    restart,
    available,
    report = () => {},
    now = Date.now,
    owns = ownsServeRoute,
  }) {
    Object.assign(this, {
      origin,
      target,
      inspect,
      probe,
      restart,
      available,
      report,
      now,
      owns,
    });
    this.port = Number(new URL(origin).port || 443);
    this.verified = false;
    this.busy = false;
    this.stopped = false;
    this.nextRestart = 0;
    this.attempt = 0;
    this.misses = 0;
    this.message = "";
  }
  unavailable(message) {
    if (this.stopped) return;
    this.verified = false;
    this.available(false);
    if (message !== this.message) this.report(message);
    this.message = message;
  }
  // The route is daemon state, so one failed status read (a slow or
  // mismatched CLI) says nothing about it. Two in a row do.
  miss(message) {
    this.misses++;
    if (this.misses >= 2) this.unavailable(message);
  }
  async check() {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      let config;
      try {
        config = await this.inspect();
      } catch (error) {
        if (/Tailscale is stopped\b/i.test(error.message)) {
          this.unavailable("Tailscale is stopped. Reconnect it on this computer. Reach will check again automatically.");
          return;
        }
        // A stalled CLI can coexist with working Serve traffic. Only preserve
        // an already verified route. A probe must never grant or resume access.
        if (!this.stopped && this.verified && this.misses && this.probe) {
          let healthy = false;
          try { healthy = await this.probe(); } catch {}
          if (this.stopped) return;
          if (healthy) {
            const warning = "Tailscale status unavailable. The private link still reaches this Reach instance.";
            if (this.message !== warning) this.report(warning);
            this.message = warning;
            return;
          }
        }
        throw error;
      }
      if (this.stopped) return;
      if (this.owns(config, this.origin, this.target)) {
        this.misses = 0;
        this.verified = true;
        this.available(true);
        if (this.message) this.report("Private Tailscale connection restored.");
        this.message = "";
        this.attempt = 0;
        return;
      }
      this.verified = false;
      this.miss("Private link interrupted. Reconnecting; your local sessions are still running.");
      if (this.misses < 2) return;
      assertUnusedPort(config, this.port);
      if (this.now() < this.nextRestart) return;
      this.nextRestart =
        this.now() + Math.min(30000, 15000 * 2 ** Math.min(this.attempt++, 1));
      await this.restart();
    } catch (error) {
      this.miss(error.message);
    } finally {
      this.busy = false;
    }
  }
  stop() {
    this.stopped = true;
  }
}
