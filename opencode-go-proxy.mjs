#!/usr/bin/env node
/**
 * opencode-go-proxy
 *
 * Proxy local compatible con OpenAI delante de OpenCode Go.
 *
 * Replica lo que hace OpenCode CLI:
 *   - session id estable por conversacion (afinidad de proveedor + prompt cache)
 *   - keep-alive hacia el upstream y HTTP/1.1 pipelining respetuoso
 *   - reintentos con backoff + jitter y honor de Retry-After
 *   - cancelacion real del upstream cuando el cliente aborta (Stop en Copilot)
 *   - descubrimiento de modelos via GET /v1/models
 *   - telemetria de uso/coste/cache por request
 *
 * Sin dependencias. Node >= 18.  Uso: node opencode-go-proxy.mjs
 */

import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { isMainModule } from "./config.mjs";

// ---------------------------------------------------------------------------
// Configuracion
// ---------------------------------------------------------------------------

const DEFAULTS = {
  port: 8787,
  host: "127.0.0.1",
  upstreamBase: "https://opencode.ai/inference/go",
  requestTimeoutMs: 30 * 60 * 1000,
  firstByteTimeoutMs: 120 * 1000,
  idleTimeoutMs: 180 * 1000,
  maxAttempts: 3,
  networkMaxAttempts: 5,
  agentRebuildAfter: 2,
  modelsTtlMs: 5 * 60 * 1000,
  maxBodyBytes: 64 * 1024 * 1024,
  logLevel: "info",
  userAgent: "opencode-go-proxy/2.0 (local)",
  modelsFilter: "all",
  injectStreamUsage: true,
  stripModelDecorations: false,
  modelAliases: {},
  upstreamHeaders: {}
};

function envInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function envBool(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return !/^(0|false|no|off|disabled)$/i.test(String(raw).trim());
}

function stringMap(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

function envJsonMap(env, name) {
  const raw = env[name];
  if (!raw) return {};
  try {
    return stringMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

function readConfig(env = process.env, overrides = {}) {
  // `fileConfig` es el contenido de ~/.opencode-go-proxy/config.json. Se extrae
  // para no propagarlo al objeto de configuracion resultante: el archivo solo
  // aporta valores por defecto, las variables de entorno siguen ganando.
  const { fileConfig = null, ...rest } = overrides;
  const fromFile = fileConfig && typeof fileConfig === "object" ? fileConfig : {};
  const filePort = Number(fromFile.port);
  const defaultPort = Number.isFinite(filePort) && filePort > 0 && filePort <= 65535 ? Math.trunc(filePort) : DEFAULTS.port;
  const cfg = {
    port: envInt(env, "PORT", Math.trunc(Number(env.PROXY_PORT)) || defaultPort),
    host: env.PROXY_BIND || env.HOST || fromFile.host || DEFAULTS.host,
    upstreamBase: String(
      overrides.upstreamBase || env.UPSTREAM_BASE || env.OPENCODE_BASE_URL || DEFAULTS.upstreamBase
    ).replace(/\/+$/, ""),
    requestTimeoutMs: envInt(env, "REQUEST_TIMEOUT_MS", DEFAULTS.requestTimeoutMs),
    firstByteTimeoutMs: envInt(env, "FIRST_BYTE_TIMEOUT_MS", DEFAULTS.firstByteTimeoutMs),
    idleTimeoutMs: envInt(env, "IDLE_TIMEOUT_MS", DEFAULTS.idleTimeoutMs),
    maxAttempts: Math.max(1, envInt(env, "MAX_ATTEMPTS", DEFAULTS.maxAttempts)),
    networkMaxAttempts: Math.max(1, envInt(env, "NETWORK_MAX_ATTEMPTS", DEFAULTS.networkMaxAttempts)),
    agentRebuildAfter: Math.max(1, envInt(env, "AGENT_REBUILD_AFTER", DEFAULTS.agentRebuildAfter)),
    modelsTtlMs: envInt(env, "MODELS_TTL_MS", DEFAULTS.modelsTtlMs),
    maxBodyBytes: envInt(env, "MAX_BODY_BYTES", DEFAULTS.maxBodyBytes),
    logLevel: String(env.LOG_LEVEL || DEFAULTS.logLevel).toLowerCase(),
    userAgent: env.USER_AGENT || DEFAULTS.userAgent,
    modelsFilter: String(env.MODELS_FILTER || DEFAULTS.modelsFilter).toLowerCase(),
    injectStreamUsage: envBool(env, "INJECT_STREAM_USAGE", DEFAULTS.injectStreamUsage),
    stripModelDecorations: envBool(env, "STRIP_MODEL_DECORATIONS", DEFAULTS.stripModelDecorations),
    modelAliases: envJsonMap(env, "MODEL_ALIASES"),
    // Headers que se anaden a toda peticion saliente. La variable de entorno
    // gana sobre el archivo, igual que el resto de la configuracion.
    upstreamHeaders: {
      ...stringMap(fromFile.upstreamHeaders),
      ...envJsonMap(env, "UPSTREAM_HEADERS")
    }
  };
  return { ...cfg, ...rest, upstreamBase: String(rest.upstreamBase || cfg.upstreamBase).replace(/\/+$/, "") };
}

// ---------------------------------------------------------------------------
// Logging estructurado (nunca loguea Authorization)
// ---------------------------------------------------------------------------

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function createLogger(level, sink) {
  const threshold = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  const emit = (lvl) => (fields) => {
    if (LEVELS[lvl] < threshold) return;
    const parts = [`${new Date().toISOString()} ${lvl}`];
    for (const [k, v] of Object.entries(fields || {})) {
      if (v === null || v === undefined || v === "") continue;
      parts.push(`${k}=${String(v).replace(/[\r\n]+/g, " ")}`);
    }
    sink(parts.join(" "));
  };
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    level: threshold
  };
}

// ---------------------------------------------------------------------------
// Utilidades HTTP
// ---------------------------------------------------------------------------

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length"
]);

const ALLOW = "GET, HEAD, POST, OPTIONS";

function looksLikeJson(buf) {
  if (!buf || !buf.length) return false;
  const max = Math.min(buf.length, 8);
  for (let i = 0; i < max; i++) {
    const c = buf[i];
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
    return c === 0x7b || c === 0x5b; // { or [
  }
  return false;
}

function parseJsonObject(buf) {
  if (!looksLikeJson(buf)) return null;
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function headerValue(headers, name) {
  const raw = headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function forwardRequestHeaders(req, { sessionId, userAgent, streaming, extraHeaders }) {
  const out = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name)) continue;
    if (name === "x-opencode-session") continue;
    if (name === "accept-encoding") continue;
    out[name] = value;
  }
  // Los headers configurados ganan sobre los que envie el cliente.
  for (const [name, value] of Object.entries(extraHeaders || {})) {
    const key = String(name).toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    out[key] = value;
  }
  out["user-agent"] = headerValue(req.headers, "user-agent") || userAgent;
  out["x-opencode-session"] = sessionId;
  if (streaming) out["accept-encoding"] = "identity";
  else if (headerValue(req.headers, "accept-encoding")) {
    out["accept-encoding"] = headerValue(req.headers, "accept-encoding");
  }
  return out;
}

function forwardResponseHeaders(upstreamHeaders, { sse }) {
  const out = {};
  for (const [name, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name)) continue;
    if (name === "transfer-encoding") continue;
    out[name] = value;
  }
  if (sse) {
    out["cache-control"] = "no-cache, no-transform";
    out["x-accel-buffering"] = "no";
    if (!out["content-type"]) out["content-type"] = "text/event-stream; charset=utf-8";
  }
  return out;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const buf = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buf.length,
    ...extraHeaders
  });
  res.end(buf);
}

function sendError(res, status, message, code, extraHeaders = {}) {
  sendJson(res, status, { error: { message, type: status >= 500 ? "proxy_error" : "invalid_request_error", code } }, extraHeaders);
}

function waitDrain(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function parseRetryAfter(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds * 1000;
  }
  const when = Date.parse(trimmed);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return null;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const RETRYABLE_ERRORS = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "socket hang up",
  "first_byte_timeout"
]);

function isRetryableError(err) {
  if (!err) return false;
  if (err.code === "UND_ERR_HEADERS_TIMEOUT" || err.code === "UND_ERR_BODY_TIMEOUT") return true;
  if (err.code && RETRYABLE_ERRORS.has(err.code)) return true;
  return RETRYABLE_ERRORS.has(String(err.message || ""));
}

function computeBackoff(attempt, retryAfterMs) {
  if (retryAfterMs !== null && retryAfterMs !== undefined) return Math.min(retryAfterMs, 30_000);
  const base = Math.min(250 * 2 ** (attempt - 1), 5_000);
  return base + Math.floor(Math.random() * 250);
}

// Tras un cambio de red la conectividad tarda segundos en volver; el backoff
// corto de arriba no alcanza. Estos son mas largos y con menos jitter.
function computeNetworkBackoff(attempt) {
  return Math.min(1000 * 2 ** (attempt - 1), 8000);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const API_PREFIXES = ["/openai/", "/anthropic/", "/google/", "/systemone/"];

function resolveRoute(method, pathname) {
  const p = (pathname || "/").replace(/\/+$/, "") || "/";
  const isRead = method === "GET" || method === "HEAD";

  if (isRead) {
    if (p === "/v1/models" || p === "/models") return { kind: "models" };
    if (p === "/healthz" || p === "/health") return { kind: "health" };
    if (p === "/") return { kind: "info" };
    return { kind: "method_not_allowed" };
  }

  if (method !== "POST") return { kind: "method_not_allowed" };

  if (API_PREFIXES.some((prefix) => p.startsWith(prefix))) {
    return { kind: "proxy", api: "passthrough", path: p };
  }

  if (p === "/" || /\/chat\/completions$/.test(p)) {
    return { kind: "proxy", api: "chat", path: "/openai/v1/chat/completions" };
  }
  if (/\/responses$/.test(p)) {
    return { kind: "proxy", api: "responses", path: "/openai/v1/responses" };
  }
  if (/\/messages$/.test(p)) {
    return { kind: "proxy", api: "messages", path: "/anthropic/v1/messages" };
  }
  if (/\/embeddings$/.test(p)) {
    return { kind: "proxy", api: "embeddings", path: "/openai/v1/embeddings" };
  }
  return { kind: "not_found" };
}

// ---------------------------------------------------------------------------
// Session id estable (nucleo del comportamiento de OpenCode CLI)
// ---------------------------------------------------------------------------

const SESSION_HEADER_ORDER = [
  "x-opencode-session",
  "x-conversation-id",
  "x-session-id",
  "x-client-conversation-id",
  "conversation_id"
];

function sanitizeSession(value) {
  const cleaned = String(value).trim().replace(/[^\x21-\x7e]/g, "");
  return cleaned.length > 128 ? cleaned.slice(0, 128) : cleaned;
}

function sessionFromHeaders(headers) {
  for (const name of SESSION_HEADER_ORDER) {
    const value = headerValue(headers, name);
    if (typeof value === "string" && value.trim()) return sanitizeSession(value);
  }
  return null;
}

function contentText(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return null;
  const parts = [];
  for (const part of value) {
    if (typeof part === "string") parts.push(part);
    else if (part && typeof part === "object" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.length ? parts.join("\n") : null;
}

function messagesOf(body) {
  if (!body || typeof body !== "object") return [];
  for (const key of ["messages", "input", "contents"]) {
    if (Array.isArray(body[key])) return body[key];
  }
  return [];
}

function systemTextOf(body, messages) {
  const topLevel = typeof body?.system === "string" ? body.system : contentText(body?.system);
  if (topLevel) return topLevel;
  if (typeof body?.instructions === "string") return body.instructions;
  const parts = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role !== "system") continue;
    const text = contentText(msg.content);
    if (text) parts.push(text);
  }
  return parts.length ? parts.join("\n") : null;
}

function firstUserTextOf(messages) {
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role !== "user") continue;
    const text = contentText(msg.content);
    if (text) return text;
  }
  return null;
}

/**
 * Huella determinista de conversacion. El system prompt y el primer turno del
 * usuario no cambian entre turnos, asi que el id se mantiene estable y es
 * distinto por conversacion -> afinidad de proveedor y prompt cache reales.
 */
function conversationFingerprint(body) {
  const messages = messagesOf(body);
  const system = systemTextOf(body, messages);
  const firstUser = firstUserTextOf(messages);
  if (!system && !firstUser) return null;
  const model = typeof body?.model === "string" ? body.model : "";
  const hash = crypto
    .createHash("sha256")
    .update(model)
    .update("\u0000")
    .update(system || "")
    .update("\u0000")
    .update(firstUser || "")
    .digest("hex");
  return `ses_${hash.slice(0, 32)}`;
}

function resolveSession(headers, body) {
  const fromHeader = sessionFromHeaders(headers);
  if (fromHeader) return { id: fromHeader, src: "header" };
  const fingerprint = conversationFingerprint(body);
  if (fingerprint) return { id: fingerprint, src: "fingerprint" };
  return { id: `ses_${crypto.randomUUID().replace(/-/g, "")}`, src: "random" };
}

// ---------------------------------------------------------------------------
// Body: alias de modelo + inyeccion de stream_options.include_usage
// ---------------------------------------------------------------------------

function createModelMapper({ modelAliases, stripModelDecorations }) {
  return function mapModel(model) {
    if (typeof model !== "string" || !model) return model;
    let out = model;
    if (stripModelDecorations) {
      out = out.replace(/^custom-local:/i, "").replace(/-opencode$/i, "");
    }
    if (Object.prototype.hasOwnProperty.call(modelAliases, out)) out = modelAliases[out];
    return out;
  };
}

function prepareBody(route, bodyBuffer, parsedBody, cfg) {
  if (!parsedBody) return { buffer: bodyBuffer, parsed: null, rewritten: false };

  let changed = false;
  if (typeof parsedBody.model === "string") {
    const mapped = cfg.mapModel(parsedBody.model);
    if (mapped !== parsedBody.model) {
      parsedBody.model = mapped;
      changed = true;
    }
  }

  if (route.api === "chat" && cfg.injectStreamUsage && parsedBody.stream === true) {
    const options = parsedBody.stream_options;
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      parsedBody.stream_options = { include_usage: true };
      changed = true;
    } else if (options.include_usage !== true) {
      options.include_usage = true;
      changed = true;
    }
  }

  if (!changed) return { buffer: bodyBuffer, parsed: parsedBody, rewritten: false };
  return { buffer: Buffer.from(JSON.stringify(parsedBody), "utf8"), parsed: parsedBody, rewritten: true };
}

// ---------------------------------------------------------------------------
// Telemetria de uso (tap sobre el final del stream, sin tocar los bytes)
// ---------------------------------------------------------------------------

const TAP_LIMIT_BYTES = 1024 * 1024;

function createUsageTap(limit = TAP_LIMIT_BYTES) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      while (size > limit && chunks.length > 1) {
        size -= chunks.shift().length;
        truncated = true;
      }
    },
    read() {
      if (!chunks.length) return { text: "", truncated };
      return { text: Buffer.concat(chunks).toString("utf8"), truncated };
    }
  };
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const prompt = usage.prompt_tokens ?? usage.input_tokens ?? null;
  const completion = usage.completion_tokens ?? usage.output_tokens ?? null;
  const cached =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.input_tokens_details?.cached_tokens ??
    usage.cache_read_input_tokens ??
    usage.opencode?.tokens?.cache_read ??
    null;
  const cost = usage.cost ?? usage.opencode?.cost?.total ?? null;
  const allowance = usage.opencode?.allowance ?? null;
  if (prompt === null && completion === null && cached === null && cost === null && allowance === null) {
    return null;
  }
  return { prompt, completion, cached, cost, allowance };
}

function extractUsage(text, sse) {
  if (!text) return null;
  if (sse) {
    let found = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const event = JSON.parse(payload);
        if (event && event.usage) found = event.usage;
      } catch {
        // chunk parcial: se ignora
      }
    }
    return found ? normalizeUsage(found) : null;
  }
  try {
    const body = JSON.parse(text);
    return body && body.usage ? normalizeUsage(body.usage) : null;
  } catch {
    return null;
  }
}

function formatUsage(usage) {
  if (!usage) return null;
  const bits = [];
  if (usage.prompt !== null) bits.push(`in=${usage.prompt}`);
  if (usage.completion !== null) bits.push(`out=${usage.completion}`);
  if (usage.cached !== null) bits.push(`cached=${usage.cached}`);
  if (usage.cost !== null) bits.push(`cost=${usage.cost}`);
  return bits.length ? bits.join(",") : null;
}

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------

export function createProxy(options = {}) {
  const env = options.env || process.env;
  const cfg = readConfig(env, options);
  const log = createLogger(options.logLevel || cfg.logLevel, options.logSink || ((line) => process.stdout.write(`${line}\n`)));
  const mapModel = createModelMapper(cfg);

  const upstreamUrl = new URL(cfg.upstreamBase);
  const isTls = upstreamUrl.protocol === "https:";
  const transport = isTls ? https : http;
  const basePath = upstreamUrl.pathname.replace(/\/+$/, "");

  // El agente keep-alive reutiliza sockets atados a la interfaz de red activa.
  // Al cambiar de red (Wi-Fi -> cable, VPN, suspend/resume) esos sockets quedan
  // inservibles y todas las peticiones fallan en rafaga. Recrearlo en caliente
  // es lo que evita tener que reiniciar el proxy.
  const AgentCtor = isTls ? https.Agent : http.Agent;
  const newAgent = () =>
    new AgentCtor({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 64, maxFreeSockets: 16 });

  let agent = newAgent();
  let consecutiveNetworkErrors = 0;

  function rebuildAgent(reason) {
    const previous = agent;
    agent = newAgent();
    consecutiveNetworkErrors = 0;
    log.warn({ event: "agent_rebuilt", reason });
    previous.destroy();
  }

  function noteNetworkError(err) {
    consecutiveNetworkErrors += 1;
    if (consecutiveNetworkErrors >= cfg.agentRebuildAfter) rebuildAgent(err?.code || err?.message || "network_error");
  }

  function noteNetworkSuccess() {
    consecutiveNetworkErrors = 0;
  }

  const modelsCache = { data: null, fetchedAt: 0, inflight: null };
  const sessions = new Map();
  const SESSIONS_MAX = 2048;

  function rememberSession(id, src) {
    sessions.delete(id);
    sessions.set(id, src);
    if (sessions.size > SESSIONS_MAX) sessions.delete(sessions.keys().next().value);
  }

  // --- upstream -----------------------------------------------------------

  function upstreamRequest({ method, requestPath, headers, body, signal }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error("client_aborted"), { code: "client_aborted" }));
        return;
      }

      const req = transport.request({
        protocol: upstreamUrl.protocol,
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || (isTls ? 443 : 80),
        method,
        path: requestPath,
        headers,
        agent
      });

      let timer = null;
      const onAbort = () => req.destroy(Object.assign(new Error("client_aborted"), { code: "client_aborted" }));

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        signal?.removeEventListener("abort", onAbort);
      };

      if (cfg.firstByteTimeoutMs > 0) {
        timer = setTimeout(() => {
          req.destroy(Object.assign(new Error("first_byte_timeout"), { code: "first_byte_timeout" }));
        }, cfg.firstByteTimeoutMs);
        timer.unref?.();
      }

      signal?.addEventListener("abort", onAbort, { once: true });

      req.on("response", (upstreamRes) => {
        cleanup();
        resolve(upstreamRes);
      });
      req.on("error", (err) => {
        cleanup();
        reject(err);
      });

      if (body && body.length) req.end(body);
      else req.end();
    });
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > cfg.maxBodyBytes) {
        throw Object.assign(new Error("body_too_large"), { code: "BODY_TOO_LARGE" });
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function requestUpstream({ method, requestPath, headers, body, signal, reqId }) {
    let attempt = 0;
    let statusAttempts = 0;
    let networkAttempts = 0;
    let lastError = null;
    let lastStatus = null;

    // El tope es el mayor de los dos presupuestos; cada clase de fallo consume
    // solo el suyo, asi un cambio de red puede reintentar mas veces sin relajar
    // el limite de reintentos por 429/5xx.
    const maxLoops = Math.max(cfg.maxAttempts, cfg.networkMaxAttempts);

    while (attempt < maxLoops) {
      attempt += 1;
      if (signal?.aborted) throw Object.assign(new Error("client_aborted"), { code: "client_aborted" });

      try {
        const upstreamRes = await upstreamRequest({ method, requestPath, headers, body, signal });
        const status = upstreamRes.statusCode || 502;

        if (RETRYABLE_STATUS.has(status)) {
          statusAttempts += 1;
          if (statusAttempts >= cfg.maxAttempts) {
            noteNetworkSuccess();
            return { upstreamRes, attempts: attempt };
          }
          const delay = computeBackoff(statusAttempts, parseRetryAfter(upstreamRes.headers["retry-after"]));
          log.warn({ req: reqId, event: "retry", attempt, status, delay_ms: delay, route: requestPath });
          upstreamRes.destroy();
          await sleep(delay, signal);
          continue;
        }

        noteNetworkSuccess();
        return { upstreamRes, attempts: attempt };
      } catch (err) {
        lastError = err;
        lastStatus = err?.code || null;
        const retryable = isRetryableError(err);
        if (!retryable || signal?.aborted) throw err;

        networkAttempts += 1;
        noteNetworkError(err);

        if (networkAttempts >= cfg.networkMaxAttempts) throw err;

        const delay = computeNetworkBackoff(networkAttempts);
        log.warn({ req: reqId, event: "retry", attempt, error: err.code || err.message, delay_ms: delay });
        await sleep(delay, signal);
      }
    }

    throw lastError || Object.assign(new Error("upstream_unavailable"), { code: lastStatus || "upstream_unavailable" });
  }

  // --- streaming ----------------------------------------------------------

  async function pump(upstreamRes, res, signal, tap) {
    let failed = false;
    const onAbort = () => {
      upstreamRes.destroy();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    if (cfg.idleTimeoutMs > 0) upstreamRes.setTimeout(cfg.idleTimeoutMs, () => upstreamRes.destroy(new Error("idle_timeout")));

    try {
      for await (const chunk of upstreamRes) {
        tap?.push(chunk);
        if (signal.aborted) break;
        if (!res.write(chunk)) {
          await waitDrain(res);
          if (res.destroyed) break;
        }
      }
    } catch (err) {
      if (signal.aborted) {
        return;
      }
      failed = true;
      throw err;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!res.destroyed && !res.writableEnded) {
        if (failed) res.destroy();
        else res.end();
      }
    }
  }

  // --- /v1/models ---------------------------------------------------------

  async function fetchModels(reqId) {
    const headers = { "user-agent": cfg.userAgent, accept: "application/json", ...cfg.upstreamHeaders };
    const { upstreamRes } = await requestUpstream({
      method: "GET",
      requestPath: `${basePath}/v1/models`,
      headers,
      body: null,
      signal: null,
      reqId
    });
    const chunks = [];
    for await (const chunk of upstreamRes) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    if (!upstreamRes.statusCode || upstreamRes.statusCode >= 300) {
      throw Object.assign(new Error(`models_${upstreamRes.statusCode}`), { code: `models_${upstreamRes.statusCode}`, body: text.slice(0, 2048) });
    }
    return JSON.parse(text);
  }

  function loadModels(reqId) {
    const promise = fetchModels(reqId)
      .then((data) => {
        modelsCache.data = data;
        modelsCache.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        modelsCache.inflight = null;
      });
    modelsCache.inflight = promise;
    return promise;
  }

  function sendModels(res, req, data, cacheState) {
    let payload = data;
    if (cfg.modelsFilter === "chat" && Array.isArray(data?.data)) {
      payload = { ...data, data: data.data.filter((m) => m && m.type === "chat") };
    }
    const buf = Buffer.from(JSON.stringify(payload));
    if (res.headersSent) return;
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": buf.length,
      "cache-control": `public, max-age=${Math.floor(cfg.modelsTtlMs / 1000)}`,
      "x-proxy-cache": cacheState
    });
    if (req.method === "HEAD") res.end();
    else res.end(buf);
  }

  async function handleModels(req, res, reqId) {
    const fresh = modelsCache.data && Date.now() - modelsCache.fetchedAt < cfg.modelsTtlMs;
    if (fresh) {
      sendModels(res, req, modelsCache.data, "hit");
      log.info({ req: reqId, route: "models", status: 200, ms: 0, cache: "hit" });
      return;
    }
    try {
      const data = modelsCache.inflight ? await modelsCache.inflight : await loadModels(reqId);
      sendModels(res, req, data, "miss");
      log.info({ req: reqId, route: "models", status: 200, cache: "miss", models: Array.isArray(data?.data) ? data.data.length : null });
    } catch (err) {
      if (modelsCache.data) {
        sendModels(res, req, modelsCache.data, "stale");
        log.warn({ req: reqId, route: "models", status: 200, cache: "stale", error: err.code || err.message });
        return;
      }
      log.error({ req: reqId, route: "models", status: 502, error: err.code || err.message });
      sendError(res, 502, `No se pudo obtener el catalogo de modelos: ${err.message}`, "models_unavailable");
    }
  }

  // --- handler ------------------------------------------------------------

  async function handleRequest(req, res) {
    const reqId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const startedAt = Date.now();
    const parsedUrl = new URL(req.url || "/", "http://localhost");
    const method = (req.method || "GET").toUpperCase();

    res.socket?.setNoDelay(true);

    if (method === "OPTIONS") {
      res.writeHead(204, {
        allow: ALLOW,
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": ALLOW
      });
      res.end();
      return;
    }

    const route = resolveRoute(method, parsedUrl.pathname);

    if (route.kind === "health") {
      sendJson(res, 200, {
        ok: true,
        uptime_s: Math.round(process.uptime()),
        sessions: sessions.size,
        models_cached: Boolean(modelsCache.data),
        upstream: cfg.upstreamBase,
        consecutive_network_errors: consecutiveNetworkErrors
      });
      return;
    }

    if (route.kind === "info") {
      sendJson(res, 200, {
        name: "opencode-go-proxy",
        version: "2.0.0",
        upstream: cfg.upstreamBase,
        endpoints: {
          chat: `http://${req.headers.host || `${cfg.host}:${cfg.port}`}/v1/chat/completions`,
          models: `http://${req.headers.host || `${cfg.host}:${cfg.port}`}/v1/models`,
          responses: "/v1/responses",
          messages: "/v1/messages",
          embeddings: "/v1/embeddings"
        }
      });
      return;
    }

    if (route.kind === "models") {
      await handleModels(req, res, reqId);
      return;
    }

    if (route.kind === "not_found") {
      log.warn({ req: reqId, method, path: parsedUrl.pathname, status: 404 });
      sendError(res, 404, `Ruta no soportada: ${parsedUrl.pathname}`, "unsupported_route");
      return;
    }

    if (route.kind === "method_not_allowed") {
      log.warn({ req: reqId, method, path: parsedUrl.pathname, status: 405 });
      sendError(res, 405, `Metodo ${method} no permitido en ${parsedUrl.pathname}`, "method_not_allowed", { allow: ALLOW });
      return;
    }

    await handleProxy(req, res, route, parsedUrl, reqId, startedAt, method);
  }

  async function handleProxy(req, res, route, parsedUrl, reqId, startedAt, method) {
    const ac = new AbortController();
    const { signal } = ac;

    let deadlineTimer = null;
    if (cfg.requestTimeoutMs > 0) {
      deadlineTimer = setTimeout(() => ac.abort(), cfg.requestTimeoutMs);
      deadlineTimer.unref?.();
    }

    const onClientGone = () => {
      if (!res.writableEnded && !ac.signal.aborted) ac.abort();
    };
    res.on("close", onClientGone);

    const finish = (fields) => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      res.removeListener("close", onClientGone);
      log.info({ req: reqId, route: route.api, ...fields, ms: Date.now() - startedAt });
    };

    try {
      let rawBody = Buffer.alloc(0);
      if (method !== "GET" && method !== "HEAD") {
        rawBody = await readBody(req);
      }

      const parsedBody = parseJsonObject(rawBody);
      const session = resolveSession(req.headers, parsedBody);
      rememberSession(session.id, session.src);

      const prepared = prepareBody(route, rawBody, parsedBody, { mapModel, injectStreamUsage: cfg.injectStreamUsage });
      const streaming = Boolean(parsedBody && parsedBody.stream === true);

      const headers = forwardRequestHeaders(req, {
        sessionId: session.id,
        userAgent: cfg.userAgent,
        streaming,
        extraHeaders: cfg.upstreamHeaders
      });
      if (prepared.buffer.length) headers["content-length"] = String(prepared.buffer.length);

      const search = parsedUrl.search || "";
      const requestPath = `${basePath}${route.path}${search}`;

      log.debug({
        req: reqId,
        route: route.api,
        path: parsedUrl.pathname,
        upstream: requestPath,
        model: prepared.parsed?.model ?? null,
        session: session.id,
        src: session.src,
        stream: streaming,
        bytes: prepared.buffer.length
      });

      const { upstreamRes, attempts } = await requestUpstream({
        method,
        requestPath,
        headers,
        body: prepared.buffer,
        signal,
        reqId
      });

      const status = upstreamRes.statusCode || 502;
      const upstreamType = String(upstreamRes.headers["content-type"] || "");
      const sse = upstreamType.includes("text/event-stream");

      const responseHeaders = forwardResponseHeaders(upstreamRes.headers, { sse });
      res.writeHead(status, responseHeaders);
      res.flushHeaders?.();

      const logId = upstreamRes.headers["x-opencode-log-id"];
      const tap = createUsageTap();

      try {
        await pump(upstreamRes, res, signal, tap);
      } finally {
        const { text, truncated } = tap.read();
        const usage = truncated ? null : extractUsage(text, sse);
        finish({
          status,
          attempts,
          model: prepared.parsed?.model ?? null,
          session: session.id,
          src: session.src,
          stream: streaming ? "sse" : "json",
          upstream_log: logId || null,
          usage: formatUsage(usage),
          allowance: usage?.allowance ?? null,
          cancelled: signal.aborted ? "yes" : null
        });
      }
    } catch (err) {
      const code = err?.code || "proxy_error";

      if (code === "BODY_TOO_LARGE") {
        finish({ status: 413, error: code });
        sendError(res, 413, `El body excede el limite de ${cfg.maxBodyBytes} bytes`, "body_too_large", {
          connection: "close"
        });
        // Drenar lo que quede del body y cerrar la conexion: el pedido ya no sirve.
        req.resume();
        req.once("end", () => req.destroy());
        const hardClose = setTimeout(() => req.destroy(), 1_000);
        hardClose.unref?.();
        return;
      }

      if (signal.aborted) {
        finish({ status: 499, error: "client_closed", cancelled: "yes" });
        if (!res.destroyed) res.destroy();
        return;
      }

      if (res.headersSent) {
        finish({ status: 502, error: code });
        if (!res.destroyed) res.destroy();
        return;
      }

      log.error({ req: reqId, route: route.api, error: code, message: err?.message });
      finish({ status: 502, error: code });
      sendError(res, 502, `Fallo del proxy local: ${err?.message || err}`, code);
    }
  }

  // --- ciclo de vida ------------------------------------------------------

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log.error({ event: "handler_crash", message: err?.message, stack: err?.stack?.split("\n")[1]?.trim() });
      if (!res.headersSent) sendError(res, 500, "Error interno del proxy", "internal_error");
      else res.destroy();
    });
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  server.timeout = 0;

  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  function listen(port = cfg.port, host = cfg.host) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve(server.address());
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  }

  function close({ forceAfterMs = 5_000 } = {}) {
    return new Promise((resolve) => {
      if (!server.listening) {
        agent.destroy();
        resolve();
        return;
      }
      server.close(() => {
        agent.destroy();
        resolve();
      });
      for (const socket of sockets) socket.end();
      const timer = setTimeout(() => {
        for (const socket of sockets) socket.destroy();
        agent.destroy();
        resolve();
      }, forceAfterMs);
      timer.unref?.();
    });
  }

  return {
    server,
    config: cfg,
    listen,
    close,
    log,
    get agent() {
      return agent;
    },
    rebuildAgent
  };
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

const isMain = isMainModule(import.meta.url);

if (isMain) {
  // Cuando el supervisor (o `ocgp`) arranca el proxy, la configuracion ya viene
  // resuelta en el entorno. Al arrancarlo a mano se lee del archivo, para que
  // `node opencode-go-proxy.mjs` use el puerto instalado y no el 8787 generico.
  let fileConfig = null;
  if (!process.env.PROXY_PORT && !process.env.PORT) {
    try {
      const { loadConfig } = await import("./config.mjs");
      const loaded = loadConfig();
      if (loaded.source === "file") fileConfig = loaded.config;
    } catch {
      /* sin config.mjs o sin archivo: se usan los defaults */
    }
  }

  const proxy = createProxy(fileConfig ? { fileConfig } : {});

  process.on("uncaughtException", (err) => {
    proxy.log.error({ event: "uncaught_exception", message: err?.message, stack: err?.stack?.split("\n")[1]?.trim() });
  });
  process.on("unhandledRejection", (reason) => {
    proxy.log.error({ event: "unhandled_rejection", message: reason?.message || String(reason) });
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    proxy.log.info({ event: "shutdown", signal });
    const hardStop = setTimeout(() => process.exit(1), 10_000);
    hardStop.unref();
    await proxy.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  proxy
    .listen()
    .then((address) => {
      const cfg = proxy.config;
      proxy.log.info({
        event: "listening",
        url: `http://${address.address}:${address.port}`,
        upstream: cfg.upstreamBase,
        env: process.env.OPENCODE_API_KEY ? "api-key-present" : "client-auth-passthrough"
      });
      proxy.log.info({ event: "endpoints", chat: "/v1/chat/completions", models: "/v1/models", health: "/healthz" });
    })
    .catch((err) => {
      proxy.log.error({ event: "listen_failed", message: err?.message, code: err?.code });
      process.exit(1);
    });
}
