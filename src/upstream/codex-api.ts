import { Request } from "express";
import { createHash } from "node:crypto";
import { v4 as uuidv4 } from "uuid";
import { Config } from "../config";
import { AvailableAccount } from "../accounts/manager";
import { withTimeoutSignal } from "../utils/abort";

const BASE_URL = "https://chatgpt.com/backend-api";
const RESPONSES_PATH = "/codex/responses";
const RESPONSES_COMPACT_PATH = "/codex/responses/compact";
export const IMAGES_GENERATIONS_PATH = "/codex/images/generations";
export const IMAGES_EDITS_PATH = "/codex/images/edits";
/** One image takes 10 to 40 seconds upstream; the general message timeout is too tight for the slow cases. */
export const IMAGE_TIMEOUT_MS = 180_000;

const DEFAULT_ORIGINATOR = "codex_cli_rs";
// The backend version-gates models on this. gpt-5.3-codex needed a bump from
// 0.40.0; gpt-6-luna needs 0.155.0 or newer and answers anything older with
// "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT
// account." (measured 2026-09-23: 0.154.0 refused, 0.155.0 served). Matches the
// latest @openai/codex on npm at the time of writing. Override via
// `cloaking.codex.cli-version` if upstream's minimum changes again.
const DEFAULT_CLI_VERSION = "0.156.1";

function buildUserAgent(config: Config): string {
  const codex = config.cloaking.codex || {};
  if (codex["user-agent"]) return codex["user-agent"];
  const originator = codex.originator || DEFAULT_ORIGINATOR;
  const version = codex["cli-version"] || DEFAULT_CLI_VERSION;
  const platform =
    process.platform === "darwin"
      ? "macos"
      : process.platform === "win32"
        ? "windows"
        : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  return `${originator}/${version} (${platform}; ${arch})`;
}

/**
 * The account-usage read the official CLI makes for its status view:
 * GET {chatgpt base}/wham/usage with the account's bearer token and
 * chatgpt-account-id (codex-rs/backend-client/src/client/rate_limit_resets.rs
 * `rate_limit_status_url` + `get_rate_limit_status`; headers from
 * codex-rs/model-provider/src/bearer_auth_provider.rs). Sent with the same
 * identity headers as this relay's own codex calls.
 */
export function buildCodexUsageRequest(
  account: AvailableAccount,
  config: Config,
): { url: string; headers: Record<string, string> } {
  const headers = buildHeaders(account, false, config);
  delete headers["Content-Type"];
  return { url: `${BASE_URL}/wham/usage`, headers };
}

/** @internal — exported for unit tests; do not use from app code. */
export function __buildCodexHeaders(
  account: AvailableAccount,
  stream: boolean,
  config: Config,
): Record<string, string> {
  return buildHeaders(account, stream, config);
}

function buildHeaders(
  account: AvailableAccount,
  stream: boolean,
  config: Config,
): Record<string, string> {
  const codex = config.cloaking.codex || {};
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${account.token.accessToken}`,
    Accept: stream ? "text/event-stream" : "application/json",
    "User-Agent": buildUserAgent(config),
    originator: codex.originator || DEFAULT_ORIGINATOR,
    // Provider-level header sent by the official codex CLI on every request:
    // codex-rs/model-provider-info/src/lib.rs:324-328 sets
    //   http_headers = { "version": env!("CARGO_PKG_VERSION") }
    // The current ChatGPT backend doesn't enforce it, but matching the
    // official client makes us less brittle to future Cloudflare/upstream
    // rules. Reuses cli-version so it stays in sync with the User-Agent.
    version: codex["cli-version"] || DEFAULT_CLI_VERSION,
  };
  if (account.chatgptAccountId) {
    headers["ChatGPT-Account-ID"] = account.chatgptAccountId;
  }
  if (codex["openai-beta"]) {
    headers["OpenAI-Beta"] = codex["openai-beta"];
  }
  return headers;
}

/**
 * Codex's `/codex/responses` endpoint rejects requests that omit any of:
 *   - stream: true        (must be SSE)
 *   - store: false        (CLI requests don't persist)
 *   - instructions: <any> (system prompt placeholder; empty string is fine)
 *
 * These are protocol requirements, not identity faking — same category as the
 * `Authorization` and `ChatGPT-Account-ID` headers. Most off-the-shelf OpenAI
 * Responses clients won't send all three by default, so we fill the missing
 * ones. Explicitly-set values are preserved (so a client that wants stream
 * false will still get the upstream's "Stream must be set to true" 400 — we
 * don't second-guess explicit intent).
 */
export function normalizeCodexResponsesBody(body: any): any {
  if (!body || typeof body !== "object") return body;
  const next: any = { ...body };
  if (next.stream === undefined) next.stream = true;
  if (next.store === undefined) next.store = false;
  if (next.instructions === undefined) next.instructions = "";
  return next;
}

/**
 * Codex compact uses a JSON-only subresource with a narrower request envelope
 * than regular `/codex/responses`. Mirror the current Codex CLI/sub2api shape:
 * keep model/input plus compact-relevant Responses fields, and drop
 * request-scoped fields such as `stream`, `store`, and `prompt_cache_key`.
 */
export function normalizeCodexCompactBody(body: any): any {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const allowed = [
    "model",
    "input",
    "instructions",
    "tools",
    "parallel_tool_calls",
    "reasoning",
    "text",
    "previous_response_id",
  ];
  const next: any = {};
  for (const key of allowed) {
    if (body[key] !== undefined) next[key] = body[key];
  }
  return next;
}

function firstHeader(req: Request, name: string): string {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0] || "";
  return typeof value === "string" ? value : "";
}

function compactSessionSeed(body: any, request: Request): string {
  const sessionId = firstHeader(request, "session_id").trim();
  if (sessionId) return sessionId;
  const conversationId = firstHeader(request, "conversation_id").trim();
  if (conversationId) return conversationId;
  const promptCacheKey =
    body && typeof body.prompt_cache_key === "string"
      ? body.prompt_cache_key.trim()
      : "";
  return promptCacheKey || uuidv4();
}

// The Responses API caps `prompt_cache_key` at 64 characters and rejects a
// longer one outright, so anything we forward must fit.
const MAX_CACHE_KEY_LENGTH = 64;
// Printable ASCII with no spaces: safe as both a JSON string and an HTTP
// header value (a CR/LF or non-ASCII byte would make fetch throw).
const SAFE_CACHE_KEY = /^[\x21-\x7e]+$/;

/**
 * Makes a caller-supplied conversation key safe to forward. A key that is
 * already short and header-safe goes through untouched; anything else is
 * replaced by its SHA-256 hex digest (exactly 64 chars). Hashing rather than
 * truncating keeps the result stable per conversation AND distinct between
 * conversations — two long keys sharing a 64-char prefix must never collapse
 * into one cache bucket.
 */
function normalizeCacheKey(raw: string): string {
  if (raw.length <= MAX_CACHE_KEY_LENGTH && SAFE_CACHE_KEY.test(raw)) {
    return raw;
  }
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * The stable per-conversation key the caller supplied, or "" when it
 * supplied none. Never synthesised: with no caller key the request goes
 * upstream exactly as before.
 *
 * Accepted sources, first match wins:
 *   - `session-id` header (official codex CLI)
 *   - `session_id` / `x-session-affinity` headers (pi's
 *     `sendSessionAffinityHeaders`, older codex CLIs)
 *   - body `prompt_cache_key` (native Responses callers, and chat callers —
 *     `chatToResponsesRequest` carries it across the translation)
 */
function conversationCacheKey(request: Request, body: any): string {
  const fromBody =
    body && typeof body.prompt_cache_key === "string"
      ? body.prompt_cache_key.trim()
      : "";
  const raw =
    firstHeader(request, "session-id").trim() ||
    firstHeader(request, "session_id").trim() ||
    firstHeader(request, "x-session-affinity").trim() ||
    fromBody;
  return raw ? normalizeCacheKey(raw) : "";
}

/** @internal — exported for unit tests; do not use from app code. */
export const __conversationCacheKey = conversationCacheKey;

export async function callCodexImages(options: {
  path: typeof IMAGES_GENERATIONS_PATH | typeof IMAGES_EDITS_PATH;
  body: unknown;
  account: AvailableAccount;
  config: Config;
  signal?: AbortSignal;
}): Promise<Response> {
  const headers = buildHeaders(options.account, false, options.config);
  const timeoutMs = Math.max(
    options.config.timeouts["messages-ms"],
    IMAGE_TIMEOUT_MS,
  );
  try {
    return await fetch(`${BASE_URL}${options.path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(options.body),
      signal: withTimeoutSignal(timeoutMs, options.signal),
    });
  } catch (err: any) {
    const cause = err?.cause;
    const detail = cause
      ? `${cause.code || cause.name || "error"}: ${cause.message || String(cause)}`
      : err?.message || String(err);
    throw new Error(`codex upstream fetch failed: ${detail}`);
  }
}

export interface CallCodexResponsesOptions {
  body?: any;
  request: Request;
  account: AvailableAccount;
  config: Config;
  signal?: AbortSignal;
  path?: typeof RESPONSES_PATH | typeof RESPONSES_COMPACT_PATH;
}

export async function callCodexResponses(
  options: CallCodexResponsesOptions,
): Promise<Response> {
  const { request, account, config } = options;
  const body = options.body ?? request.body;
  const path = options.path ?? RESPONSES_PATH;
  const isCompact = path === RESPONSES_COMPACT_PATH;
  const stream = isCompact ? false : !!body.stream;
  const url = `${BASE_URL}${path}`;
  const timeoutMs = stream
    ? config.timeouts["stream-messages-ms"]
    : config.timeouts["messages-ms"];
  const headers = buildHeaders(account, stream, config);
  // Per-request stats slot (seeded in server.ts); absent in unit tests.
  const statsSlot = (request as any)?.res?.locals?.stats as
    | Record<string, any>
    | undefined;

  let outBody = body;
  if (isCompact) {
    headers.Accept = "application/json";
    const seed = compactSessionSeed(request.body ?? body, request);
    headers.session_id = firstHeader(request, "session_id").trim() || seed;
    headers.conversation_id =
      firstHeader(request, "conversation_id").trim() || seed;
  } else {
    // Mirror the official codex CLI (codex-rs/core/src/client.rs): one stable
    // per-conversation key, sent as body `prompt_cache_key` AND as the
    // `session-id` header ("ChatGPT derives cache affinity from the Responses
    // session-id header"), with `thread-id` and `x-client-request-id`
    // alongside. Without it the backend does not route a conversation's turns
    // to the same cache, so every turn re-pays for its whole prefix.
    const key = conversationCacheKey(request, body);
    if (key) {
      if (statsSlot) {
        statsSlot.convKeyHash = createHash("sha256")
          .update(key)
          .digest("hex")
          .slice(0, 16);
      }
      outBody = { ...body, prompt_cache_key: key };
      headers["session-id"] = key;
      headers["thread-id"] = key;
      headers["x-client-request-id"] = key;
    }
  }

  const fetchStartedAt = Date.now();
  try {
    const upstream = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(outBody),
      signal: withTimeoutSignal(timeoutMs, options.signal),
    });
    if (statsSlot) {
      // Last attempt wins: retries overwrite, so the row describes the call
      // whose answer the caller got.
      statsSlot.headersMs = Date.now() - fetchStartedAt;
      const id =
        upstream.headers.get("x-request-id") ||
        upstream.headers.get("openai-request-id") ||
        upstream.headers.get("cf-ray");
      if (id) statsSlot.upstreamRequestId = id.slice(0, 80);
    }
    return upstream;
  } catch (err: any) {
    // undici's "fetch failed" hides the real cause — surface it.
    const cause = err?.cause;
    const detail = cause
      ? `${cause.code || cause.name || "error"}: ${cause.message || String(cause)}`
      : err?.message || String(err);
    throw new Error(`codex upstream fetch failed: ${detail}`);
  }
}
