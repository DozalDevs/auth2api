/**
 * The relay's one way to raise an alert (D-2914, D-5614): the same PostHog Error Tracking event the
 * app's captureReliabilityAlert sends (dozaldevs-app src/lib/alert-exception.ts): an `$exception`
 * named for the alert, fingerprinted by that name, with `alert_name`. PostHog groups it into one issue
 * with an owner. Never a Slack post, DM or file of its own.
 *
 * Never throws and never waits long: an alert that can't be sent is said on stderr, not raised.
 */

export interface PostHogAlertConfig {
  /** The PostHog project's write-only token (the app's production project). */
  "project-token": string;
  /** Default https://us.i.posthog.com. Tests point it at a stand-in. */
  host?: string;
}

export class ReliabilityAlerts {
  constructor(
    private readonly cfg: PostHogAlertConfig | undefined,
    private readonly send: typeof fetch = fetch,
  ) {}

  /** Sends one alert; resolves false (said on stderr) when it could not. */
  async capture(
    name: string,
    message: string,
    properties: Record<string, unknown> = {},
  ): Promise<boolean> {
    if (!this.cfg) {
      console.error(
        `[alert] ${name} not sent: notifications.posthog is not set: ${message}`,
      );
      return false;
    }
    const body = {
      api_key: this.cfg["project-token"],
      event: "$exception",
      distinct_id: "codex-relay",
      timestamp: new Date().toISOString(),
      properties: {
        ...properties,
        $exception_list: [
          {
            type: name,
            value: message,
            mechanism: { handled: true, synthetic: true },
          },
        ],
        alert_name: name,
        $exception_fingerprint: name,
        component: "codex-relay",
        $process_person_profile: false,
      },
    };
    try {
      const res = await this.send(
        `${this.cfg.host ?? "https://us.i.posthog.com"}/i/v0/e/`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) {
        console.error(
          `[alert] ${name} not sent: PostHog answered ${res.status}: ${message}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      console.error(
        `[alert] ${name} not sent: ${err?.name ?? "error"}: ${message}`,
      );
      return false;
    }
  }
}
