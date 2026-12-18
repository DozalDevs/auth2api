import test from "node:test";
import assert from "node:assert/strict";
import { ReliabilityAlerts } from "../src/notify/reliability-alert";
import { validateNotifications } from "../src/config";

test("an alert goes to PostHog Error Tracking, fingerprinted by its name", async () => {
  const sent: { url: string; body: any }[] = [];
  const fake = (async (url: string, init: any) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const alerts = new ReliabilityAlerts(
    { "project-token": "phc_test", host: "http://stand-in" },
    fake,
  );
  const ok = await alerts.capture(
    "relay_go_guard_limit_reached",
    '"3b1c508" used its 1500 requests for today (UTC) on the shared relay.',
    { limit: "agent-daily", who: "3b1c508", cap: 1500 },
  );
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "http://stand-in/i/v0/e/");
  const { body } = sent[0];
  assert.equal(body.api_key, "phc_test");
  assert.equal(body.event, "$exception");
  assert.equal(body.properties.alert_name, "relay_go_guard_limit_reached");
  assert.equal(
    body.properties.$exception_fingerprint,
    "relay_go_guard_limit_reached",
  );
  assert.equal(
    body.properties.$exception_list[0].type,
    "relay_go_guard_limit_reached",
  );
  assert.equal(body.properties.who, "3b1c508");
});

test("an alert that can't be sent resolves false and never throws", async () => {
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  assert.equal(
    await new ReliabilityAlerts({ "project-token": "t" }, down).capture(
      "a",
      "b",
    ),
    false,
  );
  assert.equal(await new ReliabilityAlerts(undefined).capture("a", "b"), false);
});

test("notifications.posthog is validated", () => {
  assert.deepEqual(
    validateNotifications({ posthog: { "project-token": " phc_x " } }),
    { posthog: { "project-token": "phc_x" } },
  );
  assert.throws(
    () => validateNotifications({ posthog: { "project-token": "" } }),
    /project-token/,
  );
});
