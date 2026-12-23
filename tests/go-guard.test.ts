import test from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";

import {
  Config,
  loadConfig,
  persistApiKeys,
  persistGoGuard,
} from "../src/config";
import { callerTag, createServer } from "../src/server";
import { saveToken } from "../src/auth/token-storage";
import { buildRegistry } from "../src/providers/registry";
import {
  GoGuard,
  GoGuardConfig,
  goAgentOf,
  limitAlertName,
  LimitNotice,
  limitNoticeText,
  WeeklyUsage,
  validateGoGuard,
} from "../src/go-guard/guard";

/** A scratch folder that is removed when the test ends. */
function scratchDir(t: test.TestContext, name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `auth2api-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const NOW = Date.parse("2099-01-07T12:00:00Z"); // a Wednesday

function guard(over: Partial<GoGuardConfig> = {}) {
  return new GoGuard(
    {
      enabled: true,
      "guarded-keys": ["ai-employee-dev"],
      "ask-whom": "finicky-cat (8aa4f5f)",
      standing: [
        { name: "platform", "caller-prefix": "prod/", "weekly-cap": 100 },
        {
          name: "CI",
          "caller-prefix": "dev/dozaldevs-app@vm",
          "weekly-cap": 2,
        },
        { name: "Sofia", key: "Sofia", "weekly-cap": 1 },
      ],
      "go-aheads": [
        { agent: "c92fd7e", until: "2099-01-07T13:00:00Z", cap: 2 },
      ],
      ...over,
    },
    { now: () => NOW },
  );
}

test("a gate or check run on the shared key with no go-ahead is refused, naming who to ask", () => {
  const v = guard().check(
    "ai-employee-dev",
    "dev/site-edit-mode@ai-employee-pool-abc123",
  );
  assert.equal(v.allow, false);
  assert.ok(!v.allow && v.status === 403);
  assert.match(!v.allow ? v.message : "", /finicky-cat \(8aa4f5f\)/);
  assert.equal(guard().check("ai-employee-dev", undefined).allow, false);
});

test("a live go-ahead lets calls through up to its cap, then refuses", () => {
  const g = guard();
  const caller = "dev/x@h/go:c92fd7e/org:5";
  assert.equal(g.check("ai-employee-dev", caller).allow, true);
  assert.equal(g.check("ai-employee-dev", caller).allow, true);
  const third = g.check("ai-employee-dev", caller);
  assert.ok(!third.allow && third.status === 429);
  assert.equal(g.list()["go-aheads"][0].used, 2);
});

test("an ended or unknown go-ahead is refused", () => {
  const ended = guard({
    "go-aheads": [{ agent: "old", until: "2099-01-07T11:00:00Z", cap: 9 }],
  });
  assert.match(
    String(
      (ended.check("ai-employee-dev", "x/go:old") as { message?: string })
        .message,
    ),
    /ended/,
  );
  assert.match(
    String(
      (guard().check("ai-employee-dev", "x/go:nobody") as { message?: string })
        .message,
    ),
    /no go-ahead named "nobody"/,
  );
});

test("standing go-aheads: platform, CI and teammates capped per week", () => {
  const g = guard();
  for (let i = 0; i < 50; i++)
    assert.equal(
      g.check("ai-employee-dev", "prod/ai-employees-oregon/org:5").allow,
      true,
    );
  assert.equal(
    g.check("ai-employee-dev", "dev/dozaldevs-app@vm12ab34/org:1").allow,
    true,
  );
  assert.equal(
    g.check("ai-employee-dev", "dev/dozaldevs-app@vm99zz99/org:1").allow,
    true,
  );
  assert.equal(
    g.check("ai-employee-dev", "dev/dozaldevs-app@vm12ab34/org:1").allow,
    false,
  );
  assert.equal(g.check("Sofia", undefined).allow, true);
  assert.equal(g.check("Sofia", undefined).allow, false);
  assert.equal(
    g.check("Arturo", undefined).allow,
    true,
    "a person's own key with no entry is not guarded",
  );
});

test("a standing entry without a weekly cap is rejected at load", () => {
  assert.throws(
    () =>
      validateGoGuard({
        standing: [{ name: "prod", "caller-prefix": "prod/" }],
      }),
    /weekly-cap/,
  );
});

test("the guard does nothing when switched off", () => {
  assert.equal(
    guard({ enabled: false }).check("ai-employee-dev", undefined).allow,
    true,
  );
});

test("the relay refuses a guarded call before it reaches a model, and the admin call gives a go-ahead that persists", async (t) => {
  const dir = scratchDir(t, "goguard");
  const KEY = "sk-dev-0123456789abcdef";
  const ADMIN = "sk-admin-0123456789abcdef";
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    yaml.dump({
      port: 1,
      "auth-dir": dir,
      "api-keys": [
        { name: "ai-employee-dev", key: KEY, models: ["*"] },
        { name: "boss", key: ADMIN, models: ["*"], admin: true },
      ],
      models: [{ id: "gpt-6-luna", name: "GPT-6 Luna", access: "standard" }],
      "go-guard": {
        enabled: true,
        "guarded-keys": ["ai-employee-dev"],
        "ask-whom": "finicky-cat (8aa4f5f)",
      },
    }),
  );
  const config: Config = {
    ...loadConfig(configPath),
    host: "127.0.0.1",
    port: 0,
    stats: { enabled: false },
  };
  const persist = { persistGoGuard: persistGoGuard(configPath) };
  const app = createServer(config, buildRegistry(dir), undefined, persist);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const call = (caller: string) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
        "x-relay-caller": caller,
      },
      body: JSON.stringify({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

  const refused = await call("dev/some-gate@ai-employee-pool-abc123");
  assert.equal(refused.status, 403);
  const body = (await refused.json()) as any;
  assert.equal(body.error.type, "go_ahead_required");

  const give = await fetch(`${base}/admin/go-guard/go-aheads`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ADMIN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      agent: "c92fd7e",
      until: "2099-01-01T00:00:00Z",
      cap: 5,
    }),
  });
  assert.equal(give.status, 200);
  const passed = await call("dev/x@h/go:c92fd7e");
  const passedBody = (await passed.json().catch(() => ({}))) as any;
  assert.ok(![403, 429].includes(passed.status), `got ${passed.status}`);
  assert.notEqual(passedBody?.error?.type, "go_ahead_required");

  const saved = yaml.load(fs.readFileSync(configPath, "utf8")) as any;
  assert.equal(saved["go-guard"]["go-aheads"][0].agent, "c92fd7e");
  const listed = (await (
    await fetch(`${base}/admin/go-guard`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
  ).json()) as any;
  assert.equal(listed["go-aheads"][0].used, 1);
});

test("hitting a limit tells the operator once per period, and a new week starts the count over", () => {
  let t = Date.parse("2099-01-11T23:00:00Z"); // Sunday
  const told: LimitNotice[] = [];
  const g = new GoGuard(
    {
      enabled: true,
      "guarded-keys": [],
      "ask-whom": "x",
      standing: [{ name: "Sofia", key: "Sofia", "weekly-cap": 1 }],
      "go-aheads": [],
    },
    { now: () => t, onLimit: (m) => told.push(m) },
  );
  assert.equal(g.check("Sofia", undefined).allow, true);
  const refused = g.check("Sofia", undefined);
  assert.ok(!refused.allow && refused.status === 429);
  assert.match(refused.message, /starts over on Monday/);
  g.check("Sofia", undefined);
  assert.equal(told.length, 1, "one notice per entry per week");
  t = Date.parse("2099-01-12T01:00:00Z"); // Monday
  assert.equal(g.check("Sofia", undefined).allow, true);
});

test("counts survive a restart through the counts file", (t) => {
  const dir = scratchDir(t, "goguard-counts");
  const countsFile = path.join(dir, "counts.json");
  const cfg = (): GoGuardConfig => ({
    enabled: true,
    "guarded-keys": ["dev"],
    "ask-whom": "x",
    standing: [{ name: "CI", "caller-prefix": "ci/", "weekly-cap": 2 }],
    "go-aheads": [{ agent: "a1", until: "2099-01-07T13:00:00Z", cap: 1 }],
  });
  const first = new GoGuard(cfg(), { now: () => NOW, countsFile });
  assert.equal(first.check("dev", "ci/run").allow, true);
  assert.equal(first.check("dev", "ci/run").allow, true);
  assert.equal(first.check("dev", "x/go:a1").allow, true);
  first.saveCounts();
  const second = new GoGuard(cfg(), { now: () => NOW, countsFile });
  assert.equal(second.check("dev", "ci/run").allow, false);
  assert.equal(second.check("dev", "x/go:a1").allow, false);
});

test("a long caller label keeps its /go:<name>, so the go-ahead still matches", () => {
  const label =
    "dev/wt-obs-d-retryleft@ai-employee-obs-d-abigail-pilot-2bc3c6:run/go:wire-replay-record/org:00000000-0000-0000-0000-000000000005";
  const tag = callerTag(label);
  assert.ok(tag && tag.length <= 80);
  assert.equal(goAgentOf(tag), "wire-replay-record");
  assert.equal(goAgentOf(callerTag(`dev/${"x".repeat(200)}/go:abc`)), "abc");
});

test("a short caller label is passed through unchanged and a missing one stays missing", () => {
  assert.equal(
    callerTag("dev/site-edit-mode@pool/go:c92fd7e"),
    "dev/site-edit-mode@pool/go:c92fd7e",
  );
  assert.equal(callerTag(undefined), undefined);
  assert.equal(callerTag("a b"), "a_b");
});

test("an agent label with no go-ahead of its own runs on the daily budget, counted per agent", () => {
  let now = NOW;
  const limits: LimitNotice[] = [];
  const g = new GoGuard(
    {
      enabled: true,
      "guarded-keys": ["ai-employee-dev"],
      "ask-whom": "finicky-cat (8aa4f5f)",
      standing: [
        { name: "CI jobs", "caller-prefix": "dev/ci-", "weekly-cap": 100 },
      ],
      "go-aheads": [
        { agent: "c92fd7e", until: "2099-01-07T13:00:00Z", cap: 1 },
      ],
      "agent-daily-cap": 2,
      "agents-daily-total-cap": 100,
    },
    { now: () => now, onLimit: (m) => limits.push(m) },
  );
  const a = "dev/x@h/go:aaaaaaa/org:5";
  assert.equal(g.check("ai-employee-dev", a).allow, true);
  assert.equal(g.check("ai-employee-dev", a).allow, true);
  const over = g.check("ai-employee-dev", a);
  assert.ok(!over.allow && over.status === 429);
  assert.match(!over.allow ? over.message : "", /2 requests for today/);
  assert.equal(limits.length, 1);
  // The operator's alert names who and which limit, and never tells anyone whom to ask.
  assert.deepEqual(limits[0], { limit: "agent-daily", who: "aaaaaaa", cap: 2 });
  assert.equal(
    limitNoticeText(limits[0]),
    '"aaaaaaa" used its 2 requests for today (UTC) on the shared relay.',
  );
  assert.doesNotMatch(limitNoticeText(limits[0]), /ask|finicky|Victor/);
  // Only that agent is refused.
  assert.equal(g.check("ai-employee-dev", "dev/y@h/go:bbbbbbb").allow, true);
  // An operator go-ahead keeps its own cap, never the daily one.
  assert.equal(g.check("ai-employee-dev", "x/go:c92fd7e").allow, true);
  assert.equal(g.check("ai-employee-dev", "x/go:c92fd7e").allow, false);
  // A standing entry matched by prefix is still counted there, not per agent.
  for (let i = 0; i < 5; i++)
    assert.equal(
      g.check("ai-employee-dev", "dev/ci-smoke@9/go:ci-smoke").allow,
      true,
    );
  // A call with no agent label is still refused.
  assert.equal(g.check("ai-employee-dev", "dev/x@h").allow, false);
  assert.deepEqual(g.list()["daily-used-today"], {
    aaaaaaa: 2,
    bbbbbbb: 1,
  });
  // The next UTC day starts over.
  now = NOW + 24 * 3600 * 1000;
  assert.equal(g.check("ai-employee-dev", a).allow, true);
});

test("without agent-daily-cap an unknown agent label is still refused", () => {
  assert.equal(guard().check("ai-employee-dev", "x/go:nobody").allow, false);
  assert.throws(
    () =>
      validateGoGuard({ "agent-daily-cap": 0, "agents-daily-total-cap": 1 }),
    /agent-daily-cap/,
  );
  assert.throws(
    () => validateGoGuard({ "agent-daily-cap": 5 }),
    /set together/,
  );
  assert.throws(
    () => validateGoGuard({ "agents-daily-total-cap": 5 }),
    /set together/,
  );
});

test("the shared daily total for all agents refuses every budgeted agent once spent", () => {
  const g = new GoGuard(
    {
      enabled: true,
      "guarded-keys": ["ai-employee-dev"],
      "ask-whom": "x",
      standing: [],
      "go-aheads": [],
      "agent-daily-cap": 5,
      "agents-daily-total-cap": 3,
    },
    { now: () => NOW },
  );
  assert.equal(g.check("ai-employee-dev", "a/go:one").allow, true);
  assert.equal(g.check("ai-employee-dev", "a/go:two").allow, true);
  assert.equal(g.check("ai-employee-dev", "a/go:three").allow, true);
  const v = g.check("ai-employee-dev", "a/go:four");
  assert.ok(!v.allow && v.status === 429);
  assert.match(!v.allow ? v.message : "", /share for today/);
  assert.equal(g.list()["agents-daily-total-cap"], 3);
});

test("per-agent daily counts survive a restart", (t) => {
  const dir = scratchDir(t, "daily-counts");
  const countsFile = path.join(dir, "counts.json");
  const config: GoGuardConfig = {
    enabled: true,
    "guarded-keys": ["ai-employee-dev"],
    "ask-whom": "x",
    standing: [],
    "go-aheads": [],
    "agent-daily-cap": 1,
    "agents-daily-total-cap": 10,
  };
  const first = new GoGuard(config, { now: () => NOW, countsFile });
  assert.equal(first.check("ai-employee-dev", "a/go:one").allow, true);
  first.saveCounts();
  const again = new GoGuard(config, { now: () => NOW, countsFile });
  assert.equal(again.check("ai-employee-dev", "a/go:one").allow, false);
  assert.deepEqual(again.list()["daily-used-today"], { one: 1 });
});

test("an ended go-ahead leaves its agent on the daily budget", () => {
  const g = guard({
    "go-aheads": [{ agent: "old", until: "2099-01-07T11:00:00Z", cap: 9 }],
    "agent-daily-cap": 2,
    "agents-daily-total-cap": 10,
  });
  const v = g.check("ai-employee-dev", "x/go:old");
  assert.deepEqual(v, { allow: true, via: "daily:old" });
  g.check("ai-employee-dev", "x/go:old");
  const third = g.check("ai-employee-dev", "x/go:old");
  assert.ok(!third.allow && third.status === 429);
  assert.match(third.message, /requests for today/);
});

/** A guard that has counted `perDay` production calls on Jan 6, read on Jan 7 noon. */
function held(
  t: test.TestContext,
  usage: () => WeeklyUsage | null,
  told: LimitNotice[] = [],
  perDay = 10_000,
) {
  const countsFile = path.join(scratchDir(t, "goguard-held"), "counts.json");
  fs.writeFileSync(
    countsFile,
    JSON.stringify({ heldSince: "2099-01-05", held: { "2099-01-06": perDay } }),
  );
  return new GoGuard(
    {
      enabled: true,
      "guarded-keys": ["dev"],
      "ask-whom": "x",
      standing: [
        { name: "platform", "caller-prefix": "prod/", "weekly-cap": 100 },
        { name: "CI", "caller-prefix": "dev/ci-", "weekly-cap": 100 },
      ],
      "go-aheads": [],
      "agent-daily-cap": 100,
      "agents-daily-total-cap": 100,
    },
    {
      now: () => NOW,
      countsFile,
      weeklyUsage: usage,
      onLimit: (n) => told.push(n),
    },
  );
}

// Two days to the reset at 10,000 calls a day and 1.3% per 1,000: 26% held, agents stop at 74%.
const RESET = "2099-01-09T12:00:00.000Z";

test("budgeted agents stop where the rest of the week is needed by production and CI", (t) => {
  let used = 73;
  const told: LimitNotice[] = [];
  const g = held(t, () => ({ usedPercent: used, resetsAt: RESET }), told);
  assert.equal(g.check("dev", "x/go:a", "gpt-5.6-luna").allow, true);
  used = 87;
  const v = g.check("dev", "x/go:a", "gpt-5.6-luna");
  assert.ok(!v.allow && v.status === 429);
  // 13% left at 13% a day: room comes back one day before the reset.
  assert.match(v.message, /around Jan 8, 6:00 AM CT/);
  g.check("dev", "x/go:b", "gpt-5.6-luna");
  assert.equal(told.length, 1, "one notice per week");
  assert.equal(
    limitAlertName(told[0]),
    "relay_go_guard_limit_reached_weekly_held_back",
  );
  assert.equal(g.check("dev", "x/go:a", "go/kimi-k3").allow, true);
  assert.equal(g.list()["daily-used-today"].a, 2, "a refusal costs nothing");
});

test("production and CI get the same answer whatever the meter says, and never read it", (t) => {
  const g = held(t, () => {
    throw new Error("a standing call read the meter");
  });
  assert.deepEqual(g.check("dev", "prod/x/org:1", "gpt-5.6-luna"), {
    allow: true,
    via: "platform",
  });
  assert.deepEqual(g.check("dev", "dev/ci-hire@1/go:ci", "gpt-5.6-luna"), {
    allow: true,
    via: "CI",
  });
});

test("an unknown or out-of-date meter, or no whole day counted, keeps today's caps", (t) => {
  for (const usage of [
    null,
    { usedPercent: 100, resetsAt: "2099-01-07T11:00:00Z" },
  ]) {
    const v = held(t, () => usage).check("dev", "x/go:a", "gpt-5.6-luna");
    assert.deepEqual(v, { allow: true, via: "daily:a" });
  }
  const fresh = new GoGuard(
    {
      enabled: true,
      "guarded-keys": ["dev"],
      "ask-whom": "x",
      standing: [],
      "go-aheads": [],
      "agent-daily-cap": 1,
      "agents-daily-total-cap": 1,
    },
    {
      now: () => NOW,
      weeklyUsage: () => ({ usedPercent: 99, resetsAt: RESET }),
    },
  );
  assert.equal(fresh.check("dev", "x/go:a").allow, true);
});

test("production calls are counted per day and the count survives a restart", (t) => {
  const countsFile = path.join(scratchDir(t, "goguard-day"), "counts.json");
  let now = NOW;
  const cfg: GoGuardConfig = {
    enabled: true,
    "guarded-keys": [],
    "ask-whom": "x",
    standing: [
      { name: "platform", "caller-prefix": "prod/", "weekly-cap": 100 },
    ],
    "go-aheads": [],
  };
  const opts = {
    now: () => now,
    countsFile,
    weeklyUsage: () => ({ usedPercent: 10, resetsAt: RESET }),
  };
  const first = new GoGuard(cfg, opts);
  now += 86_400_000; // Jan 8, the first whole day
  first.check("k", "prod/a", "gpt-5.6-luna");
  first.check("k", "prod/a", "go/kimi-k3");
  first.check("k", "prod/a", "gpt-5.6-luna");
  first.saveCounts();
  now += 3_600_000 * 13; // Jan 9, 01:00
  const hold = new GoGuard(cfg, opts).list()["weekly-hold-back"];
  assert.equal(hold?.["held-calls-per-day"], 2);
});

test("the relay holds back from its own stored meter and leaves go/ models alone", async (t) => {
  const dir = scratchDir(t, "goguard-wired");
  const KEY = "sk-dev-0123456789abcdef";
  saveToken(dir, {
    accessToken: "a",
    refreshToken: "r",
    email: "codex@example.com",
    expiresAt: "2099-12-01T00:00:00.000Z",
    accountUuid: "acct",
    provider: "codex",
  });
  fs.writeFileSync(
    path.join(dir, "go-guard-counts.json"),
    JSON.stringify({ heldSince: "2099-01-05", held: { "2099-01-06": 10_000 } }),
  );
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    yaml.dump({
      port: 1,
      "auth-dir": dir,
      "api-keys": [{ name: "dev", key: KEY, models: ["*"] }],
      "go-guard": {
        enabled: true,
        "guarded-keys": ["dev"],
        "agent-daily-cap": 10,
        "agents-daily-total-cap": 10,
      },
    }),
  );
  const registry = buildRegistry(dir);
  const codex = registry.all().find((p) => p.id === "codex")!;
  codex.manager.load();
  codex.manager.setUsage(
    "codex@example.com",
    {
      weeklyUsedPercent: 100,
      weeklyResetsAt: RESET,
      fiveHourUsedPercent: null,
      fiveHourResetsAt: null,
    },
    "2099-01-07T12:00:00.000Z",
  );
  const config: Config = {
    ...loadConfig(configPath),
    host: "127.0.0.1",
    port: 0,
    stats: { enabled: false },
  };
  const app = createServer(config, registry, undefined, { now: () => NOW });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const call = async (model: string) => {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
          "x-relay-caller": "dev/x@h/go:a",
        },
        body: JSON.stringify({ model, messages: [] }),
      },
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const refused = await call("gpt-5.6-luna");
  assert.equal(refused.status, 429);
  assert.match(refused.body.error.message, /held for production and CI/);
  const other = await call("go/kimi-k3");
  assert.notEqual(other.status, 429);
  assert.doesNotMatch(JSON.stringify(other.body), /held for production/);
});
