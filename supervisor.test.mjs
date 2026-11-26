import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULTS,
  EXIT,
  computeBackoff,
  parseHealthz,
  probeHealth,
  waitForHealthy,
  isProcessAlive,
  readLock,
  acquireLock,
  logFileName,
  pruneLogs,
  createLogSink,
  parseArgs
} from "./supervisor.mjs";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-"));
}

async function listenServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

// --- backoff ---------------------------------------------------------------

test("computeBackoff escala 1,2,4,8,16,32,60 y se queda en 60", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map((n) => computeBackoff(n)),
    [1000, 2000, 4000, 8000, 16000, 32000, 60000]
  );
  assert.equal(computeBackoff(8), 60000);
  assert.equal(computeBackoff(50), 60000);
  assert.equal(computeBackoff(0), 1000);
});

test("computeBackoff acepta escalones personalizados", () => {
  assert.equal(computeBackoff(2, [1, 5]), 5000);
  assert.equal(computeBackoff(9, [1, 5]), 5000);
});

// --- healthz ---------------------------------------------------------------

test("parseHealthz acepta solo ok:true", () => {
  assert.equal(parseHealthz('{"ok":true,"uptime_s":3}').ok, true);
  assert.equal(parseHealthz('{"ok":false}').ok, false);
  assert.equal(parseHealthz("null").ok, false);
  assert.equal(parseHealthz("no-json").ok, false);
  assert.equal(parseHealthz("").ok, false);
});

test("probeHealth distingue healthy, foreign y down", async (t) => {
  const healthy = await listenServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  t.after(() => closeServer(healthy.server));
  assert.equal((await probeHealth({ port: healthy.port, timeoutMs: 2000 })).state, "healthy");

  const foreign = await listenServer((req, res) => {
    res.writeHead(405, { "content-type": "text/plain" });
    res.end("Method Not Allowed");
  });
  t.after(() => closeServer(foreign.server));
  const foreignProbe = await probeHealth({ port: foreign.port, timeoutMs: 2000 });
  assert.equal(foreignProbe.state, "foreign");
  assert.equal(foreignProbe.status, 405);

  const notOk = await listenServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":false}');
  });
  t.after(() => closeServer(notOk.server));
  assert.equal((await probeHealth({ port: notOk.port, timeoutMs: 2000 })).state, "foreign");

  // puerto libre: nada escuchando
  const free = await listenServer(() => {});
  const freePort = free.port;
  await closeServer(free.server);
  assert.equal((await probeHealth({ port: freePort, timeoutMs: 1500 })).state, "down");
});

test("probeHealth reporta error en timeout", async (t) => {
  const slow = await listenServer(() => {
    /* nunca responde */
  });
  t.after(() => closeServer(slow.server));
  const result = await probeHealth({ port: slow.port, timeoutMs: 200 });
  assert.equal(result.state, "error");
});

test("waitForHealthy devuelve ok cuando aparece el proxy", async (t) => {
  let ready = false;
  const server = await listenServer((req, res) => {
    if (!ready) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  t.after(() => closeServer(server.server));

  setTimeout(() => {
    ready = true;
  }, 150);

  const result = await waitForHealthy({
    timeoutMs: 4000,
    pollMs: 50,
    probe: () => probeHealth({ port: server.port, timeoutMs: 800 })
  });
  assert.equal(result.ok, true);
});

test("waitForHealthy expira si nunca esta listo", async (t) => {
  const server = await listenServer((req, res) => {
    res.writeHead(503);
    res.end();
  });
  t.after(() => closeServer(server.server));

  const result = await waitForHealthy({
    timeoutMs: 300,
    pollMs: 50,
    probe: () => probeHealth({ port: server.port, timeoutMs: 200 })
  });
  assert.equal(result.ok, false);
  assert.notEqual(result.probe.state, "healthy");
});

// --- lock ------------------------------------------------------------------

test("isProcessAlive valida pids reales e invalidos", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(Number.NaN), false);
  assert.equal(isProcessAlive(999_999_999), false);
});

test("acquireLock toma el lock, bloquea al segundo y lo libera", () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, "supervisor.lock");

  const first = acquireLock(lockFile);
  assert.equal(first.acquired, true);
  assert.ok(fs.existsSync(lockFile));
  assert.equal(readLock(lockFile).pid, process.pid);

  // el mismo proceso puede re-adquirir (no se auto-bloquea)
  const second = acquireLock(lockFile);
  assert.equal(second.acquired, true);

  first.release();
  assert.equal(fs.existsSync(lockFile), false);
  second.release();
});

test("acquireLock roba un lock de un PID muerto", () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, "supervisor.lock");
  fs.writeFileSync(lockFile, "999999999 2020-01-01T00:00:00.000Z\n", "utf8");

  const lock = acquireLock(lockFile);
  assert.equal(lock.acquired, true);
  assert.equal(readLock(lockFile).pid, process.pid);
  lock.release();
});

test("readLock tolera archivos basura", () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, "supervisor.lock");
  fs.writeFileSync(lockFile, "no-es-un-pid", "utf8");
  assert.equal(readLock(lockFile), null);
  assert.equal(readLock(path.join(dir, "missing.lock")), null);
});

// --- logs ------------------------------------------------------------------

test("logFileName usa YYYYMMDD", () => {
  assert.equal(logFileName(new Date(2026, 0, 5)), "proxy-20260105.log");
  assert.equal(logFileName(new Date(2026, 11, 31)), "proxy-20261231.log");
});

test("pruneLogs borra los viejos y conserva los recientes", () => {
  const dir = tmpDir();
  const now = Date.now();
  const old = path.join(dir, "proxy-20200101.log");
  const recent = path.join(dir, "proxy-20260101.log");
  const other = path.join(dir, "notas.txt");
  for (const file of [old, recent, other]) fs.writeFileSync(file, "x", "utf8");

  const oldTime = (now - 20 * 86_400_000) / 1000;
  fs.utimesSync(old, oldTime, oldTime);

  const removed = pruneLogs(dir, 14, now);
  assert.deepEqual(removed, ["proxy-20200101.log"]);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(recent), true);
  assert.equal(fs.existsSync(other), true, "no toca archivos ajenos");
});

test("createLogSink escribe lineas y las deja en disco", async () => {
  const dir = tmpDir();
  const sink = createLogSink({ logDir: dir, retentionDays: 0, echo: false, now: () => new Date(2026, 3, 7) });
  sink.write("hola\n");
  sink.write(Buffer.from("mundo\n"));
  const target = sink.path();
  await sink.close();

  assert.equal(path.basename(target), "proxy-20260407.log");
  assert.equal(fs.readFileSync(target, "utf8"), "hola\nmundo\n");
});

// --- argumentos ------------------------------------------------------------

test("parseArgs usa los defaults de 8788", () => {
  const cfg = parseArgs([]);
  assert.equal(cfg.port, 8788);
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.adoptExisting, true);
  assert.equal(cfg.proxyScript, DEFAULTS.proxyScript);
});

test("parseArgs entiende opciones con y sin =", () => {
  const cfg = parseArgs(["--port", "8790", "--watchdog=60000", "--retention", "7", "--no-adopt", "--quiet"]);
  assert.equal(cfg.port, 8790);
  assert.equal(cfg.watchdogIntervalMs, 60000);
  assert.equal(cfg.logRetentionDays, 7);
  assert.equal(cfg.adoptExisting, false);
  assert.equal(cfg.quiet, true);
});

test("parseArgs rechaza valores invalidos y opciones desconocidas", () => {
  assert.throws(() => parseArgs(["--port", "0"]), /valor invalido/);
  assert.throws(() => parseArgs(["--watchdog", "abc"]), /valor invalido/);
  assert.throws(() => parseArgs(["--nope"]), /opcion desconocida/);
  assert.throws(() => parseArgs(["--log-dir"]), /falta el valor/);
});

test("parseArgs resuelve rutas absolutas", () => {
  const cfg = parseArgs(["--script", ".\\otro.mjs"]);
  assert.equal(path.isAbsolute(cfg.proxyScript), true);
  assert.ok(cfg.proxyScript.endsWith("otro.mjs"));
});

// --- proceso en modo adoptado ----------------------------------------------

async function waitFor(predicate, timeoutMs = 8000, pollMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return false;
}

test("en modo adoptado el supervisor sigue vivo y conserva el lock", async () => {
  const dir = tmpDir();
  const lockFile = path.join(dir, "supervisor.lock");
  const { server, port } = await listenServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const child = spawn(
    process.execPath,
    [
      path.join(path.dirname(fileURLToPath(import.meta.url)), "supervisor.mjs"),
      "--port", String(port),
      "--lock", lockFile,
      "--watchdog", "200",
      "--quiet"
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  try {
    const tookLock = await waitFor(() => {
      const lock = readLock(lockFile);
      return lock !== null && lock.pid === child.pid;
    });
    assert.equal(tookLock, true, "el supervisor no tomo el lock");

    // Si el unico timer del modo watch-only queda con unref, el proceso muere aca.
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(child.exitCode, null, "el supervisor en modo adoptado termino solo");
    assert.equal(readLock(lockFile)?.pid, child.pid);
  } finally {
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("EXIT expone los codigos documentados", () => {
  assert.equal(EXIT.OK, 0);
  assert.equal(EXIT.USAGE, 2);
  assert.equal(EXIT.PORT_TAKEN, 3);
  assert.equal(EXIT.LOCKED, 4);
  assert.equal(EXIT.PROXY_MISSING, 5);
});
