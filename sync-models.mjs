#!/usr/bin/env node
// ---------------------------------------------------------------------------
// sync-models.mjs
//
// Sincroniza el catalogo de modelos del gateway OpenCode Go con el grupo
// "OpenCode Go" de `chatLanguageModels.json` de VS Code.
//
// Reglas de oro:
//   1. NUNCA toca el grupo "Custom Endpoint" (ni ningun otro grupo existente).
//   2. Solo crea/reemplaza el grupo cuyo (name, vendor) coincide con el suyo.
//   3. Reutiliza el apiKey ya presente en el JSON: no hace falta re-autenticar.
//   4. Escritura atomica + backup, idempotente (no escribe si no hay cambios).
//
// Cero dependencias. Node >= 18 (usa fetch global).
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isMainModule } from "./config.mjs";

// --- constantes ------------------------------------------------------------

export const API_ROUTES = {
  "chat-completions": "/v1/chat/completions",
  responses: "/v1/responses",
  messages: "/v1/messages"
};

export const API_PREFERENCE = ["chat-completions", "responses", "messages"];

export function defaultConfigFile() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Code", "User", "chatLanguageModels.json");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Code", "User", "chatLanguageModels.json");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "Code", "User", "chatLanguageModels.json");
}

/** Carpeta de instalacion (`~/.opencode-go-proxy`), respetando el override. */
export function configDirPath() {
  return process.env.OPENCODE_GO_PROXY_HOME
    ? path.resolve(process.env.OPENCODE_GO_PROXY_HOME)
    : path.join(os.homedir(), ".opencode-go-proxy");
}

/**
 * Lee `config.json` para aportar defaults por maquina (modelos, grupos, puerto,
 * apiKey). Devuelve `{}` si no existe o esta roto: el sync debe funcionar
 * igual sin instalador. Los flags de CLI siguen ganando sobre esto.
 */
export function readMachineConfig() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(configDirPath(), "config.json"), "utf8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed;
}

function fileDefaults() {
  const machine = readMachineConfig();
  const base = {};

  if (typeof machine.modelsFile === "string" && machine.modelsFile.trim()) base.file = machine.modelsFile.trim();
  if (typeof machine.group === "string" && machine.group.trim()) base.group = machine.group.trim();
  if (typeof machine.vendor === "string" && machine.vendor.trim()) base.vendor = machine.vendor.trim();

  const port = Number(machine.port);
  if (Number.isFinite(port) && port > 0 && port <= 65535) base.port = Math.trunc(port);

  // El apiKey NO se aplica aqui: se usa solo como ultimo recurso en syncOnce.
  // El JSON del picker es la verdad viva (el usuario puede cambiarlo desde la
  // UI de VS Code) y debe ganar sobre una copia vieja en config.json.
  return base;
}

export const DEFAULTS = {
  file: defaultConfigFile(),
  group: "OpenCode Go",
  vendor: "customendpoint",
  port: 8788,
  source: "proxy", // "proxy" | "upstream"
  upstreamUrl: "https://opencode.ai/inference/go/v1/models",
  apiType: "chat-completions",
  maxOutputTokens: 131072,
  minInputTokens: 16384,
  absoluteMaxInputTokens: 128000,
  minModels: 1,
  keepBackups: 5,
  intervalMs: 300000,
  timeoutMs: 25000,
  models: null, // allowlist explicita
  limit: 0,
  dryRun: false,
  check: false,
  watch: false,
  allowRemove: false,
  apiKey: null,
  quiet: false
};

const SECRET_PLACEHOLDER = /^\$\{input:chat\.lm\.secret\.[^}]+\}$/;

// --- utilidades ------------------------------------------------------------

export function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function asPositiveNumber(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// --- mapeo catalogo -> modelos del picker ----------------------------------

export function pickApiKind(model) {
  const api = model && typeof model.api === "object" && model.api ? model.api : null;
  if (!api) return null;
  const recommended = typeof model.recommended_api === "string" ? model.recommended_api : "";
  if (API_ROUTES[recommended] && api[recommended]) return recommended;
  for (const kind of API_PREFERENCE) {
    if (api[kind]) return kind;
  }
  return null;
}

export function detectVision(model) {
  const input = model?.modalities?.input;
  if (!Array.isArray(input)) return false;
  return input.some((m) => typeof m === "string" && (m.startsWith("image/") || m === "image"));
}

export function detectEffort(model) {
  const effort = model?.capabilities?.reasoning?.effort;
  if (!Array.isArray(effort)) return [];
  return effort.filter((e) => typeof e === "string" && e.length > 0);
}

/**
 * Convierte un modelo del catalogo en la entrada que espera el picker.
 * Devuelve null cuando el modelo no es utilizable (sin API compatible).
 */
export function mapModel(model, options = {}) {
  if (!model || typeof model.id !== "string" || !model.id) return null;

  const apiKind = pickApiKind(model);
  if (!apiKind) return null;

  const baseUrl = String(options.baseUrl || "http://127.0.0.1:8788").replace(/\/+$/, "");
  const maxOutputCap = asPositiveNumber(options.maxOutputTokens) ?? DEFAULTS.maxOutputTokens;
  const minInput = asPositiveNumber(options.minInputTokens) ?? DEFAULTS.minInputTokens;
  const absoluteMaxInput = asPositiveNumber(options.absoluteMaxInputTokens) ?? DEFAULTS.absoluteMaxInputTokens;

  const contextWindow = asPositiveNumber(model?.limit?.context);
  const declaredOutput = asPositiveNumber(model?.limit?.output);

  const entry = {
    id: model.id,
    name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id
  };

  entry.url = `${baseUrl}${API_ROUTES[apiKind]}`;
  entry.apiType = apiKind;
  entry.toolCalling = model?.capabilities?.tools?.supported === true;
  entry.vision = detectVision(model);

  if (contextWindow) {
    const ceiling = Math.max(1024, contextWindow - minInput);
    const output = Math.min(declaredOutput ?? maxOutputCap, maxOutputCap, ceiling);
    entry.contextWindow = contextWindow;
    entry.maxOutputTokens = Math.max(1, Math.floor(output));
  } else {
    // Sin `limit.context` el picker derivaria el contexto de maxInput+maxOutput.
    entry.maxInputTokens = Math.min(absoluteMaxInput, DEFAULTS.absoluteMaxInputTokens);
    entry.maxOutputTokens = Math.max(1, Math.floor(Math.min(declaredOutput ?? maxOutputCap, maxOutputCap)));
  }

  const thinking = model?.capabilities?.reasoning?.supported === true;
  if (thinking) entry.thinking = true;

  const effort = detectEffort(model);
  if (effort.length) {
    entry.supportsReasoningEffort = effort;
    entry.reasoningEffortFormat = apiKind;
  }

  return entry;
}

/**
 * Mapea el catalogo completo. Devuelve { models, skipped }.
 * `skipped` documenta por que se descarto cada modelo.
 */
export function mapCatalog(catalog, options = {}) {
  const data = Array.isArray(catalog?.data) ? catalog.data : Array.isArray(catalog) ? catalog : [];
  const models = [];
  const skipped = [];
  const seen = new Set();

  for (const model of data) {
    const id = model && typeof model.id === "string" ? model.id : null;
    if (!id) {
      skipped.push({ id: "(sin id)", reason: "sin id" });
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);

    if (model.type && model.type !== "chat") {
      skipped.push({ id, reason: `type=${model.type}` });
      continue;
    }

    const entry = mapModel(model, options);
    if (!entry) {
      skipped.push({ id, reason: "sin API compatible (chat-completions/responses/messages)" });
      continue;
    }
    models.push(entry);
  }

  models.sort((a, b) => a.id.localeCompare(b.id));
  return { models, skipped };
}

// --- construccion / actualizacion del grupo --------------------------------

export function buildGroup(models, options = {}) {
  const name = options.group || DEFAULTS.group;
  const vendor = options.vendor || DEFAULTS.vendor;
  const apiType = options.apiType || DEFAULTS.apiType;
  const apiKey = options.apiKey;

  if (!apiKey) throw new Error("apiKey requerido: no se encontro ningun apiKey reutilizable en el JSON");

  const group = { name, vendor, apiKey };
  if (apiType) group.apiType = apiType;
  group.models = models;
  return group;
}

function sameIdentity(group, name, vendor) {
  return Boolean(group) && group.name === name && group.vendor === vendor;
}

/**
 * Crea o reemplaza el grupo objetivo sin tocar el resto.
 * Devuelve { groups, group, action, index }.
 */
export function upsertGroup(groups, group) {
  const list = Array.isArray(groups) ? groups.slice() : [];
  const index = list.findIndex((g) => sameIdentity(g, group.name, group.vendor));

  if (index === -1) {
    list.push(group);
    return { groups: list, group, action: "created", index: list.length - 1 };
  }

  const previous = list[index];
  if (deepEqual(previous, group)) {
    return { groups: list, group: previous, action: "unchanged", index };
  }

  list[index] = group;
  return { groups: list, group, action: "updated", index };
}

/**
 * Resuelve el apiKey a usar: explicito > grupo objetivo ya existente >
 * cualquier grupo del mismo vendor. Asi nunca se pide re-autenticar.
 */
export function resolveApiKey(groups, { groupName, vendor, explicit } = {}) {
  if (explicit) return { apiKey: explicit, origin: "--api-key" };
  if (!Array.isArray(groups)) return { apiKey: null, origin: null };

  const target = groups.find((g) => sameIdentity(g, groupName, vendor));
  if (target && typeof target.apiKey === "string" && target.apiKey.trim()) {
    return { apiKey: target.apiKey.trim(), origin: `grupo "${groupName}"` };
  }

  const sameVendor = groups.find(
    (g) => g && g.vendor === vendor && typeof g.apiKey === "string" && g.apiKey.trim()
  );
  if (sameVendor) {
    return { apiKey: sameVendor.apiKey.trim(), origin: `grupo "${sameVendor.name}"` };
  }

  return { apiKey: null, origin: null };
}

export function isSecretPlaceholder(value) {
  return typeof value === "string" && SECRET_PLACEHOLDER.test(value);
}

// --- E/S de archivo --------------------------------------------------------

export function readGroups(file) {
  if (!fs.existsSync(file)) return { groups: [], raw: null, existed: false };
  const raw = fs.readFileSync(file, "utf8");
  if (!raw.trim()) return { groups: [], raw, existed: true };

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw Object.assign(new Error(`JSON invalido en ${file}: ${err.message}`), { code: "BAD_JSON" });
  }
  if (!Array.isArray(parsed)) {
    throw Object.assign(new Error(`${file} no contiene un array de grupos`), { code: "BAD_SHAPE" });
  }
  return { groups: parsed, raw, existed: true };
}

export function serializeGroups(groups, { raw = null, indent = "\t" } = {}) {
  const text = JSON.stringify(groups, null, indent);
  const trailing = raw && !raw.endsWith("\n") ? "" : "\n";
  return text + trailing;
}

function backupFile(file, keepBackups) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const target = `${file}.${stamp}.bak`;
  fs.copyFileSync(file, target);

  if (keepBackups <= 0) return target;

  const dir = path.dirname(file);
  const base = path.basename(file);
  const pattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(\\d{8}-\\d{6})\\.bak$`);
  const candidates = fs
    .readdirSync(dir)
    .map((entry) => ({ entry, match: pattern.exec(entry) }))
    .filter((item) => item.match)
    .sort((a, b) => a.match[1].localeCompare(b.match[1]));

  const excess = candidates.slice(0, Math.max(0, candidates.length - keepBackups));
  for (const item of excess) {
    try {
      fs.unlinkSync(path.join(dir, item.entry));
    } catch {
      /* best effort */
    }
  }
  return target;
}

export function writeGroupsAtomic(file, groups, { raw = null, keepBackups = DEFAULTS.keepBackups } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const backup = backupFile(file, keepBackups);

  const tmp = `${file}.${process.pid}.tmp`;
  const text = serializeGroups(groups, { raw });
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
  return { backup, bytes: Buffer.byteLength(text) };
}

// --- obtencion del catalogo ------------------------------------------------

export async function fetchCatalog(config) {
  const url =
    config.source === "upstream"
      ? config.upstreamUrl
      : `http://127.0.0.1:${config.port}/v1/models`;

  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "opencode-go-sync/1.0" },
    signal: AbortSignal.timeout(config.timeoutMs)
  });

  const text = await res.text();
  if (!res.ok) {
    throw Object.assign(new Error(`HTTP ${res.status} desde ${url}: ${text.slice(0, 200)}`), {
      code: "FETCH_FAILED",
      status: res.status
    });
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw Object.assign(new Error(`respuesta no JSON desde ${url}: ${err.message}`), { code: "BAD_CATALOG" });
  }

  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : null;
  if (!list) throw Object.assign(new Error(`catalogo sin arreglo "data" en ${url}`), { code: "BAD_CATALOG" });

  return { url, data, count: list.length, cache: res.headers.get("x-proxy-cache") };
}

export function selectModels(models, config) {
  let list = models;
  if (Array.isArray(config.models) && config.models.length) {
    const wanted = new Set(config.models.map((m) => m.trim()).filter(Boolean));
    list = list.filter((m) => wanted.has(m.id));
  }
  if (config.limit > 0) list = list.slice(0, config.limit);
  return list;
}

// --- argumentos ------------------------------------------------------------

const FLAGS = {
  "--dry-run": "dryRun",
  "--check": "check",
  "--watch": "watch",
  "--allow-remove": "allowRemove",
  "--all": "all",
  "--quiet": "quiet"
};

const OPTIONS = {
  "--file": "file",
  "--group": "group",
  "--vendor": "vendor",
  "--port": "port",
  "--source": "source",
  "--models": "models",
  "--limit": "limit",
  "--min-models": "minModels",
  "--interval": "intervalMs",
  "--keep-backups": "keepBackups",
  "--max-output": "maxOutputTokens",
  "--min-input": "minInputTokens",
  "--api-key": "apiKey",
  "--timeout": "timeoutMs",
  "--api-type": "apiType"
};

export function parseArgs(argv = [], base = {}) {
  const config = { ...DEFAULTS, ...base };
  const unknown = [];
  const numeric = new Set([
    "port",
    "limit",
    "minModels",
    "intervalMs",
    "keepBackups",
    "maxOutputTokens",
    "minInputTokens",
    "timeoutMs"
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") {
      config.help = true;
      continue;
    }

    const eq = raw.indexOf("=");
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? null : raw.slice(eq + 1);

    if (FLAGS[flag]) {
      if (FLAGS[flag] === "all") config.models = null;
      else config[FLAGS[flag]] = inline === null ? true : inline !== "false";
      continue;
    }

    const key = OPTIONS[flag];
    if (!key) {
      unknown.push(raw);
      continue;
    }

    const value = inline === null ? argv[++i] : inline;
    if (value === undefined) throw new Error(`falta el valor para ${flag}`);
    if (numeric.has(key)) {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`valor invalido para ${flag}: ${value}`);
      config[key] = n;
    } else if (key === "models") {
      config.models = value
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
    } else {
      config[key] = value;
    }
  }

  config.unknown = unknown;
  if (config.source !== "proxy" && config.source !== "upstream") {
    throw new Error(`--source invalido: ${config.source} (usa proxy | upstream)`);
  }
  return config;
}

export function helpText() {
  return [
    "Uso: node sync-models.mjs [opciones]",
    "",
    "Sincroniza el catalogo de OpenCode Go con el grupo del picker en chatLanguageModels.json.",
    "Nunca modifica otros grupos (incluido \"Custom Endpoint\").",
    "",
    "  --port <n>            puerto del proxy local (default 8788)",
    "  --source <s>          proxy | upstream (default proxy)",
    "  --file <ruta>         ruta de chatLanguageModels.json",
    "  --group <nombre>      nombre del grupo a crear/actualizar (default \"OpenCode Go\")",
    "  --vendor <v>          vendor del grupo (default customendpoint)",
    "  --api-type <t>        apiType a nivel de grupo (default chat-completions)",
    "  --models <a,b,c>      limita a esos ids",
    "  --all                 sin filtro de ids (comportamiento por defecto)",
    "  --limit <n>           maximo de modelos a escribir",
    "  --min-models <n>      aborta si el catalogo util tiene menos modelos (default 1)",
    "  --allow-remove        permite quitar ids que estaban sincronizados antes",
    "  --max-output <n>      tope de maxOutputTokens por modelo (default 131072)",
    "  --min-input <n>       colchon minimo de contexto para el prompt (default 16384)",
    "  --keep-backups <n>    backups .bak a retener (default 5, 0 = no borra)",
    "  --dry-run             muestra el resultado sin escribir",
    "  --check               exit 1 si hay diferencias (ideal para CI/tareas)",
    "  --watch               re-sincroniza periodicamente",
    "  --interval <ms>       intervalo de --watch (default 300000)",
    "  --quiet               no imprime resumen",
    "  --api-key <valor>     fuerza el apiKey (por defecto se reutiliza el del JSON)"
  ].join("\n");
}

// --- flujo principal -------------------------------------------------------

function log(config, ...args) {
  if (!config.quiet) console.log(...args);
}

function warn(...args) {
  console.error(...args);
}

export async function syncOnce(config) {
  const existing = readGroups(config.file);
  let { apiKey, origin } = resolveApiKey(existing.groups, {
    groupName: config.group,
    vendor: config.vendor,
    explicit: config.apiKey
  });

  // Ultimo recurso: la clave guardada por el instalador. El JSON del picker
  // sigue ganando porque es lo que el usuario edita en VS Code.
  if (!apiKey) {
    const stored = readMachineConfig().apiKey;
    if (typeof stored === "string" && stored.trim()) {
      apiKey = stored.trim();
      origin = "config.json";
    }
  }

  if (!apiKey) {
    throw Object.assign(
      new Error(
        "No hay apiKey. Ejecuta `ocgp install` (o pasa --api-key): en una maquina nueva el JSON del picker todavia no tiene ninguna clave."
      ),
      { code: "NO_API_KEY" }
    );
  }

  const catalog = await fetchCatalog(config);
  const { models: mapped, skipped } = mapCatalog(catalog.data, {
    baseUrl: `http://127.0.0.1:${config.port}`,
    maxOutputTokens: config.maxOutputTokens,
    minInputTokens: config.minInputTokens,
    absoluteMaxInputTokens: config.absoluteMaxInputTokens
  });

  if (mapped.length === 0) {
    throw Object.assign(new Error("el catalogo no produjo ningun modelo utilizable"), {
      code: "EMPTY_CATALOG"
    });
  }

  const selected = selectModels(mapped, config);
  if (selected.length === 0) {
    throw Object.assign(new Error("el filtro --models no dejo ningun modelo"), { code: "EMPTY_SELECTION" });
  }
  if (selected.length < config.minModels) {
    throw Object.assign(
      new Error(`solo ${selected.length} modelos, por debajo de --min-models=${config.minModels}`),
      { code: "BELOW_MIN_MODELS" }
    );
  }

  const previous = existing.groups.find((g) => sameIdentity(g, config.group, config.vendor));
  const previousIds = Array.isArray(previous?.models)
    ? previous.models.map((m) => m?.id).filter((id) => typeof id === "string")
    : [];
  const nextIds = new Set(selected.map((m) => m.id));
  const removed = previousIds.filter((id) => !nextIds.has(id));

  if (removed.length && !config.allowRemove) {
    throw Object.assign(
      new Error(
        `se perderian ${removed.length} modelo(s) ya sincronizados: ${removed.join(", ")}. ` +
          "Usa --allow-remove si es intencional."
      ),
      { code: "REMOVAL_BLOCKED", removed }
    );
  }

  const group = buildGroup(selected, {
    group: config.group,
    vendor: config.vendor,
    apiType: config.apiType,
    apiKey
  });

  const { groups, action } = upsertGroup(existing.groups, group);
  const drift = action !== "unchanged";

  if (config.check) {
    if (drift) warn(`drift: el grupo "${config.group}" no coincide con el catalogo (${action})`);
    else log(config, `ok: el grupo "${config.group}" esta sincronizado (${selected.length} modelos)`);
    return { action, drift, models: selected, group, skipped, catalog, wrote: false, backup: null };
  }

  if (config.dryRun) {
    log(config, `[dry-run] accion=${action} modelos=${selected.length} archivo=${config.file}`);
    log(config, JSON.stringify(group, null, 2));
    return { action, drift, models: selected, group, skipped, catalog, wrote: false, backup: null };
  }

  let backup = null;
  let wrote = false;
  if (drift || !existing.existed) {
    const result = writeGroupsAtomic(config.file, groups, {
      raw: existing.raw,
      keepBackups: config.keepBackups
    });
    backup = result.backup;
    wrote = true;
  }

  log(
    config,
    [
      `grupo "${config.group}" (${config.vendor}): ${action}`,
      `modelos=${selected.length}`,
      `catalogo=${catalog.count}${catalog.cache ? ` (cache ${catalog.cache})` : ""}`,
      `descartados=${skipped.length}`,
      `archivo=${config.file}`,
      backup ? `backup=${path.basename(backup)}` : null,
      `apiKey=${origin}`
    ]
      .filter(Boolean)
      .join(" | ")
  );

  return { action, drift, models: selected, group, skipped, catalog, wrote, backup };
}

function exitCodeFor(err) {
  switch (err?.code) {
    case "BAD_JSON":
    case "BAD_SHAPE":
    case "NO_API_KEY":
      return 2;
    case "EMPTY_CATALOG":
    case "BAD_CATALOG":
    case "FETCH_FAILED":
      return 3;
    case "EMPTY_SELECTION":
    case "BELOW_MIN_MODELS":
      return 4;
    case "REMOVAL_BLOCKED":
      return 5;
    default:
      return 1;
  }
}

async function main(argv) {
  let config;
  try {
    config = parseArgs(argv, fileDefaults());
  } catch (err) {
    warn(`error: ${err.message}`);
    warn(helpText());
    process.exit(2);
  }

  if (config.help) {
    console.log(helpText());
    return;
  }

  if (config.unknown.length) warn(`aviso: opciones ignoradas: ${config.unknown.join(" ")}`);

  const run = async () => {
    const result = await syncOnce(config);
    if (config.check && result.drift) process.exitCode = 1;
    return result;
  };

  if (!config.watch) {
    try {
      await run();
    } catch (err) {
      warn(`error: ${err.message}`);
      process.exit(exitCodeFor(err));
    }
    return;
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    try {
      await run();
    } catch (err) {
      warn(`error: ${err.message}`);
    }
    const until = Date.now() + config.intervalMs;
    while (!stopping && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, config.intervalMs)));
    }
  }
}

const invokedDirectly = isMainModule(import.meta.url);

if (invokedDirectly) {
  main(process.argv.slice(2)).catch((err) => {
    warn(`error fatal: ${err?.stack || err}`);
    process.exit(1);
  });
}
