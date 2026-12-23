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
 * Budgeted agent runs also stop short of the plan's weekly limit: the relay
 * holds back what standing callers (production, CI) are measured to need until
 * the weekly reset, and agents use the rest. Standing callers are never
 * refused for this, and an unknown usage meter holds nothing back.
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
 * they change and read back at start, so a restart or deploy keeps them.
 * `onLimit` is told of a `LimitNotice`, which the server raises as a PostHog
 * Error Tracking alert (D-5614), never a Slack post: once per period for each
 * go-ahead, standing entry or agent limit, and once per reset week, for all
 * budgeted agents together, for the weekly hold-back.
 */

import fs from "fs";
import { isGoModel } from "../opencode-go/proxy";

/** Which limit refused a call, for the operator's alert. Carries no "who to ask": that is for the refused caller. */
export interface LimitNotice {
  limit:
    | "go-ahead"
    | "standing-weekly"
    | "agent-daily"
    | "agents-daily-total"
    | "weekly-held-back";
  /** The agent label or standing entry name the limit belongs to. */
  who: string;
  cap: number;
}

/**
 * Percent of the ChatGPT plan's week that one call takes. Measured Dec 22: 28%
 * used after 21,275 relay calls since the reset (gpt-5.6-luna almost all). Other
 * use of the same account would make this too high, which holds back more.
 */
export const WEEK_PERCENT_PER_CALL = 1.3 / 1000;

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A time as people here read it, like "Jan 8, 6:00 AM CT". */
function centralTime(ms: number): string {
  return `${new Date(ms).toLocaleString("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })} CT`;
}

/** A count that is not a number would make a total NaN and stop it refusing. */
function numbersOnly(saved: Record<string, number> | undefined) {
  return new Map(
    Object.entries(saved ?? {}).filter((e): e is [string, number] =>
      Number.isFinite(e[1]),
    ),
  );
}

/** The plan's weekly usage meter, as last read in the background. */
export interface WeeklyUsage {
  usedPercent: number;
  /** ISO time the weekly window starts over. */
  resetsAt: string;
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
    case "go-ahead":
      return `"${n.who}" used all ${n.cap} requests of its go-ahead on the shared relay.`;
    case "standing-weekly":
      return `"${n.who}" reached its ${n.cap} requests for this week (UTC) on the shared relay.`;
    case "agent-daily":
      return `"${n.who}" used its ${n.cap} requests for today (UTC) on the shared relay.`;
    case "agents-daily-total":
      return `Agent runs on the shared relay used all ${n.cap} requests they share for today (UTC); "${n.who}" was the first refused.`;
    case "weekly-held-back":
      return `Agent runs on the shared relay stopped at ${n.cap}% of the plan's weekly allowance so the live product and automatic checks keep the rest; "${n.who}" was the first refused.`;
  }
}

export interface GoAhead {
  /** The name in the caller label's `/go:<agent>`. */
  agent: string;
  /** ISO time after which the go-ahead no longer lets calls through. */
  until: string;
  /** Requests this go-ahead lets through in total. */
  cap: number;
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
  return { agent: e.agent, until: new Date(e.until).toISOString(), cap: e.cap };
}

interface SavedCounts {
  used: Record<string, number>;
  week: string;
  weekly: Record<string, number>;
  day?: string;
  daily?: Record<string, number>;
  /** Standing callers' plan calls per UTC day, the last 8 days. */
  held?: Record<string, number>;
  /** The UTC day this counting began; only later days are whole. */
  heldSince?: string;
}

export class GoGuard {
  private used = new Map<string, number>();
  private weekly = new Map<string, number>();
  private week = "";
  private daily = new Map<string, number>();
  private day = "";
  private held = new Map<string, number>();
  private heldSince = "";
  private alerted = new Set<string>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private config: GoGuardConfig,
    private opts: {
      persist?: (c: GoGuardConfig) => void;
      now?: () => number;
      /** Where request counts are kept across restarts. */
      countsFile?: string;
      /** Told of a refused limit, once per period (see the header). */
      onLimit?: (notice: LimitNotice) => void;
      /** Reads the stored meter (no I/O); null when unknown. */
      weeklyUsage?: () => WeeklyUsage | null;
    } = {},
  ) {
    this.loadCounts();
    this.heldSince ||= utcDay(this.now());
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
      this.daily = numbersOnly(saved.daily);
      this.heldSince = saved.heldSince ?? "";
      this.held = numbersOnly(saved.held);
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
      held: Object.fromEntries(this.held),
      heldSince: this.heldSince,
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

  /** Counts one standing caller's plan call towards what is held back. */
  private countHeld(now: number): void {
    const today = utcDay(now);
    this.held.set(today, (this.held.get(today) ?? 0) + 1);
    const oldest = utcDay(now - 7 * DAY_MS);
    for (const d of this.held.keys()) if (d < oldest) this.held.delete(d);
  }

  /** Standing callers' average calls a day over the last 7 whole days; undefined before the first. */
  private heldPerDay(now: number): number | undefined {
    let total = 0;
    let days = 0;
    for (let i = 1; i <= 7; i++) {
      const d = utcDay(now - i * DAY_MS);
      if (d <= this.heldSince) break;
      total += this.held.get(d) ?? 0;
      days++;
    }
    return days ? total / days : undefined;
  }

  /**
   * Where budgeted agents stop this week. Null (nothing held back) when the
   * meter is unknown or past its reset, or no whole day has been counted.
   */
  private holdBack(now: number) {
    const usage = this.opts.weeklyUsage?.();
    const perDay = this.heldPerDay(now);
    if (!usage || perDay === undefined) return null;
    const reset = Date.parse(usage.resetsAt);
    if (!(reset > now)) return null;
    const percentPerDay = perDay * WEEK_PERCENT_PER_CALL;
    const line = 100 - (percentPerDay * (reset - now)) / DAY_MS;
    // The held part shrinks as the reset nears; if nothing more were used, the
    // line would pass today's use at this time.
    const roomAt =
      usage.usedPercent < 100 && percentPerDay > 0
        ? reset - ((100 - usage.usedPercent) / percentPerDay) * DAY_MS
        : reset;
    return { ...usage, perDay, line, roomAt: Math.max(now, roomAt) };
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  /** Decides one model call; counts it when allowed. */
  check(
    keyName: string,
    caller: string | undefined,
    model?: unknown,
  ): GoGuardVerdict {
    if (!this.config.enabled) return { allow: true, via: "guard off" };
    const now = this.now();
    const ask = this.config["ask-whom"];

    // `go/` models are billed to another plan: they neither hold room nor wait for it.
    const onPlan = !isGoModel(model);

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
      if (onPlan) this.countHeld(now);
      this.countChanged();
      return { allow: true, via: standing.name };
    }

    if (!this.config["guarded-keys"].includes(keyName))
      return { allow: true, via: "unguarded key" };

    const dailyCap = this.config["agent-daily-cap"];
    if (agent && dailyCap !== undefined) {
      const today = utcDay(now);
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
      const hold = onPlan ? this.holdBack(now) : null;
      if (hold && hold.usedPercent >= hold.line) {
        const line = Math.max(0, Math.floor(hold.line));
        const message = `"${agent}" was refused: the plan's week is ${hold.usedPercent}% used and agent runs stop at ${line}% for now; the rest is held for production and CI until the reset on ${centralTime(Date.parse(hold.resetsAt))}. Room is expected back around ${centralTime(hold.roomAt)}: wait until then, do not retry.`;
        this.limitReached(`held-back:${hold.resetsAt}`, message, {
          limit: "weekly-held-back",
          who: agent,
          cap: line,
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
    "weekly-hold-back": {
      "used-percent": number;
      "agents-stop-at-percent": number;
      "held-calls-per-day": number;
      "resets-at": string;
    } | null;
  } {
    const now = this.now();
    const thisWeek = weekStart(now) === this.week;
    const hold = this.holdBack(now);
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
        utcDay(now) === this.day ? Object.fromEntries(this.daily) : {},
      "weekly-hold-back": hold && {
        "used-percent": hold.usedPercent,
        "agents-stop-at-percent": Math.floor(hold.line),
        "held-calls-per-day": Math.round(hold.perDay),
        "resets-at": hold.resetsAt,
      },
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
