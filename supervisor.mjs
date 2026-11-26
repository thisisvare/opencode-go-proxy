#!/usr/bin/env node
/**
 * supervisor.mjs — mantiene vivo opencode-go-proxy.mjs.
 *
 * - Instancia unica (lock por PID).
 * - Arranca el proxy en el puerto configurado (default 8788) y espera /healthz.
 * - Reinicia con backoff si el proceso muere.
 * - Watchdog: si el proxy deja de responder 3 veces seguidas, lo reinicia.
 * - Detecta cambios de red y reintenta sin morir.
 * - Rota logs diarios y conserva 14.
 *
 * NUNCA mata procesos ajenos: si el puerto esta ocupado por otro programa,
 * aborta. Si ya hay un proxy sano escuchando, se limita a monitorearlo.
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULTS = {
  host: "127.0.0.1",
  port: 8788,
  proxyScript: path.join(HERE, "opencode-go-proxy.mjs"),
  logDir: path.join(HERE, "logs"),
  lockFile: path.join(HERE, "supervisor.lock"),
  readinessTimeoutMs: 20_000,
  readinessPollMs: 250,
  watchdogIntervalMs: 30_000,
  watchdogProbeTimeoutMs: 5_000,
  watchdogFailuresBeforeRestart: 3,
  backoffSteps: [1, 2, 4, 8, 16, 32, 60],
  healthyResetMs: 300_000,
  stopGraceMs: 5_000,
  logRetentionDays: 14,
  probePath: "/healthz",
  adoptExisting: true
};

export const EXIT = {
  OK: 0,
  USAGE: 2,
  PORT_TAKEN: 3,
  LOCKED: 4,
  PROXY_MISSING: 5
};

/**
 * Defaults por maquina leidos de `~/.opencode-go-proxy/config.json`.
 *
 * Se devuelve un objeto parcial: si el archivo no existe o esta corrupto, se
 * usan los DEFAULTS de arriba sin fallar. Los flags de linea de comandos
 * siguen ganando (parseArgs aplica `base` y luego recorre el argv).
 *
 * Se lee el JSON directamente en vez de importar config.mjs porque este
 * archivo debe poder ejecutarse solo, sin dependencias del instalador.
 */
function readFileDefaults() {
  const dir = process.env.OPENCODE_GO_PROXY_HOME
    ? path.resolve(process.env.OPENCODE_GO_PROXY_HOME)
    : path.join(os.homedir(), ".opencode-go-proxy");

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const base = {};
  const port = Number(parsed.port);
  if (Number.isFinite(port) && port > 0 && port <= 65535) base.port = Math.trunc(port);
  if (typeof parsed.host === "string" && parsed.host.trim()) base.host = parsed.host.trim();
  if (typeof parsed.logDir === "string" && parsed.logDir.trim()) base.logDir = path.resolve(parsed.logDir);
  return base;
}

// --- utilidades ------------------------------------------------------------

export function computeBackoff(attempt, steps = DEFAULTS.backoffSteps) {
  if (attempt <= 0) return steps[0] * 1000;
  const idx = Math.min(attempt - 1, steps.length - 1);
  return steps[idx] * 1000;
}

export function parseHealthz(body) {
  try {
    const data = JSON.parse(body);
    if (data && typeof data === "object" && data.ok === true) {
      return { ok: true, data };
    }
    return { ok: false, data };
  } catch {
    return { ok: false, data: null };
  }
}

/**
 * Sondea /healthz. Devuelve {state, status, body}:
 *  - "healthy"  : respondio ok:true -> es nuestro proxy
 *  - "foreign"  : respondio pero no es nuestro proxy (p.ej. 405 del proxy viejo)
 *  - "down"     : no hay nada escuchando (ECONNREFUSED)
 *  - "error"    : otro fallo de red (timeout, etc.) -> transitorio
 */
export function probeHealth({ host = DEFAULTS.host, port = DEFAULTS.port, timeoutMs = 3000, probePath = DEFAULTS.probePath } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      { host, port, path: probePath, method: "GET", timeout: timeoutMs, headers: { accept: "application/json" } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) {
            done({ state: "foreign", status: res.statusCode, body });
            return;
          }
          const parsed = parseHealthz(body);
          done({ state: parsed.ok ? "healthy" : "foreign", status: res.statusCode, body, data: parsed.data });
        });
        res.on("error", (err) => done({ state: "error", error: err }));
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("probe_timeout"));
    });
    req.on("error", (err) => {
      const code = err?.code || err?.message;
      if (code === "ECONNREFUSED") done({ state: "down", error: err });
      else done({ state: "error", error: err });
    });
    req.end();
  });
}

export async function waitForHealthy({ timeoutMs = DEFAULTS.readinessTimeoutMs, pollMs = DEFAULTS.readinessPollMs, probe = probeHealth } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = { state: "down" };
  while (Date.now() < deadline) {
    last = await probe();
    if (last.state === "healthy") return { ok: true, probe: last };
    await sleep(pollMs);
  }
  return { ok: false, probe: last };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- lock ------------------------------------------------------------------

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function readLock(lockFile = DEFAULTS.lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, "utf8").trim();
    const pid = Number.parseInt(raw.split(/\s+/)[0], 10);
    if (!Number.isFinite(pid)) return null;
    return { pid, raw };
  } catch {
    return null;
  }
}

/**
 * Toma el lock. Devuelve {acquired:true, release} o {acquired:false, pid}.
 * Si el lock existe pero el PID esta muerto, lo roba.
 */
export function acquireLock(lockFile = DEFAULTS.lockFile) {
  const existing = readLock(lockFile);
  if (existing && isProcessAlive(existing.pid) && existing.pid !== process.pid) {
    return { acquired: false, pid: existing.pid };
  }

  const body = `${process.pid} ${new Date().toISOString()}\n`;
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, body, "utf8");
  } catch (err) {
    return { acquired: false, pid: null, error: err };
  }

  return {
    acquired: true,
    pid: process.pid,
    release() {
      try {
        const current = readLock(lockFile);
        if (current && current.pid === process.pid) fs.unlinkSync(lockFile);
      } catch {
        /* best effort */
      }
    }
  };
}

// --- logs ------------------------------------------------------------------

export function logFileName(date = new Date()) {
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  return `proxy-${stamp}.log`;
}

export function pruneLogs(logDir = DEFAULTS.logDir, retentionDays = DEFAULTS.logRetentionDays, now = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return [];
  }

  const maxAgeMs = retentionDays * 86_400_000;
  const removed = [];
  for (const entry of entries) {
    if (!/^proxy-\d{8}\.log$/.test(entry)) continue;
    const full = path.join(logDir, entry);
    try {
      const { mtimeMs } = fs.statSync(full);
      if (now - mtimeMs > maxAgeMs) {
        fs.unlinkSync(full);
        removed.push(entry);
      }
    } catch {
      /* best effort */
    }
  }
  return removed;
}

export function createLogSink({ logDir = DEFAULTS.logDir, retentionDays = DEFAULTS.logRetentionDays, echo = false, now = () => new Date() } = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  pruneLogs(logDir, retentionDays, now().getTime());

  let stream = null;
  let currentName = null;
  let currentDay = null;

  const open = (date) => {
    currentDay = date.getDate();
    currentName = logFileName(date);
    const full = path.join(logDir, currentName);
    stream = fs.createWriteStream(full, { flags: "a" });
  };

  const write = (chunk) => {
    const now2 = now();
    if (stream === null || now2.getDate() !== currentDay) {
      if (stream) stream.end();
      open(now2);
      pruneLogs(logDir, retentionDays, now2.getTime());
    }
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stream.write(text);
    if (echo) process.stdout.write(text);
  };

  open(now());

  return {
    write,
    path: () => (currentName ? path.join(logDir, currentName) : null),
    close() {
      return new Promise((resolve) => {
        if (!stream) {
          resolve();
          return;
        }
        const target = stream;
        stream = null;
        target.end(() => resolve());
      });
    }
  };
}

export function timestamp(date = new Date()) {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

// --- supervisor ------------------------------------------------------------

export function createSupervisor(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const log = options.logger || ((line) => process.stdout.write(line + "\n"));
  const sink = options.sink || null;

  let child = null;
  let stopping = false;
  let attempt = 0;
  let healthySince = 0;
  let watchdogTimer = null;
  let consecutiveFailures = 0;
  let restartTimer = null;
  let adopted = false;
  let releaseLock = null;

  const emit = (level, message, extra) => {
    const line = `[${timestamp()}] ${level} ${message}${extra ? " " + JSON.stringify(extra) : ""}`;
    log(line);
    if (sink) sink.write(line + "\n");
  };

  const pipeChildOutput = () => {
    if (!child) return;
    child.stdout?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (sink) sink.write(text);
      else process.stdout.write(text);
    });
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      const prefixed = text
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => `[proxy:err] ${line}`)
        .join("\n");
      if (prefixed) {
        if (sink) sink.write(prefixed + "\n");
        else process.stderr.write(prefixed + "\n");
      } else if (sink) {
        sink.write(text);
      }
    });
  };

  const spawnProxy = () => {
    if (stopping) return;
    if (!fs.existsSync(cfg.proxyScript)) {
      emit("error", "proxy_missing", { script: cfg.proxyScript });
      process.exitCode = EXIT.PROXY_MISSING;
      return;
    }

    emit("info", "proxy_starting", { port: cfg.port, attempt });
    child = spawn(process.execPath, [cfg.proxyScript], {
      cwd: path.dirname(cfg.proxyScript),
      env: {
        ...process.env,
        PORT: String(cfg.port),
        PROXY_PORT: String(cfg.port),
        PROXY_BIND: cfg.host
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    pipeChildOutput();

    child.on("exit", (code, signal) => {
      const exitedAt = Date.now();
      const wasHealthyFor = healthySince ? exitedAt - healthySince : 0;
      child = null;
      if (stopping) {
        emit("info", "proxy_stopped", { code, signal });
        return;
      }
      emit("warn", "proxy_exited", { code, signal, healthy_ms: wasHealthyFor });

      if (wasHealthyFor >= cfg.healthyResetMs) attempt = 0;
      attempt += 1;
      const delay = computeBackoff(attempt, cfg.backoffSteps);
      emit("info", "proxy_restart_scheduled", { attempt, delay_ms: delay });
      restartTimer = setTimeout(() => {
        restartTimer = null;
        healthySince = 0;
        spawnProxy();
      }, delay);
    });

    child.on("error", (err) => {
      emit("error", "proxy_spawn_error", { message: err?.message });
    });

    // puerta de disponibilidad
    (async () => {
      const ready = await waitForHealthy({
        timeoutMs: cfg.readinessTimeoutMs,
        pollMs: cfg.readinessPollMs,
        probe: () => probeHealth({ host: cfg.host, port: cfg.port, timeoutMs: 2000 })
      });
      if (ready.ok) {
        healthySince = Date.now();
        attempt = 0;
        consecutiveFailures = 0;
        emit("info", "proxy_ready", { port: cfg.port });
      } else {
        emit("warn", "proxy_not_ready", { state: ready.probe?.state, status: ready.probe?.status });
      }
    })();
  };

  const watchdogTick = async () => {
    if (stopping) return;

    if (adopted) {
      const probe = await probeHealth({ host: cfg.host, port: cfg.port, timeoutMs: cfg.watchdogProbeTimeoutMs });
      if (probe.state === "healthy") {
        consecutiveFailures = 0;
        return;
      }
      consecutiveFailures += 1;
      emit("warn", "watchdog_unhealthy_adopted", { state: probe.state, failures: consecutiveFailures });
      if (consecutiveFailures >= cfg.watchdogFailuresBeforeRestart) {
        emit("error", "adopted_proxy_lost", { hint: "el proxy que monitoreabamos dejo de responder; saliendo para que el Programador de tareas relance" });
        stop(EXIT.OK);
      }
      return;
    }

    if (!child) return;

    if (child.exitCode !== null || child.signalCode !== null) return;

    const probe = await probeHealth({ host: cfg.host, port: cfg.port, timeoutMs: cfg.watchdogProbeTimeoutMs });
    if (probe.state === "healthy") {
      if (consecutiveFailures > 0) emit("info", "watchdog_recovered", { failures: consecutiveFailures });
      consecutiveFailures = 0;
      if (!healthySince) healthySince = Date.now();
      return;
    }

    consecutiveFailures += 1;
    emit("warn", "watchdog_unhealthy", { state: probe.state, status: probe.status, failures: consecutiveFailures });

    if (consecutiveFailures >= cfg.watchdogFailuresBeforeRestart) {
      emit("warn", "watchdog_restarting", { pid: child.pid, failures: consecutiveFailures });
      consecutiveFailures = 0;
      healthySince = 0;
      killChild("watchdog");
    }
  };

  const killChild = (reason) => {
    if (!child) return;
    const target = child;
    emit("info", "proxy_stop_requested", { pid: target.pid, reason });
    try {
      target.kill("SIGTERM");
    } catch {
      /* ya murio */
    }
    const hard = setTimeout(() => {
      try {
        target.kill("SIGKILL");
      } catch {
        /* ya murio */
      }
    }, cfg.stopGraceMs);
    if (typeof hard.unref === "function") hard.unref();
  };

  const start = async () => {
    const lock = acquireLock(cfg.lockFile);
    if (!lock.acquired) {
      emit("error", "already_running", { pid: lock.pid });
      return EXIT.LOCKED;
    }
    releaseLock = lock.release;

    if (cfg.logRetentionDays > 0) pruneLogs(cfg.logDir, cfg.logRetentionDays);

    const probe = await probeHealth({ host: cfg.host, port: cfg.port, timeoutMs: 3000 });
    if (probe.state === "healthy") {
      if (cfg.adoptExisting) {
        adopted = true;
        emit("info", "proxy_already_running", { port: cfg.port, mode: "watch-only" });
      } else {
        emit("error", "port_in_use_by_proxy", { port: cfg.port });
        lock.release();
        return EXIT.PORT_TAKEN;
      }
    } else if (probe.state === "foreign") {
      emit("error", "port_taken_by_other_process", {
        port: cfg.port,
        status: probe.status,
        hint: "no se toca: cambia --port o libera el puerto manualmente"
      });
      lock.release();
      return EXIT.PORT_TAKEN;
    } else {
      spawnProxy();
    }

    watchdogTimer = setInterval(() => {
      watchdogTick().catch((err) => emit("error", "watchdog_crash", { message: err?.message }));
    }, cfg.watchdogIntervalMs);
    // En modo watch-only no hay hijo que mantenga vivo el event loop: si se
    // hiciera unref del unico timer, el supervisor saldria sin liberar el lock.
    if (!adopted && typeof watchdogTimer.unref === "function") watchdogTimer.unref();

    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
      try {
        process.on(signal, () => {
          emit("info", "signal_received", { signal });
          stop(EXIT.OK);
        });
      } catch {
        /* señal no soportada en esta plataforma */
      }
    }

    process.on("uncaughtException", (err) => {
      emit("error", "supervisor_crash", { message: err?.message, stack: err?.stack });
    });

    return null; // sigue corriendo
  };

  const stop = (code = EXIT.OK) => {
    if (stopping) return;
    stopping = true;
    if (watchdogTimer) clearInterval(watchdogTimer);
    if (restartTimer) clearTimeout(restartTimer);
    if (child) killChild("shutdown");
    emit("info", "supervisor_stopping", { pid: process.pid });
    const finish = () => {
      if (releaseLock) releaseLock();
      const exit = () => process.exit(code);
      if (sink) sink.close().then(exit, exit);
      else exit();
    };
    const hard = setTimeout(finish, cfg.stopGraceMs + 1000);
    if (typeof hard.unref === "function") hard.unref();
    if (!child || child.exitCode !== null || child.signalCode !== null) finish();
    else child.once("exit", finish);
  };

  return {
    config: cfg,
    start,
    stop,
    status: () => ({
      child_pid: child?.pid ?? null,
      adopted,
      attempt,
      consecutive_failures: consecutiveFailures,
      healthy_since: healthySince || null
    })
  };
}

// --- CLI -------------------------------------------------------------------

const HELP = `Uso: node supervisor.mjs [opciones]

Mantiene vivo el proxy de OpenCode Go. Pensado para arrancar al iniciar sesion.

  --port <n>              puerto del proxy (default ${DEFAULTS.port})
  --host <h>              bind (default ${DEFAULTS.host})
  --script <ruta>         ruta de opencode-go-proxy.mjs
  --log-dir <ruta>        carpeta de logs (default ./logs)
  --lock <ruta>           archivo de lock (default ./supervisor.lock)
  --retention <dias>      retencion de logs (default ${DEFAULTS.logRetentionDays})
  --ready-timeout <ms>    espera de /healthz al arrancar (default ${DEFAULTS.readinessTimeoutMs})
  --watchdog <ms>         intervalo del watchdog (default ${DEFAULTS.watchdogIntervalMs})
  --no-adopt              si ya hay un proxy sano, falla en vez de monitorearlo
  --quiet                 no escribe en consola (solo log)
  -h, --help              esta ayuda

Codigos de salida: 0 ok, 2 uso, 3 puerto ocupado, 4 ya hay un supervisor, 5 falta el proxy.`;

export function parseArgs(argv = [], base = {}) {
  const cfg = { ...DEFAULTS, ...base };
  const numeric = { "--port": "port", "--ready-timeout": "readinessTimeoutMs", "--watchdog": "watchdogIntervalMs", "--retention": "logRetentionDays" };
  const strings = { "--host": "host", "--script": "proxyScript", "--log-dir": "logDir", "--lock": "lockFile" };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") return { help: true };
    if (token === "--no-adopt") {
      cfg.adoptExisting = false;
      continue;
    }
    if (token === "--quiet") {
      cfg.quiet = true;
      continue;
    }

    const [flag, inline] = token.includes("=") ? token.split(/=(.*)/s) : [token, undefined];
    const value = inline !== undefined ? inline : argv[++i];

    if (numeric[flag]) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${flag}: valor invalido (${value})`);
      cfg[numeric[flag]] = parsed;
    } else if (strings[flag]) {
      if (!value) throw new Error(`${flag}: falta el valor`);
      cfg[strings[flag]] = path.resolve(value);
    } else {
      throw new Error(`opcion desconocida: ${token}`);
    }
  }

  return cfg;
}

async function main() {
  let cfg;
  try {
    cfg = parseArgs(process.argv.slice(2), readFileDefaults());
  } catch (err) {
    process.stderr.write(`[supervisor] ${err.message}\n\n${HELP}\n`);
    process.exit(EXIT.USAGE);
  }

  if (cfg.help) {
    process.stdout.write(HELP + "\n");
    process.exit(EXIT.OK);
  }

  const sink = createLogSink({ logDir: cfg.logDir, retentionDays: cfg.logRetentionDays, echo: !cfg.quiet });
  const supervisor = createSupervisor({ ...cfg, sink, logger: () => {} });
  const code = await supervisor.start();

  if (code !== null && code !== undefined) {
    await sink.close();
    process.exit(code);
  }
}

const invokedDirectly = isMainModule(import.meta.url);

if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(`[supervisor] fatal: ${err?.message}\n`);
    process.exit(1);
  });
}
