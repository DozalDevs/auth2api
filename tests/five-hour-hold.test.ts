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

import { usageHold } from "../src/go-guard/five-hour-hold";
import { GoGuard } from "../src/go-guard/guard";

const NOW = Date.parse("2099-01-07T12:00:00Z");
const account = (percent: number, resetsAt = "2099-01-07T14:00:00Z") => ({
  fiveHourUsedPercent: percent,
  fiveHourResetsAt: resetsAt,
});
const VICTOR =
  "prod/ai-employees-oregon/org:4b248aa1-88b8-4742-8ba1-fd670cc9561b";
const CI = "dev/ci-hire-in-browser@1";

test("test callers are refused at the line and told until when", () => {
  assert.match(
    usageHold(CI, [account(70)], NOW)?.message ?? "",
    /full for tests until about 2099-01-07 14:00 UTC/,
  );
  assert.equal(usageHold(CI, [account(69)], NOW), null);
});

test("Victor's organization still gets through a full account", () => {
  assert.equal(usageHold(VICTOR, [account(100)], NOW), null);
});

test("a passed reset, a second account with room or no reading holds nothing", () => {
  assert.equal(usageHold(CI, [account(90, "2099-01-07T11:00:00Z")], NOW), null);
  assert.equal(usageHold(CI, [account(90), account(10)], NOW), null);
  assert.equal(usageHold(CI, [], NOW), null);
  assert.equal(usageHold(CI, [{}], NOW), null);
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
      fiveHourUsedPercent: 100,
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
  const held = await call(CI);
  assert.equal(held.status, 403);
  assert.ok(held.retryAfter > 3500 && held.retryAfter <= 3600);
  assert.match(held.body, /full for tests until/);
  assert.ok(Date.parse(JSON.parse(held.body).error.retry_at) > Date.now());
  // Past the hold it reaches the model route, which has no account to answer with here.
  const through = await call(VICTOR);
  assert.equal(through.status, 503);
  assert.doesNotMatch(through.body, /full for tests/);
});

test("held test callers raise one alert per limit period", () => {
  const alerts: string[] = [];
  const guard = new GoGuard(
    { enabled: true, "guarded-keys": [], "ask-whom": "nobody" } as never,
    { now: () => NOW, onLimit: (n) => alerts.push(n.limit) },
  );
  assert.ok(guard.held(CI, [account(90)]));
  assert.ok(guard.held(CI, [account(95)]));
  assert.ok(guard.held(CI, [account(95, "2099-01-07T19:00:00Z")]));
  assert.deepEqual(alerts, ["five-hour-hold", "five-hour-hold"]);
});

test("a nearly spent week holds test callers until the week resets, not the 5 hours", () => {
  const week = {
    ...account(10),
    weeklyUsedPercent: 91,
    weeklyResetsAt: "2099-01-09T00:00:00Z",
  };
  assert.equal(usageHold(CI, [week], NOW)?.until, "2099-01-09T00:00:00.000Z");
  assert.equal(usageHold(CI, [{ ...week, weeklyUsedPercent: 79 }], NOW), null);
  assert.equal(usageHold(VICTOR, [week], NOW), null);
});
