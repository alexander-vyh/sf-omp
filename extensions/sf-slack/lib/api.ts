/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Slack API callers, user cache, channel cache, and rate-limit handling.
 *
 * Best practice used here:
 * - parse JSON as `unknown`
 * - narrow once at the boundary
 * - return typed endpoint payloads to the rest of the extension
 *
 * Rate-limit behavior (P6 — added for VP-demo polish):
 * - All outgoing Slack calls flow through `withSlot()` — a tiny in-process
 *   semaphore (MAX_CONCURRENT=6) so parallel tool calls do not burst past
 *   Slack's tier-2/3 budgets.
 * - On HTTP 429 we retry once only when Slack's Retry-After fits the local
 *   wait budget. Longer waits surface as rate-limit errors with the cooldown.
 */
import {
  SLACK_API_BASE,
  ENV_TEAM_ID,
  type ApiErr,
  type ApiResult,
  type ChatDeleteScheduledMessageResponse,
  type ChatPostMessageResponse,
  type ChatScheduleMessageResponse,
  type ChatScheduledMessagesListResponse,
  type ConversationsInfoResponse,
  type ConversationsListResponse,
  type ConversationsMembersResponse,
  type ConversationsOpenResponse,
  type AssistantSearchContextResponse,
  type AuthTeamsListResponse,
  type SearchMessagesResponse,
  type SlackConversation,
  type SlackSearchMatch,
  type JsonCompatibleParams,
  type UsersInfoResponse,
  type UsersListResponse,
} from "./types.ts";
// Outbound HTTP uses Node's global fetch. Since pi 0.75.x, pi sets a
// process-wide undici dispatcher (`allowH2: false` + `undici.install()`)
// that pins HTTP/1.1 and unifies fetch globals — both fixes that previously
// forced a node:https-backed shim here. See pi 0.75.1 (#4650-#4653) and
// pi 0.75.3 (#4681) in the pi changelog. sf-pi's package.json peer-deps
// pin pi >= 0.76.0 so users on older pi don't reach this code path.

interface SlackApiEnvelope {
  ok?: boolean;
  error?: string;
  needed?: string;
  provided?: string;
  response_metadata?: {
    messages?: string[];
  };
}

type FormParams = Record<string, string | number | boolean | undefined>;

// ─── Granted-scope cache (P1) ──────────────────────────────────────────────────
//
// Slack returns the scopes actually granted to the current token on every
// successful response via the `X-OAuth-Scopes` header. That is the only
// authoritative source — the scopes we *requested* at OAuth time can drift
// from what the workspace actually approved. We opportunistically update this
// cache on every API response so the rest of the extension (scope probe,
// auth-status render, per-action gates) can answer "do we have scope X?"
// without making extra calls.

let grantedScopes: Set<string> | null = null;

/** Read-only view of the scopes Slack has told us the token actually has.
 *  Returns null when no Slack response has been captured yet. */
export function getGrantedScopes(): Set<string> | null {
  return grantedScopes ? new Set(grantedScopes) : null;
}

/** Seed the granted-scope cache from trusted persisted state.
 *
 * Used at session_start to apply last-known scope gating before the live
 * Slack auth probe completes. The next successful Slack response overwrites
 * this cache from the authoritative X-OAuth-Scopes header. */
export function seedGrantedScopesForStartup(scopes: readonly string[]): void {
  const normalized = scopes.map((scope) => scope.trim()).filter(Boolean);
  grantedScopes = normalized.length > 0 ? new Set(normalized) : null;
}

/** True when Slack told us the token has `scope`. When nothing has been
 *  captured yet (grantedScopes === null) we return `true` — the header is
 *  unknown, not denied, and we don't want to falsely pre-gate callers before
 *  the first response lands. Callers that *require* certainty should call
 *  `hasScopeKnown()`. */
export function hasScope(scope: string): boolean {
  if (!grantedScopes) return true;
  return grantedScopes.has(scope);
}

/** True only when the granted-scope cache has been populated AND contains
 *  `scope`. Use this in places where a false-positive would lead to a worse
 *  experience than a false-negative (e.g. the mismatch warning). */
export function hasScopeKnown(scope: string): boolean {
  return grantedScopes !== null && grantedScopes.has(scope);
}

/** Convenience: any-of check used by the scope probe. */
export function hasAnyScope(scopes: string[]): boolean {
  if (!grantedScopes) return true;
  for (const scope of scopes) {
    if (grantedScopes.has(scope)) return true;
  }
  return false;
}

/** Test-only reset hook. Not re-exported via any public barrel. */
export function _resetGrantedScopes(): void {
  grantedScopes = null;
}

function captureAuthHeaders(response: Response): void {
  // Slack sends this header on every OK response and on many error responses
  // as well. Only overwrite the cache when the header is present so a 5xx
  // without the header doesn't wipe a previously-known good value.
  const headerValue = response.headers.get("x-oauth-scopes");
  if (!headerValue) return;
  const parsed = headerValue
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
  grantedScopes = new Set(parsed);
}

// ─── Token type detection (P1) ─────────────────────────────────────────────────
//
// Slack token prefixes tell us a lot about what the token can do. Canvas
// writes and some admin endpoints require a user (xoxp-) token; bot (xoxb-)
// tokens reject those calls with `bot_scopes_not_found` / `not_allowed_token_type`.
// Detecting this up front lets us return a clearer error before we hit the API.

export type SlackTokenType = "user" | "bot" | "app" | "unknown";

export function detectTokenType(token: string | undefined): SlackTokenType {
  if (!token) return "unknown";
  if (token.startsWith("xoxp-")) return "user";
  if (token.startsWith("xoxb-")) return "bot";
  if (token.startsWith("xoxa-") || token.startsWith("xapp-")) return "app";
  return "unknown";
}

// ─── Concurrency cap + Retry-After (P6) ────────────────────────────────────────

/** Max in-flight Slack API calls at once. Keeps parallel tool calls from
 *  instantly tripping Slack's tier-2/3 rate limits.
 *
 *  Tuned up from 3 → 6 after profiling showed the 3-wide cap was the
 *  dominant factor in perceived slack_research latency: a single research
 *  call easily queues 20+ reads (channel resolve → search fallbacks →
 *  thread replies → users.info warming), and at 3-wide every third hop
 *  paid a full semaphore round-trip. Slack tier-3 budgets (50+/min) still
 *  leave plenty of headroom; tier-2 endpoints (conversations.list,
 *  users.list) we only issue one-at-a-time anyway. */
const MAX_CONCURRENT = 6;
/** Don't wait more than this long before retrying an HTTP 429. */
const MAX_RETRY_WAIT_SECONDS = 25;
/** Per-request timeout (ms). Bounds a single Slack HTTP call so a half-open
 *  TCP connection or middlebox stall can't hang a tool invocation forever.
 *  Slack p99 for the endpoints we call is well under 10 s; 30 s is generous. */
const REQUEST_TIMEOUT_MS = 30_000;

let inFlight = 0;
const waitQueue: Array<() => void> = [];

/** Run `fn` through the global Slack-API concurrency semaphore. */
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waitQueue.push(resolve));
  }
  inFlight++;
  try {
    return await fn();
  } finally {
    inFlight--;
    const next = waitQueue.shift();
    if (next) next();
  }
}

/** Compose a per-request timeout signal with the caller's signal (if any)
 *  using AbortSignal.any. Returns the composite signal plus a flag the
 *  caller can check to tell a timeout-triggered abort from a user abort. */
function withRequestTimeout(signal: AbortSignal | undefined): {
  signal: AbortSignal;
  timeoutSignal: AbortSignal;
} {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  return { signal: combined, timeoutSignal };
}

function readRetryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

/** Retry an HTTP 429 once when Retry-After fits the local wait budget.
 *  The request builder is re-invoked so body streams don't get consumed twice.
 *
 *  Each attempt is bounded by REQUEST_TIMEOUT_MS via AbortSignal.timeout
 *  composed with the caller's signal. This is the primary defense against
 *  Slack API calls hanging on half-open TCP connections (issue #17). */
async function fetchWithRetry(
  buildRequest: () => { url: string; init: RequestInit },
  signal?: AbortSignal,
): Promise<Response> {
  const first = buildRequest();
  const firstBudget = withRequestTimeout(signal);
  let response: Response = await fetch(first.url, { ...first.init, signal: firstBudget.signal });

  if (response.status !== 429) return response;

  const waitSeconds = Math.max(1, readRetryAfter(response) ?? 2);
  if (waitSeconds > MAX_RETRY_WAIT_SECONDS) return response;

  await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000 + 100));
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const second = buildRequest();
  const secondBudget = withRequestTimeout(signal);
  response = await fetch(second.url, { ...second.init, signal: secondBudget.signal });
  return response;
}

// ─── Team ID resolution ─────────────────────────────────────────────────────────

let detectedTeamId = "";

/** Remember the workspace team ID detected from auth.test so Enterprise Grid
 *  API calls can include team_id even when SLACK_TEAM_ID is not configured.
 *  An explicit SLACK_TEAM_ID env var still wins, because it may point at a
 *  different workspace inside an Enterprise Grid org. */
export function setDetectedTeamId(teamId: string | undefined): void {
  detectedTeamId = typeof teamId === "string" ? teamId.trim() : "";
}

export function getTeamId(): string {
  return process.env[ENV_TEAM_ID]?.trim() || detectedTeamId;
}

// ─── assistant.search.context channel-types default (P5) ──────────────────────────────
//
// Slack's `assistant.search.context` defaults `channel_types` to public and
// private channels only. If we don't pass the param, DMs and multi-party IMs
// are silently excluded from results — which is almost never what a user
// searching their own workspace wants. Default to the full set so search,
// research, and channel-name lookups all see the same conversation surface.
export const DEFAULT_ASSISTANT_CHANNEL_TYPES = "public_channel,private_channel,mpim,im";

// ─── Limit helper ───────────────────────────────────────────────────────────────

export function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (!value || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

// ─── Timestamp helpers ──────────────────────────────────────────────────────────

export function tsToLabel(ts: string | undefined): string {
  if (!ts) return "unknown-time";
  const millis = Number.parseFloat(ts) * 1000;
  if (!Number.isFinite(millis)) return ts;
  return new Date(millis).toISOString();
}

export function relativeTime(ts: string | undefined): string {
  if (!ts) return "";
  const millis = Number.parseFloat(ts) * 1000;
  if (!Number.isFinite(millis)) return ts;
  const diff = Date.now() - millis;
  if (diff < 0) return "just now";
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return new Date(millis).toLocaleDateString();
}

// ─── Slack API callers ──────────────────────────────────────────────────────────

/** POST with application/x-www-form-urlencoded body. */
export async function slackApi<T>(
  endpoint: string,
  token: string,
  params: FormParams,
  signal?: AbortSignal,
): Promise<ApiResult<T>> {
  const teamId = getTeamId();
  return slackApiForm<T>(
    endpoint,
    token,
    teamId ? { ...params, team_id: params.team_id || teamId } : params,
    signal,
  );
}

async function slackApiForm<T>(
  endpoint: string,
  token: string,
  params: FormParams,
  signal?: AbortSignal,
): Promise<ApiResult<T>> {
  return withSlot(async () => {
    try {
      const response = await fetchWithRetry(() => {
        const body = new URLSearchParams();
        for (const [key, value] of Object.entries(params)) {
          if (value !== undefined && value !== "") body.set(key, String(value));
        }
        return {
          url: `${SLACK_API_BASE}/${endpoint}`,
          init: {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: body.toString(),
          },
        };
      }, signal);

      const json = await safeJson(response);
      captureAuthHeaders(response);
      return toApiResult<T>(response, json);
    } catch (error) {
      return classifyFetchError<T>(error, signal);
    }
  });
}

/** Only Slack's own file host may receive the token on a file download. */
const SLACK_FILES_HOST = "files.slack.com";
/** Canvas exports are small HTML documents; refuse anything far larger. */
const MAX_FILE_DOWNLOAD_BYTES = 5 * 1024 * 1024;

/**
 * GET a private Slack file body (for example a canvas's `url_private_download`).
 *
 * The token is sent only to `https://files.slack.com/`, and redirects are not
 * followed, so it can't leak to another host. A Slack sign-in page or any
 * non-200 response is reported as an error instead of being returned as text.
 */
export async function downloadSlackFileText(
  url: string,
  token: string,
  signal?: AbortSignal,
): Promise<ApiResult<{ text: string; contentType: string }>> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "invalid_download_url" };
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== SLACK_FILES_HOST) {
    return { ok: false, error: "untrusted_download_host" };
  }

  return withSlot(async () => {
    try {
      const response = await fetchWithRetry(
        () => ({
          url: parsed.toString(),
          init: {
            method: "GET",
            headers: { Authorization: `Bearer ${token}` },
            redirect: "manual",
          },
        }),
        signal,
      );
      if (response.status === 429) return { ok: false, error: "rate_limited" };
      if (response.status !== 200) return { ok: false, error: `http_${response.status}` };
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > MAX_FILE_DOWNLOAD_BYTES) return { ok: false, error: "file_too_large" };
      const text = await response.text();
      if (text.length > MAX_FILE_DOWNLOAD_BYTES) return { ok: false, error: "file_too_large" };
      return {
        ok: true,
        data: { text, contentType: response.headers.get("content-type") ?? "" },
      };
    } catch (error) {
      return classifyFetchError<{ text: string; contentType: string }>(error, signal);
    }
  });
}

/** POST with application/json body. */
export async function slackApiJson<T>(
  endpoint: string,
  token: string,
  params: JsonCompatibleParams,
  signal?: AbortSignal,
): Promise<ApiResult<T>> {
  const teamId = getTeamId();
  const paramsWithTeam = teamId ? { ...params, team_id: params.team_id || teamId } : params;

  return withSlot(async () => {
    try {
      const response = await fetchWithRetry(() => {
        return {
          url: `${SLACK_API_BASE}/${endpoint}`,
          init: {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(paramsWithTeam),
          },
        };
      }, signal);

      const json = await safeJson(response);
      captureAuthHeaders(response);
      return toApiResult<T>(response, json);
    } catch (error) {
      return classifyFetchError<T>(error, signal);
    }
  });
}

export async function searchSlackMessages(
  token: string,
  query: string,
  limit: number,
  signal?: AbortSignal,
  assistantQuery = query,
): Promise<ApiResult<{ api: string; matches: SlackSearchMatch[] }>> {
  const assistantParams = {
    query: assistantQuery,
    limit,
    channel_types: DEFAULT_ASSISTANT_CHANNEL_TYPES,
  };
  const realtime = await slackApiJson<AssistantSearchContextResponse>(
    "assistant.search.context",
    token,
    assistantParams,
    signal,
  );
  if (realtime.ok === true) {
    const matches = realtime.data.results?.messages;
    return {
      ok: true,
      data: { api: "assistant.search.context", matches: boundedMatches(matches, limit) },
    };
  }

  const legacy = await searchLegacyMessages(token, query, limit, signal);
  if (legacy.ok === true) {
    return { ok: true, data: { api: "search.messages", matches: legacy.data } };
  }
  return realtime.error === "rate_limited" ? realtime : legacy;
}

/** Org-wide tokens need real workspace IDs, never the enterprise identity. */
export async function listApprovedTeamIds(
  token: string,
  signal?: AbortSignal,
): Promise<ApiResult<string[]>> {
  const teams = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await slackApiForm<AuthTeamsListResponse>(
      "auth.teams.list",
      token,
      { limit: 100, cursor },
      signal,
    );
    if (page.ok === false) return page;
    for (const entry of page.data.teams ?? []) {
      if (entry.id?.startsWith("T")) teams.add(entry.id);
    }
    cursor = page.data.response_metadata?.next_cursor;
  } while (cursor);
  return teams.size
    ? { ok: true, data: Array.from(teams) }
    : { ok: false, error: "team_access_not_granted" };
}

async function searchLegacyMessages(
  token: string,
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<ApiResult<SlackSearchMatch[]>> {
  const team = getTeamId();
  const search = async (teamId?: string): Promise<ApiResult<SlackSearchMatch[]>> => {
    const result = await slackApiForm<SearchMessagesResponse>(
      "search.messages",
      token,
      { query, count: limit, team_id: teamId },
      signal,
    );
    if (result.ok === false) return result;
    return { ok: true, data: boundedMatches(result.data.messages?.matches, limit) };
  };

  // Legacy search requires a workspace ID for org tokens. An enterprise ID
  // from the cached identity is not a workspace; use Slack's approved list.
  if (!team.startsWith("E")) {
    const result = await search(team || undefined);
    if (team || result.ok === true || result.error !== "missing_argument") return result;
  }

  const approved = await listApprovedTeamIds(token, signal);
  if (approved.ok === false) return approved;

  const rows: SlackSearchMatch[][] = [];
  for (const result of await Promise.all(approved.data.map(search))) {
    if (result.ok === false) return result;
    rows.push(result.data);
  }
  if (rows.length === 1) return { ok: true, data: rows[0] };

  // Slack scores are workspace-local. Interleave ranks, deduping shared messages
  // by channel + timestamp even when their permalinks use different domains.
  const matches: SlackSearchMatch[] = [];
  const seen = new Set<string>();
  for (let rank = 0; rank < limit && matches.length < limit; rank++) {
    for (const row of rows) {
      const match = row[rank];
      if (!match) continue;
      const channel = match.channel_id || match.channel?.id;
      const ts = match.ts || match.message_ts;
      const key = channel && ts ? `${channel}:${ts}` : match.permalink;
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      matches.push(match);
      if (matches.length === limit) break;
    }
  }
  return { ok: true, data: matches };
}

function boundedMatches(
  matches: SlackSearchMatch[] | undefined,
  limit: number,
): SlackSearchMatch[] {
  if (!Array.isArray(matches)) return [];
  return matches.length > limit ? matches.slice(0, limit) : matches;
}

/** Turn a thrown fetch error into a typed ApiResult. Re-throws caller-triggered
 *  aborts so user cancel semantics are preserved; maps timeout-triggered aborts
 *  (no caller abort) to `request_timeout`, and any other fetch failure (DNS,
 *  ECONNRESET, TLS, etc.) to `network_error`. The withSlot `finally` handles
 *  releasing the concurrency slot regardless. */
function classifyFetchError<T>(error: unknown, callerSignal?: AbortSignal): ApiResult<T> {
  // Caller cancelled → propagate. Don't swallow user aborts into an ApiResult.
  if (callerSignal?.aborted) throw error;

  const name = (error as { name?: string } | null)?.name;
  if (name === "AbortError" || name === "TimeoutError") {
    return { ok: false, error: "request_timeout" };
  }
  return { ok: false, error: "network_error" };
}

/** Slack sometimes returns non-JSON bodies on 4xx/5xx. Parse defensively. */
async function safeJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function toApiResult<T>(response: Response, json: unknown): ApiResult<T> {
  const envelope = isSlackApiEnvelope(json) ? json : {};

  // Slack sometimes surfaces rate limits as HTTP 429 (with no JSON body) and
  // sometimes as an ok:false envelope with error="ratelimited". Normalize both.
  if (response.status === 429 || envelope.error === "ratelimited") {
    const retryAfter = readRetryAfter(response);
    return {
      ok: false,
      error: "rate_limited",
      messages:
        retryAfter === undefined ? undefined : [`Retry after ${Math.ceil(retryAfter)} seconds.`],
    };
  }

  if (!response.ok) {
    return { ok: false, error: `http_${response.status}` };
  }

  if (!envelope.ok) {
    return {
      ok: false,
      error: envelope.error || "unknown_error",
      needed: envelope.needed,
      provided: envelope.provided,
      messages: sanitizeSlackMetadataMessages(envelope.response_metadata?.messages),
    };
  }

  return { ok: true, data: json as T };
}

function isSlackApiEnvelope(value: unknown): value is SlackApiEnvelope {
  return typeof value === "object" && value !== null;
}

function sanitizeSlackMetadataMessages(messages: string[] | undefined): string[] | undefined {
  if (!Array.isArray(messages)) return undefined;
  const sanitized = messages
    .map((message) =>
      String(message || "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .slice(0, 3);
  return sanitized.length ? sanitized : undefined;
}

// ─── User resolution cache ──────────────────────────────────────────────────────

const userCache = new Map<string, string>();

export function getUserCache(): Map<string, string> {
  return userCache;
}

/** Synchronous best-effort lookup. Returns the display name if cached,
 *  otherwise the original ID. Safe to call from render paths. */
export function resolveUserNameFromCache(userId: string): string {
  if (!userId) return "";
  return userCache.get(userId) || userId;
}

/** Rewrite `<@UID>` and `<@UID|label>` tokens in a message body using the
 *  already-pre-warmed user cache. Zero extra API calls. Unresolved IDs fall
 *  back to their label (if present) or to the original ID. */
export function resolveUserMentionsInText(text: string): string {
  if (!text) return "";
  return text.replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id, label) => {
    const name = userCache.get(id);
    if (name) return `@${name}`;
    if (label) return `@${label}`;
    return `@${id}`;
  });
}

// ─── Channel resolution cache (P6 — VP-demo polish) ────────────────────────────

const channelCache = new Map<string, string>(); // id → name (no leading #)

export function getChannelCache(): Map<string, string> {
  return channelCache;
}

/** Synchronous best-effort lookup for a channel name by ID. Used from render
 *  paths to turn `C0123456789` into `#project-support`. */
export function resolveChannelNameFromCache(channelId: string): string {
  if (!channelId) return "";
  return channelCache.get(channelId) || channelId;
}

/** Harvest `{channel_id, channel_name}` pairs from search / research matches
 *  into the shared channel cache.
 *
 *  Every call to `assistant.search.context` and `search.messages` returns
 *  these fields in each hit; we previously discarded them after rendering,
 *  which meant a follow-up `slack action:'history'` on an ID we just surfaced
 *  would fail verification via `conversations.info` (e.g. on enterprise grid
 *  cross-workspace channels) and fall into the HITL dialog with no way out.
 *
 *  Populating the cache from the response that produced the ID fixes the
 *  dialog both structurally (`resolveChannel` can short-circuit on a
 *  cache-by-ID hit) and cosmetically (the candidate label renders as
 *  `#alpha-dev (C0AAA00001)` instead of the raw ID).
 *
 *  Safe to call on empty/undefined arrays; a no-op when names are missing. */
export function warmChannelCacheFromMatches(
  matches:
    | ReadonlyArray<{
        channel_id?: string;
        channel_name?: string;
        channel?: { id?: string; name?: string };
      }>
    | undefined,
): void {
  if (!matches || matches.length === 0) return;
  for (const match of matches) {
    const id = match.channel_id || match.channel?.id;
    const name = match.channel_name || match.channel?.name;
    if (id && name && name !== id) {
      channelCache.set(id, name);
    }
  }
}

/** Harvest `{author_user_id, author_name/username}` pairs from search /
 *  research matches into the shared user cache.
 *
 *  Mirror of `warmChannelCacheFromMatches`, built for the same failure mode
 *  one level over: `slack_resolve type=user` (and `slack_user action:'list'`)
 *  call `users.list`, which fails with `team_access_not_granted` on enterprise
 *  grid, leaves zero candidates, and the agent is stuck spelling the name
 *  blind. Slackbot, by contrast, side-steps by searching messages/files and
 *  mining author names from the hits.
 *
 *  `assistant.search.context` (and `search.messages`) already carries
 *  `{author_user_id, username, author_name}` in every hit. Populating the
 *  cache from those hits lets `findUsersInCache` return useful candidates
 *  even when the directory is gated.
 *
 *  Safe to call on empty/undefined arrays; a no-op when names are missing. */
export function warmUserCacheFromMatches(
  matches:
    | ReadonlyArray<{
        author_user_id?: string;
        user?: string;
        username?: string;
        author_name?: string;
      }>
    | undefined,
): void {
  if (!matches || matches.length === 0) return;
  for (const match of matches) {
    const id = match.author_user_id || match.user;
    const name = match.author_name || match.username;
    if (id && name && name !== id) {
      // Prefer the first good name we see; don't clobber a cached
      // display_name with a later, less-rich author_name from another hit.
      if (!userCache.has(id) || userCache.get(id) === id) {
        userCache.set(id, name);
      }
    }
  }
}

/** Best-effort async resolve of a channel ID to its name. Uses
 *  `conversations.info` first; on missing-scope falls back to
 *  `assistant.search.context` (which returns channel_name in hits).
 *  Silently caches the ID as its own name on failure so we don't
 *  thrash the API. */
export async function resolveChannelName(
  token: string,
  channelId: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!channelId) return "";
  const cached = channelCache.get(channelId);
  if (cached) return cached;

  // Fast path: conversations.info
  const info = await slackApi<ConversationsInfoResponse>(
    "conversations.info",
    token,
    { channel: channelId },
    signal,
  );
  if (info.ok && info.data.channel?.name) {
    channelCache.set(channelId, info.data.channel.name);
    return info.data.channel.name;
  }

  const name = await searchChannelName(token, channelId, signal);
  if (name) {
    channelCache.set(channelId, name);
    return name;
  }

  // Cache the ID as its own "name" to avoid repeat lookups this session.
  channelCache.set(channelId, channelId);
  return channelId;
}

/** Search fallback for a channel name. Include DMs + MPIMs so ID-to-name
 *  resolution works for conversations that wouldn't appear under the default
 *  public/private filter. */
async function searchChannelName(
  token: string,
  channelId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const searchParams: Record<string, string | number> = {
    query: `in:${channelId}`,
    count: 1,
    channel_types: DEFAULT_ASSISTANT_CHANNEL_TYPES,
  };
  const teamId = getTeamId();
  if (teamId) searchParams.team_id = teamId;

  const search = await slackApiJson<AssistantSearchContextResponse>(
    "assistant.search.context",
    token,
    searchParams,
    signal,
  );
  const hit = search.ok ? search.data.results?.messages?.[0] : undefined;
  return hit?.channel_name || hit?.channel?.name || undefined;
}

// ─── Conversation display labels ────────────────────────────────────────────────
//
// A channel name can't label every conversation: Slack gives DMs no name and
// group DMs only a generated `mpdm-a--b--c-1` slug that includes the caller.
// Labels live apart from `channelCache`, which `resolve.ts` matches against
// user-typed channel names.

const conversationLabelCache = new Map<string, string>(); // id → display label
let detectedUserId = "";

/** Remember the authenticated user so group DM labels can leave them out.
 *  A different user invalidates labels built for the previous one. */
export function setDetectedUserId(userId: string | undefined): void {
  const next = typeof userId === "string" ? userId.trim() : "";
  if (next !== detectedUserId) conversationLabelCache.clear();
  detectedUserId = next;
}

export function getConversationLabelCache(): Map<string, string> {
  return conversationLabelCache;
}

/** Synchronous lookup of a resolved label (`#name`, `DM with …`, `Group DM with …`). */
export function resolveConversationLabelFromCache(conversationId: string): string | undefined {
  if (!conversationId) return undefined;
  return conversationLabelCache.get(conversationId);
}

/** Build and cache the display label for a conversation object: channels as
 *  `#name`, DMs after the other member, and group DMs after their members
 *  other than the caller. Group DMs fall back to Slack's slug only when the
 *  member list or every member name is unavailable. Returns undefined when no
 *  human-readable label exists. */
export async function labelConversation(
  token: string,
  conversation: SlackConversation,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const id = conversation.id;
  if (!id) return undefined;
  const cached = conversationLabelCache.get(id);
  if (cached) return cached;
  if (conversation.name) channelCache.set(id, conversation.name);

  let label: string | undefined;
  if (conversation.is_im) {
    if (conversation.user) {
      const name = await resolveUserName(token, conversation.user, signal);
      if (name !== conversation.user) label = `DM with ${name}`;
    }
  } else if (conversation.is_mpim) {
    label = await labelGroupDm(token, id, signal);
    if (!label && conversation.name) label = `#${conversation.name}`;
  } else if (conversation.name) {
    label = `#${conversation.name}`;
  }

  if (label) conversationLabelCache.set(id, label);
  return label;
}

async function labelGroupDm(
  token: string,
  conversationId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const members = await slackApi<ConversationsMembersResponse>(
    "conversations.members",
    token,
    { channel: conversationId, limit: 100 },
    signal,
  );
  if (!members.ok || !Array.isArray(members.data.members)) return undefined;
  const others = members.data.members.filter((id) => id && id !== detectedUserId);
  if (others.length === 0) return undefined;
  const names = await resolveUserNames(token, others, signal);
  const labels = others.map((id) => names.get(id) || id);
  if (labels.every((label, index) => label === others[index])) return undefined;
  return `Group DM with ${labels.join(", ")}`;
}

/** Resolve a conversation ID to its display label (see `labelConversation`).
 *  Uses one `conversations.info` call, plus user lookups for DMs and group
 *  DMs; falls back to search only when the token lacks the info scope.
 *  Returns undefined when Slack offers no readable label. */
export async function resolveConversationLabel(
  token: string,
  conversationId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!conversationId) return undefined;
  const cached = conversationLabelCache.get(conversationId);
  if (cached) return cached;

  const info = await slackApi<ConversationsInfoResponse>(
    "conversations.info",
    token,
    { channel: conversationId },
    signal,
  );
  if (info.ok && info.data.channel) {
    return labelConversation(token, { ...info.data.channel, id: conversationId }, signal);
  }
  if (!info.ok && (info as ApiErr).error === "missing_scope") {
    const name = await searchChannelName(token, conversationId, signal);
    if (name) {
      channelCache.set(conversationId, name);
      const label = `#${name}`;
      conversationLabelCache.set(conversationId, label);
      return label;
    }
  }
  return undefined;
}

export async function resolveUserName(
  token: string,
  userId: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!userId) return "unknown-user";
  const cached = userCache.get(userId);
  if (cached) return cached;

  const result = await slackApi<UsersInfoResponse>("users.info", token, { user: userId }, signal);
  if (result.ok) {
    const name = getBestUserName(result.data.user) || userId;
    userCache.set(userId, name);
    return name;
  }

  userCache.set(userId, userId);
  return userId;
}

export async function resolveUserNames(
  token: string,
  userIds: string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter(Boolean))];
  const results = new Map<string, string>();

  for (let i = 0; i < unique.length; i += 10) {
    const batch = unique.slice(i, i + 10);
    const names = await Promise.all(batch.map((id) => resolveUserName(token, id, signal)));
    batch.forEach((id, idx) => results.set(id, names[idx]));
  }

  return results;
}

/** Warm the shared user cache for every ID in `userIds` that isn't already
 *  cached. Fire-and-forget style: callers don't need the return map; the
 *  render path reads directly from the cache afterwards.
 *
 *  This is the "always resolve" entry point used by the tool layer so that
 *  raw `<@UID>` tokens and author IDs never reach the renderer. */
export async function warmUserCacheForIds(
  token: string,
  userIds: string[],
  signal?: AbortSignal,
): Promise<void> {
  if (!userIds.length) return;
  const cache = userCache;
  const missing = [...new Set(userIds.filter(Boolean))].filter((id) => !cache.has(id));
  if (missing.length === 0) return;
  await resolveUserNames(token, missing, signal);
}

/** Pre-warm the user cache with the first page of workspace users. */
export async function prewarmUserCache(token: string, signal?: AbortSignal): Promise<number> {
  const result = await slackApi<UsersListResponse>("users.list", token, { limit: 200 }, signal);
  if (!result.ok) return 0;

  const members = Array.isArray(result.data.members) ? result.data.members : [];
  for (const member of members) {
    const name = getBestUserName(member);
    if (member.id && name) {
      userCache.set(member.id, name);
    }
  }
  return userCache.size;
}

/** Pre-warm the channel cache with the first page of channels the user is a
 *  member of. Best-effort: needs `channels:read` / `groups:read`. Without
 *  those scopes this is a no-op and the render path falls back to raw IDs,
 *  which is still correct, just less pretty.
 *
 *  Called from session_start (fire-and-forget) so that the very first
 *  `slack` tool invocation's renderCall header can already show
 *  `#alpha-dev` instead of `#C0BBB00002`. */
export async function prewarmChannelCache(token: string, signal?: AbortSignal): Promise<number> {
  const result = await slackApi<ConversationsListResponse>(
    "conversations.list",
    token,
    {
      limit: 200,
      exclude_archived: true,
      types: "public_channel,private_channel",
    },
    signal,
  );
  if (!result.ok) return 0;

  const channels = Array.isArray(result.data.channels) ? result.data.channels : [];
  for (const channel of channels) {
    if (channel.id && channel.name) {
      channelCache.set(channel.id, channel.name);
    }
  }
  return channelCache.size;
}

function getBestUserName(user?: {
  name?: string;
  real_name?: string;
  profile?: {
    display_name?: string;
    real_name?: string;
  };
}): string | undefined {
  if (!user) return undefined;
  return user.profile?.display_name || user.profile?.real_name || user.real_name || user.name;
}

// ─── Error helpers ──────────────────────────────────────────────────────────────

// ─── chat.* write helpers + conversations.open ─────────────────────────────────
//
// Typed helpers for the endpoints slack_send / slack_schedule touch. chat.*
// writes go through the JSON caller because Slack recommends JSON bodies for
// non-trivial `text` (preserves newlines and unicode without URL-encoding
// gotchas). conversations.open is form-encoded to match Slack's example.

export async function chatPostMessage(
  token: string,
  body: JsonCompatibleParams,
  signal?: AbortSignal,
): Promise<ApiResult<ChatPostMessageResponse>> {
  return slackApiJson<ChatPostMessageResponse>("chat.postMessage", token, body, signal);
}

export async function chatScheduleMessage(
  token: string,
  body: JsonCompatibleParams,
  signal?: AbortSignal,
): Promise<ApiResult<ChatScheduleMessageResponse>> {
  return slackApiJson<ChatScheduleMessageResponse>("chat.scheduleMessage", token, body, signal);
}

export async function chatScheduledMessagesList(
  token: string,
  body: JsonCompatibleParams,
  signal?: AbortSignal,
): Promise<ApiResult<ChatScheduledMessagesListResponse>> {
  return slackApiJson<ChatScheduledMessagesListResponse>(
    "chat.scheduledMessages.list",
    token,
    body,
    signal,
  );
}

export async function chatDeleteScheduledMessage(
  token: string,
  body: JsonCompatibleParams,
  signal?: AbortSignal,
): Promise<ApiResult<ChatDeleteScheduledMessageResponse>> {
  return slackApiJson<ChatDeleteScheduledMessageResponse>(
    "chat.deleteScheduledMessage",
    token,
    body,
    signal,
  );
}

export async function conversationsOpenDM(
  token: string,
  userIds: string[],
  signal?: AbortSignal,
): Promise<ApiResult<ConversationsOpenResponse>> {
  return slackApi<ConversationsOpenResponse>(
    "conversations.open",
    token,
    { users: userIds.join(","), return_im: true },
    signal,
  );
}

export function summarizeSlackError(
  error: string,
  needed?: string,
  provided?: string,
  messages?: string[],
): string {
  const detailSuffix = formatSlackErrorDetails(messages);
  switch (error) {
    case "missing_scope":
      return (
        `Slack token is missing required scope. Needed: ${needed || "unknown"}. ` +
        `Provided: ${provided || "unknown"}. Re-auth after the Slack app/workspace has approved the needed scopes.`
      );
    case "not_authed":
    case "invalid_auth":
    case "token_revoked":
      return "Slack auth is invalid or missing. Run /login sf-slack in interactive TUI mode, then /sf-slack refresh; use SLACK_USER_TOKEN for automation.";
    case "token_expired":
      return "Slack token expired. Try /sf-slack refresh; if it cannot refresh the saved credential, set SLACK_USER_TOKEN before starting Pi.";
    case "bot_scopes_not_found":
    case "not_allowed_token_type":
      return (
        "Slack rejected this action because the token type is wrong. " +
        "This workspace needs a user token (xoxp-) for canvas writes and some admin calls, but the configured token appears to be a bot token (xoxb-) or app token. " +
        "Run /login sf-slack with a user token, then /sf-slack refresh; use SLACK_USER_TOKEN for automation."
      );
    case "channel_not_found":
      return "Slack channel not found or the token cannot access it.";
    case "not_in_channel":
      return "Slack rejected the send: the token is not a member of the target channel. Join the channel first, or use a channel where the user is a member.";
    case "is_archived":
      return "Slack rejected the send: the target channel is archived.";
    case "msg_too_long":
      return "Slack rejected the send: message body exceeds the 40,000-character limit. Shorten the text and try again.";
    case "no_text":
      return "Slack rejected the send: message body is empty.";
    case "cannot_dm_bot":
      return "Slack rejected the send: cannot DM a bot user. Pick a human recipient.";
    case "missing_argument":
      return "Slack API reported a missing required argument. On Enterprise Grid, run /sf-slack refresh or set SLACK_TEAM_ID so calls can include team_id.";
    case "thread_not_found":
      return "Slack thread not found. Ensure the ts is a valid parent message timestamp.";
    case "time_in_past":
      return "Slack rejected the schedule time because it is in the past.";
    case "time_too_far":
      return "Slack can only schedule messages up to 120 days in the future.";
    case "invalid_time":
      return "Slack rejected the schedule time. Use a Unix timestamp in seconds.";
    case "restricted_too_many":
      return "Slack rejected the schedule because too many messages are already scheduled in that channel for that 5-minute window.";
    case "invalid_scheduled_message_id":
      return "Slack could not find that scheduled message, or it is already posted/deleted or too close to posting to delete.";
    case "rate_limited":
    case "http_429":
      return `Slack is rate-limiting this request.${detailSuffix || " Retry later."}`;
    case "team_access_not_granted":
      return (
        "Slack denied access to the requested workspace (team_access_not_granted). " +
        "This does not mean SF Slack is disconnected or establish a missing scope. " +
        "Verify the workspace ID and the app's approved workspaces before requesting permission changes. " +
        "Name-filtered channel discovery can use message search, but those results are only partial."
      );
    case "request_timeout":
      return (
        "Slack API call timed out after 30s. This is usually a half-open TCP connection or a network hop stalling mid-response. " +
        "Retry the command. If it keeps timing out, check VPN/proxy settings or try again in a minute."
      );
    case "network_error":
      return "Slack API call failed due to a network error (DNS, connection reset, or TLS). Retry the command; check connectivity if it persists.";
    case "invalid_arguments":
      return `Slack API reported invalid arguments.${detailSuffix}`;
    default:
      return `Slack API error: ${error}${detailSuffix}`;
  }
}

function formatSlackErrorDetails(messages: string[] | undefined): string {
  if (!messages?.length) return "";
  return ` Details: ${messages.join("; ")}`;
}

export function errorResult(
  error: string,
  needed?: string,
  provided?: string,
  messages?: string[],
) {
  return {
    content: [
      { type: "text" as const, text: summarizeSlackError(error, needed, provided, messages) },
    ],
    details: { ok: false, reason: error, needed, provided, messages },
  };
}
