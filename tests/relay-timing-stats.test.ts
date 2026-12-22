import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { callCodexResponses } from "../src/upstream/codex-api";
import { handleStreamingResponse } from "../src/upstream/streaming";
import type { Config } from "../src/config";
import type { AvailableAccount } from "../src/accounts/manager";

const config = {
  host: "127.0.0.1",
  port: 0,
  "auth-dir": "/tmp",
  "api-keys": [],
  "body-limit": "1mb",
  cloaking: { "cli-version": "2.1.88", entrypoint: "cli", codex: {} },
  timeouts: {
    "messages-ms": 1000,
    "stream-messages-ms": 1000,
    "count-tokens-ms": 1000,
  },
  debug: "off",
} as unknown as Config;

const account = {
  token: {
    accessToken: "at",
    refreshToken: "rt",
    email: "x@y.z",
    expiresAt: "2030-01-01T00:00:00.000Z",
    accountUuid: "acct-uuid",
    provider: "codex",
  },
  deviceId: "dev",
  accountUuid: "acct-uuid",
  provider: "codex",
  chatgptAccountId: "acct-uuid",
} as unknown as AvailableAccount;

function requestWithStats(headers: Record<string, string>) {
  const stats: Record<string, any> = {};
  return {
    stats,
    req: { headers, body: undefined, res: { locals: { stats } } } as any,
  };
}

const body = () => ({
  model: "m",
  stream: true,
  store: false,
  instructions: "x",
  input: [],
});

test("a codex call records a hashed conversation key and the upstream request id", async () => {
  const { stats, req } = requestWithStats({ "session-id": "conv-secret-1" });
  const orig = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("{}", {
      status: 200,
      headers: { "x-request-id": "req_abc" },
    })) as typeof fetch;
  try {
    await callCodexResponses({ body: body(), request: req, account, config });
  } finally {
    globalThis.fetch = orig;
  }
  const hash = createHash("sha256")
    .update("conv-secret-1")
    .digest("hex")
    .slice(0, 16);
  assert.equal(stats.convKeyHash, hash);
  assert.notEqual(stats.convKeyHash, "conv-secret-1");
  assert.equal(stats.upstreamRequestId, "req_abc");
  assert.equal(typeof stats.headersMs, "number");
});

test("no conversation key: convKeyHash stays unset", async () => {
  const { stats, req } = requestWithStats({});
  const orig = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("{}", { status: 200 })) as typeof fetch;
  try {
    await callCodexResponses({ body: body(), request: req, account, config });
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(stats.convKeyHash, undefined);
});

test("streaming records time to the first upstream byte", async () => {
  const stats: Record<string, any> = { startedAt: Date.now() - 1000 };
  const resp: any = {
    locals: { stats },
    setHeader() {},
    flushHeaders() {},
    write() {},
    end() {},
    on() {},
    off() {},
  };
  const upstream = new Response("event: x\ndata: {}\n\n");
  await handleStreamingResponse(upstream, resp);
  assert.equal(typeof stats.ttfbMs, "number");
  assert.ok(stats.ttfbMs >= 1000);
});
