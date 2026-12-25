/**
 * The go-ahead guard: on a relay shared by agents, CI and people, calls on a
 * guarded key go through only with a go-ahead. A go-ahead is one of
 *
 * - a live one for one agent run, set by the operator with an admin call
 *   (agent, expiry, request cap), named by the caller label's `/go:<agent>`; or
 * - a standing one for a known caller (CI, a local dev stack, a system job,
 *   a teammate's own key), matched by key name or caller-label prefix, with a
 *   weekly request cap.
 *
 * - a daily one for any other agent run, when `agent-daily-cap` is set: a
 *   caller label's `/go:<agent>` with no live go-ahead of its own gets that
 *   many requests per UTC day, counted per agent, so a test run needs no
 *   hand-off. Going over refuses only that agent until the next UTC day.
 *   `agents-daily-total-cap` (required with it) caps all those agents
 *   together; once it is spent, every budgeted agent is refused until the
 *   next UTC day. Labels are client-set, so the total is what bounds spend.
 *
 * A go-ahead that has ended counts for nothing: its agent is back on the daily
 * budget.
 *
 * Caller labels are set by the client, so this stops callers that forget or
 * skip a go-ahead, not one that forges a label. That is why every standing
 * entry, production's included, carries a weekly cap: a forged label can at
 * most use that entry's week.
 *
 * Anything else is refused with a message saying why and who to ask. Off
 * unless `go-guard.enabled` is true, so one config switch turns it back off.
 *
 * Request counts are saved to a small file (`countsFile`) a few seconds after
 * they change and read back at start, so a restart or deploy keeps them. The
 * first refusal for each go-ahead or standing entry in a period calls
 * `onLimit` with a `LimitNotice`, which the server raises as one PostHog
 * Error Tracking alert (D-5614), never a Slack post.
 */

import fs from "fs";
import {
  CI_HOLD_AT_PERCENT,
  TEST_HOLD_AT_WEEKLY_PERCENT,
  AccountUsage,
  hireTestRun,
  usageHold,
} from "./five-hour-hold";

/** A hiring test makes 9 to 14 calls (Dec 24); a day of them measured far below this. Past either, look. */
export const CI_KEY_RUN_CALLS = 40;
export const CI_KEY_DAILY_CALLS = 400;

/** Which limit refused a call, for the operator's alert. Carries no "who to ask": that is for the refused caller. */
export interface LimitNotice {
  limit:
    | "go-ahead"
    | "standing-weekly"
    | "agent-daily"
    | "agents-daily-total"
    | "five-hour-hold"
    | "ci-key";
  /** The agent label or standing entry name the limit belongs to. */
  who: string;
  cap: number;
}

/**
 * One PostHog issue per kind of limit, so the first refusal of a new kind opens
 * its own issue instead of adding to an older one.
 */
export function limitAlertName(n: LimitNotice): string {
  return `relay_go_guard_limit_reached_${n.limit.replace(/-/g, "_")}`;
}

/** One plain line for the alert, naming who and which limit, with no one to ask. */
export function limitNoticeText(n: LimitNotice): string {
  switch (n.limit) {
    case "ci-key":
      return n.cap
        ? `One hiring test run on the shared relay, or the day, passed ${n.cap} calls with the hiring test's key (${n.who}): check who is using it.`
        : `The hiring test's key on the shared relay was used outside a hiring test run (${n.who}): check who is using it.`;
    case "five-hour-hold":
      return `The ChatGPT account on the shared relay reached the ${n.cap}% line, so ${n.who} are held until it resets.`;
    case "go-ahead":
      return `"${n.who}" used all ${n.cap} requests of its go-ahead on the shared relay.`;
    case "standing-weekly":
      return `"${n.who}" reached its ${n.cap} requests for this week (UTC) on the shared relay.`;
    case "agent-daily":
      return `"${n.who}" used its ${n.cap} requests for today (UTC) on the shared relay.`;
    case "agents-daily-total":
      return `Agent runs on the shared relay used all ${n.cap} requests they share for today (UTC); "${n.who}" was the first refused.`;
  }
}

export interface GoAhead {
  /** The name in the caller label's `/go:<agent>`. */
  agent: string;
  /** ISO time after which the go-ahead no longer lets calls through. */
  until: string;
  /** Requests this go-ahead lets through in total. */
  cap: number;
  /** Lets this agent past the hold on agents' tests, up to CI's line, while the go-ahead is live. */
  "past-hold"?: boolean;
}

export interface StandingGoAhead {
  /** Who this is, in plain words, for the admin list and log lines. */
  name: string;
  /** Matches calls on this key name. */
  key?: string;
  /** Matches calls whose caller label starts with this. */
  "caller-prefix"?: string;
  /** Requests allowed per UTC week (Monday start). Every standing entry has one. */
  "weekly-cap": number;
}

export interface GoGuardConfig {
  enabled: boolean;
  /** Key names whose calls need a go-ahead. Other keys pass unless a standing entry caps them. */
  "guarded-keys": string[];
  /** Who to ask, shown in every refusal. */
  "ask-whom": string;
  standing: StandingGoAhead[];
  "go-aheads": GoAhead[];
  /** Requests per UTC day for each agent label with no go-ahead of its own; unset means none. */
  "agent-daily-cap"?: number;
  /** Requests per UTC day for all those agents together, so many runaway agents at once stay bounded. */
  "agents-daily-total-cap"?: number;
}

export type GoGuardVerdict =
  | { allow: true; via: string }
  | { allow: false; status: 403 | 429; message: string };

const GO_RE = /\/go:([A-Za-z0-9._-]+)/;

export function goAgentOf(caller: string | undefined): string | undefined {
  return caller?.match(GO_RE)?.[1];
}

export function weekStart(now: number): string {
  const d = new Date(now);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export function validateGoGuard(raw: unknown): GoGuardConfig | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== "object") throw new Error("go-guard must be a mapping");
  const r = raw as Record<string, unknown>;
  const list = (v: unknown, where: string): unknown[] => {
    if (v == null) return [];
    if (!Array.isArray(v)) throw new Error(`go-guard.${where} must be a list`);
    return v;
  };
  const posInt = (v: unknown, where: string): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1)
      throw new Error(`go-guard.${where} must be a whole number above 0`);
    return v;
  };
  const standing = list(r.standing, "standing").map((s, i) => {
    const e = s as Record<string, unknown>;
    if (typeof e?.name !== "string" || !e.name)
      throw new Error(`go-guard.standing[${i}].name is required`);
    if (typeof e.key !== "string" && typeof e["caller-prefix"] !== "string")
      throw new Error(`go-guard.standing[${i}] needs key or caller-prefix`);
    return {
      name: e.name,
      ...(typeof e.key === "string" && { key: e.key }),
      ...(typeof e["caller-prefix"] === "string" && {
        "caller-prefix": e["caller-prefix"],
      }),
      "weekly-cap": posInt(e["weekly-cap"], `standing[${i}].weekly-cap`),
    } as StandingGoAhead;
  });
  const goAheads = list(r["go-aheads"], "go-aheads").map((g, i) =>
    validateGoAhead(g, `go-aheads[${i}]`),
  );
  if ((r["agent-daily-cap"] != null) !== (r["agents-daily-total-cap"] != null))
    throw new Error(
      "go-guard.agent-daily-cap and go-guard.agents-daily-total-cap must be set together: add the missing one (the total is all budgeted agents' requests per UTC day), or remove both",
    );
  return {
    enabled: r.enabled === true,
    "guarded-keys": list(r["guarded-keys"], "guarded-keys").map(String),
    "ask-whom":
      typeof r["ask-whom"] === "string" && r["ask-whom"]
        ? r["ask-whom"]
        : "the relay's operator",
    standing,
    "go-aheads": goAheads,
    ...(r["agent-daily-cap"] != null && {
      "agent-daily-cap": posInt(r["agent-daily-cap"], "agent-daily-cap"),
    }),
    ...(r["agents-daily-total-cap"] != null && {
      "agents-daily-total-cap": posInt(
        r["agents-daily-total-cap"],
        "agents-daily-total-cap",
      ),
    }),
  };
}

export function validateGoAhead(g: unknown, where = "go-ahead"): GoAhead {
  const e = g as Record<string, unknown>;
  if (typeof e?.agent !== "string" || !/^[A-Za-z0-9._-]+$/.test(e.agent))
    throw new Error(`${where}.agent must be letters, digits, . _ or -`);
  if (typeof e.until !== "string" || Number.isNaN(Date.parse(e.until)))
    throw new Error(`${where}.until must be an ISO time`);
  if (typeof e.cap !== "number" || !Number.isInteger(e.cap) || e.cap < 1)
    throw new Error(`${where}.cap must be a whole number above 0`);
  const pastHold = e["past-hold"];
  if (pastHold !== undefined && typeof pastHold !== "boolean")
    throw new Error(`${where}.past-hold must be true or false`);
  return {
    agent: e.agent,
    until: new Date(e.until).toISOString(),
    cap: e.cap,
    ...(pastHold && { "past-hold": true }),
  };
}

interface SavedCounts {
  used: Record<string, number>;
  week: string;
  weekly: Record<string, number>;
  day?: string;
  daily?: Record<string, number>;
}

export class GoGuard {
  private used = new Map<string, number>();
  private weekly = new Map<string, number>();
  private week = "";
  private daily = new Map<string, number>();
  private day = "";
  private alerted = new Set<string>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private config: GoGuardConfig,
    private opts: {
      persist?: (c: GoGuardConfig) => void;
      now?: () => number;
      /** Where request counts are kept across restarts. */
      countsFile?: string;
      /** Told once per go-ahead or standing entry per period when a call is refused for its limit. */
      onLimit?: (notice: LimitNotice) => void;
    } = {},
  ) {
    this.loadCounts();
  }

  private loadCounts(): void {
    const file = this.opts.countsFile;
    if (!file || !fs.existsSync(file)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as SavedCounts;
      this.used = new Map(Object.entries(saved.used ?? {}));
      this.week = saved.week ?? "";
      this.weekly = new Map(Object.entries(saved.weekly ?? {}));
      this.day = saved.day ?? "";
      // A count that is not a number would make the shared total NaN and stop it refusing.
      this.daily = new Map(
        Object.entries(saved.daily ?? {}).filter((e): e is [string, number] =>
          Number.isFinite(e[1]),
        ),
      );
    } catch (err) {
      console.error(
        `[go-guard] could not read saved counts from ${file}, starting from zero: ${(err as Error).message}`,
      );
    }
  }

  /** Writes the counts now (normally 5 s after a change, so a crash loses at most those seconds). */
  saveCounts(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const file = this.opts.countsFile;
    if (!file) return;
    const saved: SavedCounts = {
      used: Object.fromEntries(this.used),
      week: this.week,
      weekly: Object.fromEntries(this.weekly),
      day: this.day,
      daily: Object.fromEntries(this.daily),
    };
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      console.error(
        `[go-guard] could not save counts to ${file}: ${(err as Error).message}`,
      );
    }
  }

  private countChanged(): void {
    if (!this.opts.countsFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveCounts(), 5000);
    this.saveTimer.unref?.();
  }

  private limitReached(id: string, message: string, notice: LimitNotice): void {
    console.warn(`[go-guard] ${message}`);
    if (this.alerted.has(id)) return;
    this.alerted.add(id);
    this.opts.onLimit?.(notice);
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  /** Calls seen with the hiring test's key: per run, and in all for the day. Kept in memory only. */
  private ciKey = { day: "", total: 0, runs: new Map<string, number>() };

  /**
   * Watches the hiring test's key, which may use the whole week (#20615). Never refuses a call. Alerts once when one
   * run makes far more calls than a hiring test needs (9 to 14 measured), when the key is used outside a hiring
   * test run, or when a day's total is far above the busiest measured one.
   */
  seenCiKey(caller: string | undefined): void {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.ciKey.day !== day) this.ciKey = { day, total: 0, runs: new Map() };
    const warn = (
      id: string,
      message: string,
      cap: number,
      who = "the hiring test's key",
    ) =>
      this.limitReached(`ci-key:${day}:${id}`, message, {
        limit: "ci-key",
        who,
        cap,
      });
    if (++this.ciKey.total > CI_KEY_DAILY_CALLS)
      warn(
        "day",
        `The hiring test's key made more than ${CI_KEY_DAILY_CALLS} calls on ${day} (UTC).`,
        CI_KEY_DAILY_CALLS,
        `all runs on ${day}`,
      );
    const run = hireTestRun(caller);
    if (run === null) {
      warn(
        "no-run",
        `The hiring test's key was used by a call that is not a hiring test run (label: ${caller ?? "none"}).`,
        0,
        `call labelled ${caller ?? "none"}`,
      );
      return;
    }
    const calls = (this.ciKey.runs.get(run) ?? 0) + 1;
    this.ciKey.runs.set(run, calls);
    if (calls > CI_KEY_RUN_CALLS)
      warn(
        `run:${run}`,
        `Hiring test run ${run} made more than ${CI_KEY_RUN_CALLS} calls with its key.`,
        CI_KEY_RUN_CALLS,
        `run ${run}`,
      );
  }

  /**
   * The refusal for a held caller while one of the account's limits is nearly used (see five-hour-hold.ts), or
   * null. Raises one alert per limit period.
   */
  held(
    caller: string | undefined,
    accounts: AccountUsage[],
    keyName: string,
  ): {
    message: string;
    retryAt: string;
    retryAfterSeconds: number;
    /** Which rule refused: the owner's share of the week, or the account's limits nearly used. Our CI reads it. */
    heldFor: "weekly_share" | "account_limit";
  } | null {
    const agent = goAgentOf(caller);
    const go = agent
      ? this.config["go-aheads"].find((g) => g.agent === agent)
      : undefined;
    const pastHold =
      go?.["past-hold"] === true &&
      Date.parse(go.until) > this.now() &&
      (this.used.get(go.agent) ?? 0) < go.cap;
    const hold = usageHold(caller, accounts, this.now(), pastHold, keyName);
    if (!hold) return null;
    this.limitReached(
      `five-hour-hold:${hold.line}:${hold.until}`,
      hold.message,
      {
        limit: "five-hour-hold",
        who:
          hold.line === CI_HOLD_AT_PERCENT
            ? "CI jobs"
            : caller?.startsWith("dev/")
              ? "agent tests"
              : "everyone but Victor's organization",
        cap: hold.line,
      },
    );
    return {
      message: hold.message,
      heldFor:
        hold.line === TEST_HOLD_AT_WEEKLY_PERCENT
          ? "weekly_share"
          : "account_limit",
      retryAt: hold.until,
      retryAfterSeconds: Math.ceil(
        (Date.parse(hold.until) - this.now()) / 1000,
      ),
    };
  }

  /** Decides one model call; counts it when allowed. */
  check(keyName: string, caller: string | undefined): GoGuardVerdict {
    if (!this.config.enabled) return { allow: true, via: "guard off" };
    const now = this.now();
    const ask = this.config["ask-whom"];

    const agent = goAgentOf(caller);
    let ended: string | undefined;
    if (agent) {
      const go = this.config["go-aheads"].find((g) => g.agent === agent);
      if (go) {
        if (Date.parse(go.until) <= now) {
          ended = `The go-ahead for "${agent}" on this shared relay ended at ${go.until}. Ask ${ask} for a new one before sending more.`;
        }
      }
      if (go && !ended) {
        const n = this.used.get(agent) ?? 0;
        if (n >= go.cap) {
          const message = `"${agent}" used all ${go.cap} requests of its go-ahead on this shared relay. Stop here and ask ${ask} for more.`;
          this.limitReached(`go:${agent}:${go.until}`, message, {
            limit: "go-ahead",
            who: agent,
            cap: go.cap,
          });
          return { allow: false, status: 429, message };
        }
        if (go["past-hold"])
          console.log(
            `[go-guard] past-hold go-ahead "${agent}": call ${n + 1} of ${go.cap}`,
          );
        this.used.set(agent, n + 1);
        this.countChanged();
        return { allow: true, via: `go:${agent}` };
      }
    }

    const standing = this.config.standing.find(
      (s) =>
        s.key === keyName ||
        (s["caller-prefix"] !== undefined &&
          caller?.startsWith(s["caller-prefix"])),
    );
    if (standing) {
      const cap = standing["weekly-cap"];
      const wk = weekStart(now);
      if (wk !== this.week) {
        this.week = wk;
        this.weekly.clear();
      }
      const n = this.weekly.get(standing.name) ?? 0;
      if (n >= cap) {
        const message = `"${standing.name}" reached its ${cap} requests for this week on the shared relay. It starts over on Monday (UTC); ask ${ask} if you need more now.`;
        this.limitReached(`standing:${standing.name}:${wk}`, message, {
          limit: "standing-weekly",
          who: standing.name,
          cap,
        });
        return { allow: false, status: 429, message };
      }
      this.weekly.set(standing.name, n + 1);
      this.countChanged();
      return { allow: true, via: standing.name };
    }

    if (!this.config["guarded-keys"].includes(keyName))
      return { allow: true, via: "unguarded key" };

    const dailyCap = this.config["agent-daily-cap"];
    if (agent && dailyCap !== undefined) {
      const today = new Date(now).toISOString().slice(0, 10);
      if (today !== this.day) {
        this.day = today;
        this.daily.clear();
      }
      const totalCap = this.config["agents-daily-total-cap"];
      if (totalCap !== undefined) {
        let total = 0;
        for (const v of this.daily.values()) total += v;
        if (total >= totalCap) {
          const message = `"${agent}" was refused: agent runs on this shared relay used all ${totalCap} requests they share for today (UTC). It starts over at midnight UTC; ask ${ask} if a run truly needs more.`;
          this.limitReached(`daily-total:${agent}:${today}`, message, {
            limit: "agents-daily-total",
            who: agent,
            cap: totalCap,
          });
          return { allow: false, status: 429, message };
        }
      }
      const n = this.daily.get(agent) ?? 0;
      if (n >= dailyCap) {
        const message = `"${agent}" used its ${dailyCap} requests for today (UTC) on this shared relay. It starts over at midnight UTC; ask ${ask} if this run truly needs more.`;
        this.limitReached(`daily:${agent}:${today}`, message, {
          limit: "agent-daily",
          who: agent,
          cap: dailyCap,
        });
        return { allow: false, status: 429, message };
      }
      this.daily.set(agent, n + 1);
      this.countChanged();
      return { allow: true, via: `daily:${agent}` };
    }

    return {
      allow: false,
      status: 403,
      message: ended
        ? ended
        : agent
          ? `There is no go-ahead named "${agent}" on this shared relay. Ask ${ask} for one, and send the exact label they give you.`
          : `This shared relay needs a go-ahead for every agent run, and this call had none (caller "${caller ?? "none"}"). Ask ${ask} for a go-ahead with a request cap, then send it in X-Relay-Caller as /go:<name>.`,
    };
  }

  list(): {
    enabled: boolean;
    "guarded-keys": string[];
    "go-aheads": Array<GoAhead & { used: number; live: boolean }>;
    standing: Array<StandingGoAhead & { "used-this-week": number }>;
    "agent-daily-cap"?: number;
    "agents-daily-total-cap"?: number;
    "daily-used-today": Record<string, number>;
  } {
    const now = this.now();
    const thisWeek = weekStart(now) === this.week;
    return {
      enabled: this.config.enabled,
      "guarded-keys": this.config["guarded-keys"],
      "go-aheads": this.config["go-aheads"].map((g) => ({
        ...g,
        used: this.used.get(g.agent) ?? 0,
        live: Date.parse(g.until) > now,
      })),
      standing: this.config.standing.map((s) => ({
        ...s,
        "used-this-week": thisWeek ? (this.weekly.get(s.name) ?? 0) : 0,
      })),
      ...(this.config["agent-daily-cap"] !== undefined && {
        "agent-daily-cap": this.config["agent-daily-cap"],
      }),
      ...(this.config["agents-daily-total-cap"] !== undefined && {
        "agents-daily-total-cap": this.config["agents-daily-total-cap"],
      }),
      "daily-used-today":
        new Date(now).toISOString().slice(0, 10) === this.day
          ? Object.fromEntries(this.daily)
          : {},
    };
  }

  /** Adds or replaces one agent's go-ahead; its count starts over. Drops ended ones. */
  setGoAhead(go: GoAhead): void {
    const now = this.now();
    const next = {
      ...this.config,
      "go-aheads": [
        ...this.config["go-aheads"].filter(
          (g) => g.agent !== go.agent && Date.parse(g.until) > now,
        ),
        go,
      ],
    };
    this.opts.persist?.(next);
    this.config = next;
    this.used.delete(go.agent);
    this.countChanged();
  }

  removeGoAhead(agent: string): boolean {
    const kept = this.config["go-aheads"].filter((g) => g.agent !== agent);
    if (kept.length === this.config["go-aheads"].length) return false;
    const next = { ...this.config, "go-aheads": kept };
    this.opts.persist?.(next);
    this.config = next;
    this.used.delete(agent);
    this.countChanged();
    return true;
  }
}
