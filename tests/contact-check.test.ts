import test from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";

import { Config, loadConfig } from "../src/config";
import { createServer } from "../src/server";
import { buildRegistry } from "../src/providers/registry";
import {
  realContactKinds,
  testContactRefusal,
} from "../src/go-guard/contact-check";

test("masked contact details pass, real-looking ones are counted by kind", () => {
  assert.deepEqual(
    realContactKinds("call 656-555-1234 or ana@example.com"),
    [],
  );
  assert.deepEqual(realContactKinds("call 656 395 8431 or ana@clinic.mx"), [
    "1 email",
    "1 phone number",
  ]);
});

test("only go-ahead (test) traffic is checked, and the refusal never repeats a value", () => {
  const body = { messages: [{ role: "user", content: "patient 6563958431" }] };
  assert.equal(testContactRefusal(undefined, body), null);
  const refusal = testContactRefusal("02b836c", body);
  assert.match(refusal ?? "", /1 phone number/);
  assert.doesNotMatch(refusal ?? "", /6563958431/);
  assert.equal(
    testContactRefusal("02b836c", {
      messages: [{ role: "user", content: "656-555-0101" }],
    }),
    null,
  );
});

test("the relay answers 422 to a test request with a real phone number and lets agent work through", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auth2api-contact-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const KEY = "sk-dev-0123456789abcdef";
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    yaml.dump({
      port: 1,
      "auth-dir": dir,
      "api-keys": [{ name: "dev", key: KEY, models: ["*"] }],
      models: [{ id: "gpt-6-luna", name: "GPT-6 Luna", access: "standard" }],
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
        messages: [{ role: "user", content: "patient 6563958431" }],
      }),
    });

  const refused = await call("agent/02b836c/go:02b836c");
  assert.equal(refused.status, 422);
  assert.equal(
    ((await refused.json()) as any).error.type,
    "unmasked_test_data",
  );

  // Agent work passes this check and goes on to the model path, which fails here only because the
  // test relay has no signed-in account.
  const agentWork = await call("agent/02b836c");
  const agentBody = (await agentWork.json()) as any;
  assert.notEqual(agentWork.status, 422);
  assert.notEqual(agentBody.error?.type, "unmasked_test_data");
  assert.equal(typeof agentBody.error?.message, "string");
});

test("package versions in install paths are not emails", () => {
  assert.deepEqual(
    realContactKinds(
      "/app/node_modules/.pnpm/@earendil-works+pi-coding-agent@1.5.2_@aws-sdk+credential-provider-node@3.972.101_@smit_40/README.md and zod@4.4.3",
    ),
    [],
  );
  assert.deepEqual(realContactKinds("write to ana@mail.clinic.mx."), ["1 email"]);
});
