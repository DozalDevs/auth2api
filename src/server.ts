import express from "express";
import path from "path";
import { Config, isDebugLevel, resolveAuthDir } from "./config";
import { ProviderRegistry } from "./providers/registry";
import { extractApiKey, hashApiKey } from "./utils/common";
import {
  createChatCompletionsHandler,
  createResponsesCompactHandler,
  createResponsesHandler,
} from "./handlers/openai";
import {
  createMessagesHandler,
  createCountTokensHandler,
} from "./handlers/anthropic";
import {
  StatsRecorder,
  StatsTimingSlot,
  statsTimingFields,
} from "./stats/recorder";
import { RateLimiter, clientIp } from "./utils/rate-limit";
import { KeyStore } from "./keys/store";
import { registerKeyRoutes, utcDay } from "./keys/routes";
import {
  AccessRequestStore,
  registerRequestAdminRoutes,
  registerRequestRoutes,
} from "./keys/requests";
import {
  AccessRequest,
  AdminInvite,
  ApiKeyEntry,
  CatalogModel,
  DashboardUser,
  Invite,
  Member,
} from "./config";
import { AdminLogins } from "./members/admins";
import { MemberStore } from "./members/store";
import {
  originOf,
  registerAccountRoutes,
  registerMemberAdminRoutes,
  registerSetupRedeemRoute,
  registerTeamRoutes,
} from "./members/routes";
import { SetupCodeStore } from "./members/setup-codes";
import { SlackNotifier } from "./notify/slack";
import { ReliabilityAlerts } from "./notify/reliability-alert";
import { defaultImageModel, registerImageRoutes } from "./images/routes";
import { ACCOUNT_CSP, ACCOUNT_HTML } from "./ui/account";
import { ModelCatalog } from "./models/catalog";
import { resolveModel } from "./upstream/translator";
import { AccountStatus } from "./accounts/manager";
import { GoKeyPool } from "./opencode-go/pool";
import { createGoHandler, isGoModel } from "./opencode-go/proxy";
import { registerGoAdminRoutes } from "./opencode-go/routes";
import { DASHBOARD_CSP, DASHBOARD_HTML } from "./ui/dashboard";
import { registerSetupRoutes } from "./setup/routes";
import {
  GoGuard,
  GoGuardConfig,
  goAgentOf,
  validateGoAhead,
  limitNoticeText,
  limitAlertName,
} from "./go-guard/guard";
import { CI_KEY_NAME } from "./go-guard/five-hour-hold";
import { testContactRefusal } from "./go-guard/contact-check";
import {
  LoginThrottle,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  SessionStore,
  checkLogin,
} from "./auth/dashboard-login";

const CALLER_TAG_MAX = 80;

/**
 * The caller label a client puts in X-Relay-Caller (environment plus an org, agent or service id,
 * never a secret), kept to one short, plain token so it cannot break or forge a log line.
 */
export function callerTag(
  header: string | string[] | undefined,
): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const clean = raw.replace(/[^A-Za-z0-9._:/@=-]/g, "_");
  if (clean.length <= CALLER_TAG_MAX) return clean || undefined;
  // A long label (a long worktree or machine name in front) must not lose its /go:<name>, which the
  // go-ahead guard reads: keep that part whole and cut the rest to fit.
  const go = clean.match(/\/go:[A-Za-z0-9._-]+/)?.[0];
  if (!go || go.length >= CALLER_TAG_MAX) return clean.slice(0, CALLER_TAG_MAX);
  const rest = clean.replace(go, "").slice(0, CALLER_TAG_MAX - go.length);
  return `${rest}${go}`;
}

function agoText(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"} ago`;
}

export function createServer(
  config: Config,
  registry: ProviderRegistry,
  statsRecorder?: StatsRecorder,
  opts: {
    persistKeys?: (entries: ApiKeyEntry[]) => void;
    persistCatalog?: (models: CatalogModel[]) => void;
    persistRequests?: (requests: AccessRequest[]) => void;
    persistMembers?: (members: Member[]) => void;
    persistInvites?: (invites: Invite[]) => void;
    persistDashboardUsers?: (users: DashboardUser[]) => void;
    persistAdminInvites?: (invites: AdminInvite[]) => void;
    persistGoGuard?: (guard: GoGuardConfig) => void;
    now?: () => number;
  } = {},
): express.Application {
  const app = express();
  const sessions = new SessionStore();
  const loginThrottle = new LoginThrottle();
  const catalog = new ModelCatalog(config.models, {
    persist: opts.persistCatalog,
  });
  const keyStore = new KeyStore(config["api-keys"], {
    statsEnabled: !!statsRecorder,
    persist: opts.persistKeys,
    now: opts.now,
    standardIds: () =>
      catalog
        .list()
        .filter((m) => m.access === "standard")
        .map((m) => m.id),
  });
  const accessRequests = new AccessRequestStore(
    config["access-requests"] ?? [],
    keyStore,
    catalog,
    { persist: opts.persistRequests },
  );
  const members = new MemberStore(config.members ?? [], config.invites ?? [], {
    resolveKey: (name) => keyStore.get(name)?.name,
    persistMembers: opts.persistMembers,
    persistInvites: opts.persistInvites,
    now: opts.now,
  });
  const admins = new AdminLogins(
    config["dashboard-users"] ?? [],
    config["admin-invites"] ?? [],
    {
      persistUsers: opts.persistDashboardUsers,
      persistInvites: opts.persistAdminInvites,
      now: opts.now,
    },
  );
  const setupCodes = new SetupCodeStore(opts.now);
  const setupThrottle = new LoginThrottle();
  const memberSessions = new SessionStore();
  const memberLoginThrottle = new LoginThrottle();
  const slack = config.notifications?.slack;
  const notifier = slack ? new SlackNotifier(slack) : undefined;
  const publicUrl = config["public-url"];
  const announceRequest = (created: AccessRequest) => {
    if (!notifier) return;
    const names = created.models.map(
      (id) =>
        catalog.list().find((m) => m.id.toLowerCase() === id.toLowerCase())
          ?.name ?? id,
    );
    void notifier.requestCreated({
      key: created.key,
      modelNames: names,
      minutes: created.minutes,
      reason: created.reason,
      reviewUrl: publicUrl ? `${publicUrl}/admin/ui?tab=requests` : undefined,
    });
  };
  const alerts = new ReliabilityAlerts(config.notifications?.posthog);
  if (config["go-guard"]?.enabled && !config.notifications?.posthog)
    console.error(
      "[alert] notifications.posthog is not set: relay limit alerts will only be written here, not raised in PostHog",
    );
  const goGuard = config["go-guard"]
    ? new GoGuard(config["go-guard"], {
        persist: opts.persistGoGuard,
        now: opts.now,
        countsFile: path.join(
          resolveAuthDir(config["auth-dir"]),
          "go-guard-counts.json",
        ),
        // One alert per limit per period, to PostHog Error Tracking (D-5614), never Slack.
        onLimit: (notice) =>
          void alerts.capture(limitAlertName(notice), limitNoticeText(notice), {
            limit: notice.limit,
            who: notice.who,
            cap: notice.cap,
          }),
      })
    : undefined;
  // Counts are written a few seconds after a change; a stop writes what is still waiting.
  app.locals.saveGoCounts = () => goGuard?.saveCounts();
  const goPool = new GoKeyPool(config["opencode-go"]?.keys ?? []);

  app.use(express.json({ limit: config["body-limit"] }));

  if (isDebugLevel(config.debug, "verbose")) {
    app.use((req, res, next) => {
      const startedAt = Date.now();
      console.error(`[debug] ${req.method} ${req.originalUrl} started`);
      res.on("finish", () => {
        console.error(
          `[debug] ${req.method} ${req.originalUrl} -> ${res.statusCode} in ${Date.now() - startedAt}ms`,
        );
      });
      next();
    });
  }

  // CORS - restrict to localhost origins only
  const LOCALHOST_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
  app.use((_req, res, next) => {
    const origin = _req.headers.origin;
    if (origin && LOCALHOST_RE.test(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, x-api-key",
    );
    if (_req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Rate limiting middleware — see utils/rate-limit.ts for the keying rules.
  const rateLimiter = new RateLimiter((key) => keyStore.has(key));
  const rateLimit: express.RequestHandler = (req, res, next) => {
    if (!rateLimiter.allow(req)) {
      res.status(429).json({ error: { message: "Too many requests" } });
      return;
    }
    next();
  };
  app.use("/v1", rateLimit);
  app.use("/setup/models", rateLimit);

  // Seed res.locals.stats so the stats-finish middleware can record this
  // request even if the downstream handler aborts before filling in the
  // upstream account / model / usage fields.
  const seedStats = (
    req: express.Request,
    res: express.Response,
    secret: string,
  ) => {
    if (!statsRecorder) return;
    res.locals.stats = {
      caller: callerTag(req.headers["x-relay-caller"]),
      apiKeyHash: hashApiKey(secret),
      ip: clientIp(req),
      ua: (req.headers["user-agent"] as string) || "",
      endpoint: `${req.method} ${req.baseUrl}${req.path}`,
      startedAt: Date.now(),
      model: null,
      provider: null,
      accountEmail: null,
      usage: null,
      failureKind: null,
    };
  };

  // API key auth middleware — accepts both OpenAI style (Authorization: Bearer)
  // and Anthropic style (x-api-key), so Claude Code and OpenAI clients both work
  const requireApiKey: express.RequestHandler = (req, res, next) => {
    const key = extractApiKey(req.headers);
    if (!key) {
      res.status(401).json({ error: { message: "Missing API key" } });
      return;
    }
    const entry = keyStore.authenticate(key);
    if (!entry) {
      res.status(403).json({ error: { message: "Invalid API key" } });
      return;
    }
    if (entry.disabled) {
      res.status(403).json({ error: { message: "API key disabled" } });
      return;
    }
    res.locals.keyEntry = entry;
    seedStats(req, res, key);
    next();
  };

  // Record one stats event per request that made it past auth. `finish`
  // covers normal responses; `close` covers client disconnects before the
  // response completed. A guard prevents the normal finish->close sequence
  // from double-counting.
  const statsFinishMiddleware: express.RequestHandler = (req, res, next) => {
    if (!statsRecorder) return next();
    let recorded = false;
    const recordStats = (override?: {
      status: "success" | "failure";
      statusCode: number;
      failureKind: string | null;
    }) => {
      if (recorded) return;
      recorded = true;
      const ctx = res.locals.stats as
        | ({
            caller: string | undefined;
            apiKeyHash: string;
            ip: string;
            ua: string;
            endpoint: string;
            startedAt: number;
            model: string | null;
            provider: string | null;
            accountEmail: string | null;
            usage: any;
            failureKind: string | null;
          } & StatsTimingSlot)
        | undefined;
      if (!ctx) return;
      const status: "success" | "failure" =
        override?.status ??
        (res.statusCode >= 200 && res.statusCode < 300 ? "success" : "failure");
      statsRecorder.record({
        apiKeyHash: ctx.apiKeyHash,
        ip: ctx.ip,
        ua: ctx.ua,
        endpoint: ctx.endpoint,
        model: ctx.model,
        provider: ctx.provider as any,
        accountEmail: ctx.accountEmail,
        status,
        failureKind: override?.failureKind ?? ctx.failureKind,
        statusCode: override?.statusCode ?? res.statusCode,
        latencyMs: Date.now() - ctx.startedAt,
        usage: ctx.usage,
        ...(ctx.caller ? { caller: ctx.caller } : {}),
        ...statsTimingFields(ctx),
      });
    };
    res.on("finish", () => recordStats());
    res.on("close", () => {
      if (!res.writableEnded) {
        recordStats({
          status: "failure",
          statusCode: 499,
          failureKind: "client_disconnect",
        });
      }
    });
    next();
  };

  registerSetupRoutes(app);

  // Health check (no account count to avoid info leak)
  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // The page itself holds no secrets and is public; every action it takes
  // goes through the admin-key-gated API below. The CSP only lets its own
  // script and stylesheet run.
  app.get("/admin/ui", (_req, res) => {
    res
      .set({
        "Content-Security-Policy": DASHBOARD_CSP,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      })
      .type("html")
      .send(DASHBOARD_HTML);
  });

  const accountUrl = (req: express.Request, model: string) =>
    `${publicUrl ?? originOf(req)}/account?ask=${encodeURIComponent(model)}`;
  app.get(["/account", "/account/"], (_req, res) => {
    res
      .set({
        "Content-Security-Policy": ACCOUNT_CSP,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      })
      .type("html")
      .send(ACCOUNT_HTML);
  });
  registerAccountRoutes(app, {
    keys: keyStore,
    catalog,
    requests: accessRequests,
    members,
    stats: statsRecorder,
    sessions: memberSessions,
    loginThrottle: memberLoginThrottle,
    rateLimit,
    setupCodes,
    onRequestCreated: announceRequest,
  });
  registerSetupRedeemRoute(app, {
    keys: keyStore,
    codes: setupCodes,
    throttle: setupThrottle,
    rateLimit,
  });

  const requireAdmin: express.RequestHandler = (_req, res, next) => {
    if (!(res.locals.keyEntry as ApiKeyEntry).admin) {
      res.status(403).json({ error: { message: "Admin key required" } });
      return;
    }
    next();
  };

  const sessionToken = (req: express.Request): string | undefined =>
    new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]{64})`).exec(
      req.headers.cookie || "",
    )?.[1];

  const cookieFlags = (req: express.Request) =>
    `HttpOnly; SameSite=Strict; Path=/admin${
      req.secure || req.headers["x-forwarded-proto"] === "https"
        ? "; Secure"
        : ""
    }`;

  app.post("/admin/ui/login", async (req, res) => {
    const ip = clientIp(req);
    if (loginThrottle.blocked(ip)) {
      res.status(429).json({
        error: {
          message: "Too many failed attempts. Try again in a few minutes.",
        },
      });
      return;
    }
    const username = await checkLogin(
      admins.list(),
      req.body?.username,
      req.body?.password,
    );
    if (!username) {
      loginThrottle.fail(ip);
      res
        .status(401)
        .json({ error: { message: "Wrong username or password." } });
      return;
    }
    loginThrottle.succeed(ip);
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=${sessions.create(username)}; Max-Age=${SESSION_TTL_MS / 1000}; ${cookieFlags(req)}`,
    );
    res.json({ username });
  });

  app.post("/admin/ui/accept", async (req, res) => {
    const ip = clientIp(req);
    if (loginThrottle.blocked(ip)) {
      res.status(429).json({
        error: {
          message: "Too many failed attempts. Try again in a few minutes.",
        },
      });
      return;
    }
    try {
      const username = await admins.accept(req.body?.token, req.body?.password);
      loginThrottle.succeed(ip);
      res.setHeader(
        "Set-Cookie",
        `${SESSION_COOKIE}=${sessions.create(username)}; Max-Age=${SESSION_TTL_MS / 1000}; ${cookieFlags(req)}`,
      );
      res.status(201).json({ username });
    } catch (err: any) {
      if (typeof err?.status === "number" && err.status < 500) {
        loginThrottle.fail(ip);
        res.status(err.status).json({ error: { message: err.message } });
        return;
      }
      res
        .status(500)
        .json({ error: { message: "Could not finish. Try again." } });
    }
  });

  app.get("/admin/ui/session", (req, res) => {
    const token = sessionToken(req);
    const username = token && sessions.get(token);
    if (!username) {
      res.status(401).json({ error: { message: "Not signed in" } });
      return;
    }
    res.json({ username });
  });

  app.post("/admin/ui/logout", (req, res) => {
    const token = sessionToken(req);
    if (token) sessions.destroy(token);
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=; Max-Age=0; ${cookieFlags(req)}`,
    );
    res.status(204).end();
  });

  // Admin calls authenticate with an admin API key (scripts, ai-employee) or
  // with the dashboard's session cookie. A cookie alone can be sent by any
  // page the browser visits, so cookie calls must also carry a custom header
  // that cross-site requests cannot add without a CORS preflight.
  const adminAuth: express.RequestHandler = (req, res, next) => {
    const token = extractApiKey(req.headers) ? undefined : sessionToken(req);
    const found = token && sessions.get(token);
    const username = found && admins.has(found) ? found : undefined;
    if (!username) return requireApiKey(req, res, next);
    if (req.headers["x-relay-csrf"] !== "1") {
      res
        .status(403)
        .json({ error: { message: "Missing x-relay-csrf header" } });
      return;
    }
    const secret = `session:${username}`;
    res.locals.keyEntry = {
      name: username,
      key: secret,
      models: ["*"],
      admin: true,
    };
    seedStats(req, res, secret);
    next();
  };

  app.use("/admin", adminAuth);
  app.use("/admin", statsFinishMiddleware);
  app.use("/admin", requireAdmin);
  registerKeyRoutes(app, keyStore, statsRecorder, catalog, members);
  registerMemberAdminRoutes(app, {
    keys: keyStore,
    members,
    setupCodes,
    publicUrl,
  });
  registerTeamRoutes(app, { admins, publicUrl });
  registerGoAdminRoutes(app, config, goPool, catalog);
  registerRequestAdminRoutes(app, accessRequests, keyStore);

  // The go-ahead guard's list, and the calls the operator uses to give or end
  // one agent run's go-ahead.
  app.get("/admin/go-guard", (_req, res) => {
    if (!goGuard) return res.json({ configured: false });
    res.json({ configured: true, ...goGuard.list() });
  });
  app.post("/admin/go-guard/go-aheads", (req, res) => {
    if (!goGuard) {
      res.status(409).json({
        error: {
          message:
            "this relay has no go-guard section in config.yaml; add one to use go-aheads",
        },
      });
      return;
    }
    let go;
    try {
      go = validateGoAhead(req.body);
    } catch (e) {
      res.status(400).json({ error: { message: (e as Error).message } });
      return;
    }
    try {
      goGuard.setGoAhead(go);
      res.json(go);
    } catch (e) {
      console.error(
        `[go-guard] could not save the config: ${(e as Error).message}`,
      );
      res.status(500).json({
        error: {
          message:
            "could not save the go-ahead, so nothing was changed. Try again; if it fails again, check the relay's disk and its log",
        },
      });
    }
  });
  app.delete("/admin/go-guard/go-aheads/:agent", (req, res) => {
    try {
      if (!goGuard?.removeGoAhead(req.params.agent)) {
        res.status(404).json({
          error: {
            message: "no go-ahead by that name; GET /admin/go-guard lists them",
          },
        });
        return;
      }
      res.json({ removed: req.params.agent });
    } catch (e) {
      console.error(
        `[go-guard] could not save the config: ${(e as Error).message}`,
      );
      res.status(500).json({
        error: {
          message:
            "could not save the change, so nothing was removed. Try again; if it fails again, check the relay's disk and its log",
        },
      });
    }
  });

  // GET /admin/stats — three-axis aggregated call statistics.
  //   byClient — keyed by sha256(api-key); show short hex prefix to operator
  //   byAccount — keyed by `${provider}:${email}` (upstream OAuth account)
  //   byApi — keyed by `${endpoint}|${model}|${provider}`
  app.get("/admin/stats", (_req, res) => {
    // Limiter 429s are rejected before auth, so they never reach the
    // per-request stats above; report them separately.
    const rateLimited = rateLimiter.snapshot();
    if (!statsRecorder) {
      res.json({ enabled: false, rateLimited });
      return;
    }
    res.json({
      ...statsRecorder.getSnapshot(),
      rateLimited,
      generated_at: new Date().toISOString(),
    });
  });

  app.get("/admin/accounts", (_req, res) => {
    const providers: Record<
      string,
      { accounts: unknown[]; account_count: number }
    > = {};
    for (const p of registry.all()) {
      providers[p.id] = {
        accounts: p.manager.getSnapshots(),
        account_count: p.manager.accountCount,
      };
    }
    res.json({
      providers,
      generated_at: new Date().toISOString(),
    });
  });

  // POST /admin/reload — re-reads token files from auth-dir and reconciles
  // each provider's in-memory state. Called automatically by `--login` after
  // a successful re-auth (see notifyServerReload in src/index.ts), and
  // available for manual use via curl. See AccountManager.reload() for
  // upsert semantics.
  app.post("/admin/reload", async (_req, res) => {
    const reloaded: Record<string, unknown> = {};
    for (const p of registry.all()) {
      try {
        reloaded[p.id] = await p.manager.reload();
      } catch (err: any) {
        reloaded[p.id] = { error: err?.message || String(err) };
      }
    }
    res.json({
      reloaded,
      generated_at: new Date().toISOString(),
    });
  });

  // What the setup scripts write into OpenCode for this key: one tab-separated
  // line per model, "<id>\t<allowed|on_request>\t<display name>". Models the key
  // can use now come first-class; "on request" models are listed too, labelled,
  // so a temporary grant works without anyone re-running setup.
  app.get("/setup/models", requireApiKey, (_req, res) => {
    const entry = res.locals.keyEntry as ApiKeyEntry;
    const listed = new Set<string>();
    const lines: string[] = [];
    for (const m of catalog.list()) {
      listed.add(resolveModel(m.id));
      if (m.kind === "image") continue;
      if (keyStore.allows(entry, m.id)) {
        lines.push(`${m.id}\tallowed\t${m.name}`);
      } else if (m.access === "on_request") {
        lines.push(`${m.id}\ton_request\t${m.name} (on request)`);
      }
    }
    for (const id of keyStore.allowedIds(entry)) {
      if (!listed.has(resolveModel(id))) lines.push(`${id}\tallowed\t${id}`);
    }
    res
      .set("Cache-Control", "no-store")
      .type("text/plain; charset=utf-8")
      .send(lines.length ? `${lines.join("\n")}\n` : "");
  });

  registerRequestRoutes(
    app,
    accessRequests,
    keyStore,
    [requireApiKey, rateLimit],
    announceRequest,
  );

  app.use(["/v1", "/codex", "/backend-api/codex"], requireApiKey);
  app.use(["/v1", "/codex", "/backend-api/codex"], statsFinishMiddleware);
  app.use("/v1/images", defaultImageModel(catalog));

  // Tests are held at the account's 5-hour and weekly lines, and every caller but Victor's organization at the weekly
  // one; see go-guard/five-hour-hold.ts.
  // Before the go-ahead guard, so a refused call is not counted against anyone's cap. A test gets a 403, which our
  // app neither retries nor moves to another provider, with Retry-After; retry_at says when the hold ends.
  app.use(["/v1", "/codex", "/backend-api/codex"], (req, res, next) => {
    if (req.method !== "POST" || !goGuard?.enabled) return next();
    if (isGoModel(req.body?.model)) return next();
    const codex = registry.all().find((p) => p.id === "codex");
    const refusal = goGuard.held(
      callerTag(req.headers["x-relay-caller"]),
      codex?.manager.getStatuses() ?? [],
      (res.locals.keyEntry as ApiKeyEntry).name,
    );
    if (!refusal) return next();
    // Anyone but a test gets what a full account answers, a 429, so the app moves to its backup provider.
    const test = callerTag(req.headers["x-relay-caller"])?.startsWith("dev/");
    if (test) res.set("Retry-After", String(refusal.retryAfterSeconds));
    res.status(test ? 403 : 429).json({
      error: {
        message: refusal.message,
        type: "relay_held",
        held_for: refusal.heldFor,
        retry_at: refusal.retryAt,
      },
    });
  });

  // Go-ahead guard: on a shared relay, a guarded key's model calls need a
  // live go-ahead or a standing one (see go-guard/guard.ts).
  app.use(["/v1", "/codex", "/backend-api/codex"], (req, res, next) => {
    if (req.method !== "POST" || !goGuard?.enabled) return next();
    const entry = res.locals.keyEntry as ApiKeyEntry;
    const verdict = goGuard.check(
      entry.name,
      callerTag(req.headers["x-relay-caller"]),
    );
    if (verdict.allow) return next();
    res.status(verdict.status).json({
      error: { message: verdict.message, type: "go_ahead_required" },
    });
  });

  // The hiring test's key is watched, not limited; see seenCiKey.
  app.use(["/v1", "/codex", "/backend-api/codex"], (req, res, next) => {
    const entry = res.locals.keyEntry as ApiKeyEntry;
    if (req.method === "POST" && entry.name === CI_KEY_NAME)
      goGuard?.seenCiKey(callerTag(req.headers["x-relay-caller"]));
    next();
  });

  // Test runs (a `/go:` caller label) must send masked customer data; see go-guard/contact-check.ts.
  app.use(["/v1", "/codex", "/backend-api/codex"], (req, res, next) => {
    if (req.method !== "POST") return next();
    const refusal = testContactRefusal(
      goAgentOf(callerTag(req.headers["x-relay-caller"])),
      req.body,
    );
    if (!refusal) return next();
    // Kinds and counts only, never a value, so the log holds no customer data.
    console.warn(
      `[contact-check] refused ${callerTag(req.headers["x-relay-caller"])}: ${refusal}`,
    );
    res
      .status(422)
      .json({ error: { message: refusal, type: "unmasked_test_data" } });
  });

  // Per-key policy for calls that consume the subscription: model allowlist
  // (checked after alias resolution) and the daily token cap. Runs after the
  // stats middleware so refused calls still show up in usage reports.
  app.use(["/v1", "/codex", "/backend-api/codex"], (req, res, next) => {
    if (req.method !== "POST") return next();
    const entry = res.locals.keyEntry as ApiKeyEntry;
    const model = req.body?.model;
    if (!entry.models.includes("*")) {
      if (typeof model !== "string" || !model) {
        res.status(400).json({
          error: {
            message: "model is required for this key",
            type: "model_required",
          },
        });
        return;
      }
      if (!keyStore.allows(entry, model)) {
        const ended = keyStore.endedGrantFor(entry, model);
        res.status(403).json({
          error: {
            message: ended
              ? `Your temporary access to "${model}" ended ${agoText(keyStore.now() - Date.parse(ended.until))}. Ask for more time at ${accountUrl(req, model)}, or ask the engineering team.`
              : `"${model}" is not on your key. Ask for it at ${accountUrl(req, model)}, or ask the engineering team.`,
            type: "model_not_allowed",
            ...(ended && { code: "grant_expired" }),
          },
        });
        return;
      }
    }
    const limit = entry["daily-token-limit"];
    // The limit guards the models it counts (everything but standard models), so
    // a key that has used up its limit can still use every standard model.
    if (
      limit !== undefined &&
      statsRecorder &&
      (typeof model !== "string" || keyStore.countsTowardLimit(model)) &&
      keyStore.limitedTokensOnDay(statsRecorder, entry, utcDay()) >= limit
    ) {
      res.status(429).json({
        error: {
          message:
            "daily token limit reached for this key's on-request models. Standard models are not affected.",
          type: "daily_token_limit",
        },
      });
      return;
    }
    next();
  });
  // OpenCode Go models (go/<id>) go straight to Go with a key from the pool.
  // This sits after the per-key policy above, so the model allowlist, grants and
  // daily token cap apply to them exactly as to every other model.
  const goRoutes: Array<[string, "chat" | "responses" | "messages" | "count"]> =
    [
      ["/v1/chat/completions", "chat"],
      ["/v1/responses", "responses"],
      ["/v1/messages", "messages"],
      ["/v1/messages/count_tokens", "count"],
    ];
  for (const [route, kind] of goRoutes) {
    const handler = createGoHandler(config, goPool, kind);
    app.post(route, (req, res, next) =>
      isGoModel(req.body?.model) ? handler(req, res, next) : next(),
    );
  }

  registerImageRoutes(app, {
    config,
    registry,
    catalog,
    goPool,
    keys: keyStore,
  });

  // GET /v1/status — account health for the providers this key can reach, for
  // callers deciding whether to send a call now. Any valid key may read it, so it
  // carries health only: no emails, plans, tokens, token counts or other keys'
  // data. The one addition is each codex account's usage percent and reset time
  // (null when unknown), which callers need to decide when to stop sending.
  // /admin/accounts stays the operator's full view.
  app.get("/v1/status", (_req, res) => {
    const entry = res.locals.keyEntry as ApiKeyEntry;
    const reachable = new Set<string>();
    if (entry.models.includes("*")) {
      registry.all().forEach((p) => reachable.add(p.id));
    } else {
      for (const id of keyStore.allowedIds(entry)) {
        if (!isGoModel(id)) reachable.add(registry.forModel(id).id);
      }
    }
    const providers: Record<
      string,
      { accounts: AccountStatus[]; account_count: number }
    > = {};
    for (const p of registry.all()) {
      if (!reachable.has(p.id)) continue;
      providers[p.id] = {
        accounts: p.manager.getStatuses(),
        account_count: p.manager.accountCount,
      };
    }
    res.json({ providers, generated_at: new Date().toISOString() });
  });

  app.get("/v1/models", async (_req, res) => {
    const entry = res.locals.keyEntry as ApiKeyEntry;
    const created = Math.floor(Date.now() / 1000);
    const providers = registry.withAccounts();
    const lists = await Promise.all(providers.map((p) => p.listModels()));
    const data = lists
      .flatMap((models) =>
        models.map((m) => ({
          id: m.id,
          object: "model",
          created,
          owned_by: m.owned_by,
        })),
      )
      .filter((m) => keyStore.allows(entry, m.id));
    const reported = new Set(data.map((m) => resolveModel(m.id)));
    for (const m of catalog.list()) {
      if (reported.has(resolveModel(m.id)) || !keyStore.allows(entry, m.id))
        continue;
      data.push({
        id: m.id,
        object: "model",
        created,
        owned_by: "relay",
        ...(m.kind === "image" && { type: "image" }),
      } as (typeof data)[number]);
    }
    res.json({ object: "list", data });
  });

  // Routes — OpenAI compatible
  app.post(
    "/v1/chat/completions",
    createChatCompletionsHandler(config, registry),
  );
  app.post("/v1/responses", createResponsesHandler(config, registry));
  app.post(
    "/v1/responses/compact",
    createResponsesCompactHandler(config, registry),
  );
  app.post(
    "/codex/responses/compact",
    createResponsesCompactHandler(config, registry),
  );
  app.post(
    "/backend-api/codex/responses/compact",
    createResponsesCompactHandler(config, registry),
  );

  // Routes — Anthropic native passthrough
  app.post("/v1/messages", createMessagesHandler(config, registry));
  app.post(
    "/v1/messages/count_tokens",
    createCountTokensHandler(config, registry),
  );

  return app;
}
