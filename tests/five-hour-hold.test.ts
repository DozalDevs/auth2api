import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";

import { Config, loadConfig } from "../src/config";
import { buildRegistry } from "../src/providers/registry";
import { createServer } from "../src/server";

import {
  RAISED_WEEKLY_UNTIL,
  usageHold,
} from "../src/go-guard/five-hour-hold";
import {
  GoGuard,
  validateGoAhead,
  validateGoGuard,
} from "../src/go-guard/guard";

const NOW = Date.parse("2099-01-07T12:00:00Z");
const account = (percent: number, resetsAt = "2099-01-07T14:00:00Z") => ({
  fiveHourUsedPercent: percent,
  fiveHourResetsAt: resetsAt,
});
const VICTOR =
  "prod/ai-employees-oregon/org:4b248aa1-88b8-4742-8ba1-fd670cc9561b";
const CI = "dev/ci-hire-in-browser@1";
const AGENT = "dev/some-worktree@machine";

test("agents are refused at the line and told until when", () => {
  assert.match(
    usageHold(AGENT, [account(70)], NOW)?.message ?? "",
    /The test account is full until 2099-01-07 14:00 UTC/,
  );
  assert.equal(usageHold(AGENT, [account(69)], NOW), null);
});

test("CI jobs go on while agents are held, up to their own higher line", () => {
  assert.equal(usageHold(CI, [account(94)], NOW), null);
  assert.equal(usageHold("dev/dozaldevs-app@vm1", [account(94)], NOW), null);
  assert.equal(
    usageHold(CI, [account(95)], NOW)?.message,
    "The test account is full until 2099-01-07 14:00 UTC.",
  );
});

test("Victor's organization still gets through a full account", () => {
  assert.equal(usageHold(VICTOR, [account(100)], NOW), null);
});

test("a passed reset, a second account with room or no reading holds nothing", () => {
  assert.equal(
    usageHold(AGENT, [account(90, "2099-01-07T11:00:00Z")], NOW),
    null,
  );
  assert.equal(usageHold(AGENT, [account(90), account(10)], NOW), null);
  assert.equal(usageHold(AGENT, [], NOW), null);
  assert.equal(usageHold(AGENT, [{}], NOW), null);
});

test("the relay refuses a test caller on a full account and lets Victor's organization past the hold", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auth2api-hold-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Built here so the code holds no key-shaped string.
  const key = "k".repeat(32);
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    yaml.dump({
      port: 1,
      "auth-dir": dir,
      "api-keys": [{ name: "app", key: key, models: ["*"] }],
      "go-guard": { enabled: true, "guarded-keys": [], "ask-whom": "nobody" },
    }),
  );
  const config: Config = {
    ...loadConfig(configPath),
    host: "127.0.0.1",
    port: 0,
    stats: { enabled: false },
  };
  const registry = buildRegistry(dir);
  const manager = registry.get("codex").manager;
  manager.getStatuses = () => [
    {
      fiveHourUsedPercent: 90,
      fiveHourResetsAt: new Date(Date.now() + 3600_000).toISOString(),
    } as ReturnType<typeof manager.getStatuses>[number],
  ];
  const server = createServer(config, registry).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const call = async (caller: string) => {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "x-relay-caller": caller,
        },
        body: JSON.stringify({
          model: "gpt-5.6-luna",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    );
    return {
      status: res.status,
      retryAfter: Number(res.headers.get("retry-after")),
      body: await res.text(),
    };
  };
  assert.doesNotMatch((await call(CI)).body, /account is full/);
  const held = await call(AGENT);
  assert.equal(held.status, 403);
  assert.ok(held.retryAfter > 3500 && held.retryAfter <= 3600);
  assert.match(held.body, /test account is full until/);
  assert.ok(Date.parse(JSON.parse(held.body).error.retry_at) > Date.now());
  // A test held below the weekly share is told apart from the share itself; our CI reads this field.
  assert.equal(JSON.parse(held.body).error.held_for, "account_limit");
  // Past the weekly line a caller that is not a test gets what a full account answers, so the app moves to backup.
  manager.getStatuses = () => [
    {
      weeklyUsedPercent: 65,
      weeklyResetsAt: new Date(Date.now() + 3600_000).toISOString(),
    } as ReturnType<typeof manager.getStatuses>[number],
  ];
  const smoke = await call(
    "prod/ai-employees-oregon/org:00000000-0000-0000-0000-000000000005",
  );
  assert.equal(smoke.status, 429);
  assert.equal(smoke.retryAfter, 0);
  assert.equal((await call(AGENT)).status, 403);
  // Past the hold it reaches the model route, which has no account to answer with here.
  const through = await call(VICTOR);
  assert.equal(through.status, 503);
  assert.doesNotMatch(through.body, /account is full/);
});

test("held test callers raise one alert per limit period", () => {
  const alerts: string[] = [];
  const guard = new GoGuard(
    { enabled: true, "guarded-keys": [], "ask-whom": "nobody" } as never,
    { now: () => NOW, onLimit: (n) => alerts.push(n.limit) },
  );
  assert.ok(guard.held(AGENT, [account(90)]));
  assert.ok(guard.held(AGENT, [account(95)]));
  assert.ok(guard.held(AGENT, [account(95, "2099-01-07T19:00:00Z")]));
  assert.deepEqual(alerts, ["five-hour-hold", "five-hour-hold"]);
});

test("agents and CI alike stop at 30% of the week, held until the week resets, and are told whose the rest is", () => {
  const week = (percent: number) => ({
    ...account(10),
    weeklyUsedPercent: percent,
    weeklyResetsAt: "2099-01-09T00:00:00Z",
  });
  for (const caller of [AGENT, CI]) {
    assert.equal(usageHold(caller, [week(29)], NOW), null);
    assert.equal(
      usageHold(caller, [week(30)], NOW)?.message,
      "The rest of this ChatGPT week is Victor's own: every other use stops at 30% used. The test account's week refills Thu, Jan 8, 6:00 PM CT.",
    );
  }
  assert.equal(usageHold(VICTOR, [week(100)], NOW), null);
});

test("only Victor's organization passes the weekly line: production, Smoke Test and unlabelled calls stop too", () => {
  const week = (percent: number) => ({
    ...account(10),
    weeklyUsedPercent: percent,
    weeklyResetsAt: "2099-01-09T00:00:00Z",
  });
  for (const caller of [
    "prod/ai-employees-oregon:run/org:00000000-0000-0000-0000-000000000005",
    "prod/ai-employee-orchestrator-oregon",
    undefined,
  ]) {
    assert.equal(usageHold(caller, [week(29)], NOW), null);
    assert.equal(
      usageHold(caller, [week(30)], NOW)?.until,
      "2099-01-09T00:00:00.000Z",
    );
    assert.equal(usageHold(caller, [account(100)], NOW), null);
    // A used-up week is the upstream's to refuse, so the app still moves to its backup.
    assert.equal(usageHold(caller, [week(100)], NOW), null);
    assert.ok(usageHold(caller, [week(99)], NOW));
  }
  assert.ok(usageHold(AGENT, [week(100)], NOW), "tests stay held");
});

test("a past-hold go-ahead passes its agent until its cap, its time and CI's line", () => {
  let now = NOW;
  const guard = new GoGuard(
    validateGoGuard({
      enabled: true,
      "guarded-keys": ["test"],
      "ask-whom": "the overseer",
      standing: [],
      "go-aheads": [
        {
          agent: "rec",
          until: "2099-01-07T13:00:00Z",
          cap: 2,
          "past-hold": true,
        },
        { agent: "plain", until: "2099-01-07T13:00:00Z", cap: 2 },
      ],
    })!,
    { now: () => now },
  );
  const rec = "dev/some-worktree/go:rec";
  assert.equal(guard.held(rec, [account(94)]), null);
  assert.ok(guard.held("dev/some-worktree/go:plain", [account(94)]));
  assert.ok(guard.held("dev/some-worktree/go:other", [account(94)]));
  assert.ok(guard.held(rec, [account(95)]), "stops at CI's line");

  for (let call = 1; call <= 2; call++) {
    assert.equal(guard.held(rec, [account(94)]), null);
    assert.equal(guard.check("test", rec).allow, true);
  }
  assert.ok(guard.held(rec, [account(94)]), "ends at its cap");

  guard.setGoAhead(
    validateGoAhead({
      agent: "rec",
      until: "2099-01-07T13:00:00Z",
      cap: 2,
      "past-hold": true,
    }),
  );
  assert.equal(guard.held(rec, [account(94)]), null);
  now = Date.parse("2099-01-07T13:00:00Z");
  assert.ok(guard.held(rec, [account(94)]), "ends at its time");
});

test("only the exact organization label is Victor's", () => {
  const half = {
    ...account(0),
    weeklyUsedPercent: 50,
    weeklyResetsAt: "2099-01-10T12:00:00Z",
  };
  const org =
    "prod/ai-employees-oregon/org:4b248aa1-88b8-4742-8ba1-fd670cc9561b";
  assert.equal(usageHold(org, [half], NOW), null);
  assert.ok(usageHold(`${org}-copy`, [half], NOW));
});

test("a full account does not switch the hold off for the others", () => {
  const week = (percent: number) => ({
    ...account(0),
    weeklyUsedPercent: percent,
    weeklyResetsAt: "2099-01-10T12:00:00Z",
  });
  const caller =
    "prod/ai-employees-oregon/org:00000000-0000-0000-0000-000000000005";
  assert.ok(usageHold(caller, [week(100), week(50)], NOW));
  assert.equal(usageHold(caller, [week(100), week(10)], NOW), null);
});

test("the weekly refusal is the owner's share", () => {
  const week = {
    ...account(0),
    weeklyUsedPercent: 30,
    weeklyResetsAt: "2099-01-10T12:00:00Z",
  };
  assert.equal(usageHold("dev/laptop", [week], NOW)?.line, 30);
});

test("the hiring test runs while the week has any room; other CI jobs stop at 30%", () => {
  const week = (percent: number) => ({
    ...account(0),
    weeklyUsedPercent: percent,
    weeklyResetsAt: "2099-01-10T12:00:00Z",
  });
  for (const hire of [
    "dev/ci-hire-in-browser@51712954763/go:ci-hire",
    "dev/ci-hire-in-browser@51712954763:run/org:00000000-0000-0000-0000-000000000005",
  ]) {
    const held = (percent: number, key: string) =>
      usageHold(hire, [week(percent)], NOW, false, key);
    assert.equal(held(99, "ci-actions"), null);
    assert.ok(held(100, "ci-actions"));
    // An agent typing the hiring test's label, with the key agents hold, is still refused.
    assert.ok(held(30, "ai-employee-dev"));
  }
  for (const other of [
    "dev/ci-recording-smoke@1",
    "dev/ci-hire-in-browser-copy@1",
    "dev/laptop/ci-hire-in-browser@1",
  ])
    assert.ok(usageHold(other, [week(30)], NOW, false, "ci-actions"));
});

test("the hiring test's key alerts on a long run, a call outside a run and a heavy day, and refuses nothing", () => {
  const notices: { limit: string; cap: number }[] = [];
  const guard = new GoGuard(
    {
      enabled: true,
      "guarded-keys": [],
      "go-aheads": [],
      standing: [],
    } as unknown as ConstructorParameters<typeof GoGuard>[0],
    { now: () => NOW, onLimit: (n) => notices.push(n) },
  );
  const run = (id: number) => `dev/ci-hire-in-browser@${id}/go:ci-hire`;
  for (let i = 0; i < 40; i++) guard.seenCiKey(run(1));
  assert.equal(notices.length, 0);
  guard.seenCiKey(run(1));
  guard.seenCiKey(run(1));
  assert.deepEqual(
    notices.map((n) => n.cap),
    [40],
  );
  guard.seenCiKey("dev/laptop");
  guard.seenCiKey(undefined);
  assert.deepEqual(
    notices.map((n) => n.cap),
    [40, 0],
  );
  for (let i = 2; i < 40; i++)
    for (let j = 0; j < 10; j++) guard.seenCiKey(run(i));
  assert.deepEqual(
    notices.map((n) => n.cap),
    [40, 0, 400],
  );
});

test("the server watches the hiring test key's model calls and no other key's", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auth2api-cikey-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = (name: string) => ({
    name,
    key: `sk-${name}-0123456789abcdef`,
    models: ["*"],
  });
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    yaml.dump({
      port: 1,
      "auth-dir": dir,
      "api-keys": [key("ci-actions"), key("dev")],
      "go-guard": {
        enabled: true,
        "guarded-keys": [],
        "ask-whom": "the overseer",
        standing: [],
        "go-aheads": [],
      },
    }),
  );
  const config: Config = {
    ...loadConfig(configPath),
    host: "127.0.0.1",
    port: 0,
    stats: { enabled: false },
  };
  const server = createServer(config, buildRegistry(dir)).listen(
    0,
    "127.0.0.1",
  );
  await once(server, "listening");
  t.after(() => server.close());
  const warn = t.mock.method(console, "warn", () => {});
  const call = (name: string) =>
    fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key(name).key}`,
          "content-type": "application/json",
          "x-relay-caller": "dev/laptop",
        },
        body: JSON.stringify({
          model: "gpt-6-luna",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    );
  const warned = () =>
    warn.mock.calls.filter((c) =>
      /not a hiring test run \(label: dev\/laptop\)/.test(
        String(c.arguments[0]),
      ),
    ).length;

  await call("dev");
  assert.equal(warned(), 0);
  await call("ci-actions");
  assert.equal(warned(), 1);
});

test("until the week of Jan 5 refills the weekly line is 65%, and 30% again from that instant", () => {
  const week = (percent: number) => ({
    weeklyUsedPercent: percent,
    weeklyResetsAt: "2099-01-09T00:00:00Z",
  });
  const smoke = "prod/ai-employees-oregon:run/org:smoke";
  const before = RAISED_WEEKLY_UNTIL - 1;
  for (const caller of [AGENT, CI, smoke]) {
    assert.equal(usageHold(caller, [week(64)], before), null);
    assert.match(
      usageHold(caller, [week(65)], before)?.message ?? "",
      /stops at 65% used/,
    );
    assert.match(
      usageHold(caller, [week(30)], RAISED_WEEKLY_UNTIL)?.message ?? "",
      /stops at 30% used/,
    );
  }
});
