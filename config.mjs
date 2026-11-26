#!/usr/bin/env node
// ---------------------------------------------------------------------------
// config.mjs
//
// Fuente de verdad de la instalacion. Todo lo especifico de la maquina (puerto,
// rutas, tarea programada, apiKey) vive en `~/.opencode-go-proxy/config.json`
// en vez de estar repartido y hardcodeado por los scripts.
//
// Reglas:
//   1. El archivo manda. Las variables de entorno lo sobrescriben en runtime.
//   2. Nunca se escribe nada fuera de `~/.opencode-go-proxy` salvo el JSON del
//      picker de VS Code (que es el objetivo del producto).
//   3. Todo lo que toca el sistema de archivos recibe sus dependencias por
//      parametro para poder testearlo sin tocar el disco real.
//
// Cero dependencias. Node >= 18 (usa fetch global).
// ---------------------------------------------------------------------------

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// --- rutas -----------------------------------------------------------------

export const APP_DIR_NAME = ".opencode-go-proxy";

export function homeDir() {
  return os.homedir();
}

export function configDir({ home = homeDir() } = {}) {
  return path.join(home, APP_DIR_NAME);
}

export function configPath(options = {}) {
  return path.join(configDir(options), "config.json");
}

export function defaultLogDir(options = {}) {
  return path.join(configDir(options), "logs");
}

// --- defaults --------------------------------------------------------------

/** Primer puerto que se intenta. Los siguientes se prueban en orden. */
export const BASE_PORT = 8788;
/** Cuantos puertos consecutivos se prueban antes de rendirse. */
export const PORT_SCAN_LIMIT = 20;

export const DEFAULT_CONFIG = {
  version: 1,
  host: "127.0.0.1",
  port: BASE_PORT,
  group: "OpenCode Go",
  vendor: "customendpoint",
  modelsFile: null, // se resuelve en el install
  installDir: null, // se resuelve en el install
  logDir: null,
  autostart: true,
  taskName: "OpenCodeGoProxy",
  syncTaskName: "OpenCodeGoModelSync",
  syncIntervalHours: 6,
  apiKey: null
};

/** Grupo que NUNCA debe tocarse (requisito del usuario). */
export const PROTECTED_GROUP = "Custom Endpoint";

// --- deteccion de la instalacion de VS Code --------------------------------

const VSCODE_FLAVORS = [
  { dir: "Code", label: "VS Code" },
  { dir: "Code - Insiders", label: "VS Code Insiders" },
  { dir: "VSCodium", label: "VSCodium" },
  { dir: "Cursor", label: "Cursor" }
];

function appDataRoot({ platform = process.platform, env = process.env, home = homeDir() } = {}) {
  if (platform === "win32") {
    return env.APPDATA || path.join(home, "AppData", "Roaming");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support");
  }
  return env.XDG_CONFIG_HOME || path.join(home, ".config");
}

/**
 * Devuelve el `chatLanguageModels.json` de la primera edicion de VS Code que
 * tenga uno. Si no hay ninguna, devuelve el de VS Code estable (el instalador
 * avisa de que se creara al configurar el endpoint).
 */
export function detectModelsFile({ platform = process.platform, env = process.env, home = homeDir(), exists = fs.existsSync } = {}) {
  const root = appDataRoot({ platform, env, home });
  const candidates = VSCODE_FLAVORS.map((flavor) => ({
    label: flavor.label,
    file: path.join(root, flavor.dir, "User", "chatLanguageModels.json")
  }));

  const hit = candidates.find((candidate) => {
    try {
      return exists(candidate.file);
    } catch {
      return false;
    }
  });
  if (hit) return { ...hit, detected: true };

  return { ...candidates[0], detected: false };
}

export function listModelsFileCandidates({ platform = process.platform, env = process.env, home = homeDir() } = {}) {
  const root = appDataRoot({ platform, env, home });
  return VSCODE_FLAVORS.map((flavor) => ({
    label: flavor.label,
    file: path.join(root, flavor.dir, "User", "chatLanguageModels.json")
  }));
}

// --- lectura / escritura ---------------------------------------------------

export class ConfigError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

/**
 * Carga la configuracion. Devuelve `{ config, source }` donde `source` es
 * "file" si se leyo del disco, "defaults" si no existe, o "corrupt" si el JSON
 * estaba roto (en cuyo caso se usan los defaults para no bloquear nada).
 */
export function loadConfig({ file = configPath(), readFile = fs.readFileSync } = {}) {
  let raw;
  try {
    raw = readFile(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { config: { ...DEFAULT_CONFIG }, source: "defaults", file };
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { config: { ...DEFAULT_CONFIG }, source: "corrupt", file };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { config: { ...DEFAULT_CONFIG }, source: "corrupt", file };
  }

  return { config: normalizeConfig(parsed), source: "file", file };
}

/** Aplica defaults y valida tipos, sin lanzar nunca por un valor raro. */
export function normalizeConfig(input = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(input || {}) };
  const out = { ...merged };

  out.port = toPort(merged.port) ?? DEFAULT_CONFIG.port;
  out.host = typeof merged.host === "string" && merged.host.trim() ? merged.host.trim() : DEFAULT_CONFIG.host;
  out.group = typeof merged.group === "string" && merged.group.trim() ? merged.group.trim() : DEFAULT_CONFIG.group;
  out.vendor = typeof merged.vendor === "string" && merged.vendor.trim() ? merged.vendor.trim() : DEFAULT_CONFIG.vendor;
  out.taskName = typeof merged.taskName === "string" && merged.taskName.trim() ? merged.taskName.trim() : DEFAULT_CONFIG.taskName;
  out.syncTaskName =
    typeof merged.syncTaskName === "string" && merged.syncTaskName.trim()
      ? merged.syncTaskName.trim()
      : DEFAULT_CONFIG.syncTaskName;
  out.syncIntervalHours =
    Number.isFinite(Number(merged.syncIntervalHours)) && Number(merged.syncIntervalHours) > 0
      ? Math.trunc(Number(merged.syncIntervalHours))
      : DEFAULT_CONFIG.syncIntervalHours;
  out.autostart = merged.autostart !== false;
  out.version = Number.isFinite(Number(merged.version)) ? Math.trunc(Number(merged.version)) : DEFAULT_CONFIG.version;

  for (const key of ["modelsFile", "installDir", "logDir"]) {
    out[key] = typeof merged[key] === "string" && merged[key].trim() ? merged[key].trim() : null;
  }
  out.apiKey = typeof merged.apiKey === "string" && merged.apiKey.trim() ? merged.apiKey.trim() : null;

  // Si el grupo protegido cambiara de nombre por un config manipulado, se
  // restaura: es una invariante del producto, no una preferencia.
  if (out.group === PROTECTED_GROUP) out.group = DEFAULT_CONFIG.group;

  return out;
}

function toPort(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const port = Math.trunc(n);
  if (port < 1 || port > 65535) return null;
  return port;
}

/** Escribe el config con permisos restrictivos (contiene el apiKey). */
export function writeConfig(config, { file = configPath(), mkdir = fs.mkdirSync, writeFile = fs.writeFileSync } = {}) {
  const dir = path.dirname(file);
  mkdir(dir, { recursive: true, mode: 0o700 });

  const normalized = normalizeConfig(config);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);

  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* en Windows con FAT32 puede fallar; no es critico */
  }
  return { file, config: normalized };
}

// --- puertos ---------------------------------------------------------------

/**
 * Comprueba si un puerto se puede usar.
 *
 * Devuelve:
 *   "free"  -> nadie escucha
 *   "ours"  -> escucha algo que responde como nuestro proxy (/healthz)
 *   "taken" -> escucha otra cosa
 *
 * Distinguir "ours" de "taken" es lo que permite reinstalar sin cambiar de
 * puerto: el proxy que ya corre ahi es justo el que queremos.
 */
export async function probePort(port, { host = "127.0.0.1", listen = defaultListen, healthProbe = probeHealth } = {}) {
  const outcome = await listen(port, host);
  if (outcome.ok) return "free";
  // EACCES (puerto reservado por el sistema) no se puede reclamar nunca.
  if (outcome.code !== "EADDRINUSE") return "taken";

  const health = await healthProbe(port, host);
  return health ? "ours" : "taken";
}

function defaultListen(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    const done = (result) => {
      server.removeAllListeners();
      try {
        server.close();
      } catch {
        /* ya cerrado */
      }
      resolve(result);
    };

    server.once("error", (err) => done({ ok: false, code: err?.code || "UNKNOWN" }));
    server.once("listening", () => done({ ok: true }));
    try {
      server.listen({ port, host, exclusive: true });
    } catch (err) {
      done({ ok: false, code: err?.code || "UNKNOWN" });
    }
  });
}

/** GET /healthz sin lanzar. Solo lectura, nunca muta el proxy sondeado. */
export async function probeHealth(port, host = "127.0.0.1", { timeoutMs = 1500, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://${host}:${port}/healthz`, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    // Forma propia de nuestro /healthz; evita confundirnos con otro servicio.
    if (data && data.ok === true && ("upstream" in data || "models_cached" in data)) return data;
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Busca el primer puerto utilizable desde `start`.
 *
 * Acepta "free" y "ours" (reinstalar sobre la instalacion viva conserva el
 * puerto, que es lo que mantiene validas las URLs ya escritas en el picker).
 */
export async function findFreePort({
  start = BASE_PORT,
  host = "127.0.0.1",
  limit = PORT_SCAN_LIMIT,
  probe = probePort
} = {}) {
  const attempts = [];
  for (let offset = 0; offset < limit; offset += 1) {
    const port = start + offset;
    if (port > 65535) break;
    const state = await probe(port, { host });
    attempts.push({ port, state });
    if (state === "free" || state === "ours") {
      return { port, state, attempts, reused: state === "ours" };
    }
  }
  throw new ConfigError(
    `no hay puerto libre entre ${start} y ${start + limit - 1}: ${attempts.map((a) => `${a.port}=${a.state}`).join(", ")}`,
    "NO_FREE_PORT"
  );
}

// --- utilidades ------------------------------------------------------------

export function baseUrlFor(config) {
  return `http://${config.host}:${config.port}`;
}

/** Une la configuracion del archivo con las variables de entorno (estas ganan). */
export function withEnv(config, env = process.env) {
  const out = { ...config };
  const envPort = toPort(env.PORT ?? env.PROXY_PORT);
  if (envPort) out.port = envPort;
  if (env.PROXY_BIND) out.host = env.PROXY_BIND;
  return out;
}

// --- deteccion de "me estan ejecutando" --------------------------------------
//
// Instalado con `npm install -g .`, `npm link` o `npx`, el paquete queda como
// junction (Windows) o symlink, y entonces `process.argv[1]` es la ruta del
// enlace mientras que `import.meta.url` es la ruta real. Compararlos con
// `path.resolve` da false y el script no se ejecuta nunca: sale con 0 y no
// imprime nada. Por eso se comparan los realpath.

const normalizeRealPath = (value) => {
  let real;
  try {
    real = fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
  } catch {
    real = path.resolve(value);
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
};

/**
 * True cuando el modulo fue lanzado como script principal (y no importado).
 * Resuelve junctions y symlinks, asi que funciona igual dentro del repo, con
 * `npm link`, con `npm install -g .` y con `npx`.
 */
export function isMainModule(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return normalizeRealPath(fileURLToPath(metaUrl)) === normalizeRealPath(argv1);
  } catch {
    return false;
  }
}
