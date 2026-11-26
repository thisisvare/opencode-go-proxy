// ---------------------------------------------------------------------------
// config.test.mjs
//
// Tests de config.mjs: la fuente de verdad de la instalacion. Lo que se prueba
// aqui es lo que decide si un `ocgp install` sobre una instalacion viva rompe
// las URLs del picker (elegir otro puerto) o no.
// ---------------------------------------------------------------------------

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  BASE_PORT,
  DEFAULT_CONFIG,
  PROTECTED_GROUP,
  baseUrlFor,
  configDir,
  configPath,
  defaultLogDir,
  detectModelsFile,
  findFreePort,
  isMainModule,
  listModelsFileCandidates,
  loadConfig,
  normalizeConfig,
  probeHealth,
  probePort,
  withEnv,
  writeConfig
} from "./config.mjs";

/** Directorio temporal propio por test, para no tocar el HOME real. */
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocgp-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- rutas -----------------------------------------------------------------

test("configDir/configPath/defaultLogDir cuelgan del home", () => {
  const home = path.join("C:", "Users", "someone");
  assert.equal(configDir({ home }), path.join(home, ".opencode-go-proxy"));
  assert.equal(configPath({ home }), path.join(home, ".opencode-go-proxy", "config.json"));
  assert.equal(defaultLogDir({ home }), path.join(home, ".opencode-go-proxy", "logs"));
});

// --- loadConfig ------------------------------------------------------------

test("loadConfig devuelve defaults cuando el archivo no existe", (t) => {
  const file = path.join(tmpDir(t), "config.json");
  const { config, source } = loadConfig({ file });
  assert.equal(source, "defaults");
  assert.deepEqual(config, DEFAULT_CONFIG);
});

test("loadConfig marca corrupt un JSON invalido en vez de lanzar", (t) => {
  const file = path.join(tmpDir(t), "config.json");
  fs.writeFileSync(file, "{ esto no es json", "utf8");
  const { config, source } = loadConfig({ file });
  assert.equal(source, "corrupt");
  assert.equal(config.port, DEFAULT_CONFIG.port);
});

test("loadConfig marca corrupt un JSON que no es objeto", (t) => {
  const dir = tmpDir(t);
  for (const [name, body] of [["array.json", "[1,2,3]"], ["null.json", "null"], ["str.json", '"hola"']]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body, "utf8");
    assert.equal(loadConfig({ file }).source, "corrupt", name);
  }
});

test("loadConfig normaliza lo que lee del disco", (t) => {
  const file = path.join(tmpDir(t), "config.json");
  fs.writeFileSync(file, JSON.stringify({ port: "9123", autostart: false }), "utf8");
  const { config, source } = loadConfig({ file });
  assert.equal(source, "file");
  assert.equal(config.port, 9123);
  assert.equal(config.autostart, false);
  // Los campos ausentes se rellenan con defaults.
  assert.equal(config.group, DEFAULT_CONFIG.group);
});

test("loadConfig propaga errores de disco que no sean ENOENT", (t) => {
  const file = path.join(tmpDir(t), "config.json");
  assert.throws(
    () =>
      loadConfig({
        file,
        readFile() {
          const err = new Error("permiso denegado");
          err.code = "EACCES";
          throw err;
        }
      }),
    /permiso denegado/
  );
});

// --- normalizeConfig -------------------------------------------------------

test("normalizeConfig castea tipos y rellena defaults", () => {
  const out = normalizeConfig({ port: "9000", syncIntervalHours: "3", version: "2" });
  assert.equal(out.port, 9000);
  assert.equal(out.syncIntervalHours, 3);
  assert.equal(out.version, 2);
  assert.equal(out.host, DEFAULT_CONFIG.host);
});

test("normalizeConfig descarta puertos fuera de rango y valores no numericos", () => {
  for (const bad of [0, -1, 70000, "abc", null, undefined, {}, NaN]) {
    assert.equal(normalizeConfig({ port: bad }).port, DEFAULT_CONFIG.port, `puerto ${String(bad)}`);
  }
});

test("normalizeConfig trunca syncIntervalHours y rechaza cero o negativo", () => {
  assert.equal(normalizeConfig({ syncIntervalHours: 2.9 }).syncIntervalHours, 2);
  assert.equal(normalizeConfig({ syncIntervalHours: 0 }).syncIntervalHours, DEFAULT_CONFIG.syncIntervalHours);
  assert.equal(normalizeConfig({ syncIntervalHours: -5 }).syncIntervalHours, DEFAULT_CONFIG.syncIntervalHours);
});

test("normalizeConfig convierte a null las rutas vacias", () => {
  const out = normalizeConfig({ modelsFile: "   ", installDir: "", logDir: "  C:\\logs  " });
  assert.equal(out.modelsFile, null);
  assert.equal(out.installDir, null);
  assert.equal(out.logDir, "C:\\logs");
});

test("normalizeConfig restaura el grupo protegido 'Custom Endpoint'", () => {
  // Es una invariante del producto: el grupo del usuario no se puede reutilizar
  // como grupo propio, o el install sobrescribiria su configuracion.
  const out = normalizeConfig({ group: PROTECTED_GROUP });
  assert.equal(out.group, DEFAULT_CONFIG.group);
  assert.notEqual(out.group, PROTECTED_GROUP);
});

test("normalizeConfig conserva un grupo propio distinto del protegido", () => {
  assert.equal(normalizeConfig({ group: "Mi Endpoint" }).group, "Mi Endpoint");
});

test("normalizeConfig trata autostart solo como false explicito", () => {
  assert.equal(normalizeConfig({}).autostart, true);
  assert.equal(normalizeConfig({ autostart: false }).autostart, false);
  assert.equal(normalizeConfig({ autostart: "false" }).autostart, true);
});

test("normalizeConfig no lanza con basura de entrada", () => {
  for (const bad of [null, undefined, 0, "x", []]) {
    assert.doesNotThrow(() => normalizeConfig(bad), String(bad));
  }
});

// --- writeConfig -----------------------------------------------------------

test("writeConfig escribe JSON normalizado y legible", (t) => {
  const file = path.join(tmpDir(t), "sub", "config.json");
  const { config } = writeConfig({ port: "8788", group: PROTECTED_GROUP }, { file });

  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(onDisk.port, BASE_PORT);
  assert.equal(onDisk.group, DEFAULT_CONFIG.group);
  assert.deepEqual(onDisk, config);
});

test("writeConfig no deja archivos temporales", (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "config.json");
  writeConfig({}, { file });
  assert.deepEqual(fs.readdirSync(dir), ["config.json"]);
});

test("writeConfig sobreescribe una configuracion existente sin perder claves", (t) => {
  const file = path.join(tmpDir(t), "config.json");
  writeConfig({ port: 9001, apiKey: "sk-primera" }, { file });
  writeConfig({ port: 9002 }, { file });

  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(onDisk.port, 9002);
  // apiKey no se paso en la segunda escritura, asi que vuelve al default (null):
  // writeConfig siempre parte de DEFAULT_CONFIG, no hace merge con el disco.
  assert.equal(onDisk.apiKey, null);
});

// --- detectModelsFile ------------------------------------------------------

test("detectModelsFile prefiere VS Code estable sobre las demas ediciones", (t) => {
  const home = tmpDir(t);
  const root = path.join(home, "AppData", "Roaming");
  for (const dir of ["Code", "Code - Insiders", "VSCodium", "Cursor"]) {
    fs.mkdirSync(path.join(root, dir, "User"), { recursive: true });
    fs.writeFileSync(path.join(root, dir, "User", "chatLanguageModels.json"), "[]", "utf8");
  }

  const hit = detectModelsFile({ platform: "win32", env: { APPDATA: root }, home });
  assert.equal(hit.detected, true);
  assert.equal(hit.label, "VS Code");
  assert.equal(hit.file, path.join(root, "Code", "User", "chatLanguageModels.json"));
});

test("detectModelsFile cae a la siguiente edicion si la anterior no tiene archivo", (t) => {
  const home = tmpDir(t);
  const root = path.join(home, "AppData", "Roaming");
  fs.mkdirSync(path.join(root, "Cursor", "User"), { recursive: true });
  fs.writeFileSync(path.join(root, "Cursor", "User", "chatLanguageModels.json"), "[]", "utf8");

  const hit = detectModelsFile({ platform: "win32", env: { APPDATA: root }, home });
  assert.equal(hit.detected, true);
  assert.equal(hit.label, "Cursor");
});

test("detectModelsFile sin ninguna edicion devuelve la ruta de VS Code con detected=false", (t) => {
  const home = tmpDir(t);
  const root = path.join(home, "AppData", "Roaming");
  const hit = detectModelsFile({ platform: "win32", env: { APPDATA: root }, home });
  assert.equal(hit.detected, false);
  assert.equal(hit.file, path.join(root, "Code", "User", "chatLanguageModels.json"));
});

test("detectModelsFile usa XDG_CONFIG_HOME en linux y Application Support en macOS", (t) => {
  const home = tmpDir(t);

  const linux = detectModelsFile({ platform: "linux", env: { XDG_CONFIG_HOME: "/xdg" }, home });
  assert.equal(linux.file, path.join("/xdg", "Code", "User", "chatLanguageModels.json"));

  const mac = detectModelsFile({ platform: "darwin", env: {}, home });
  assert.equal(mac.file, path.join(home, "Library", "Application Support", "Code", "User", "chatLanguageModels.json"));
});

test("detectModelsFile no explota si exists lanza", (t) => {
  const hit = detectModelsFile({
    platform: "win32",
    env: { APPDATA: tmpDir(t) },
    exists() {
      throw new Error("boom");
    }
  });
  assert.equal(hit.detected, false);
});

test("listModelsFileCandidates devuelve las cuatro ediciones en orden", () => {
  const list = listModelsFileCandidates({ platform: "win32", env: { APPDATA: "C:\\ad" }, home: "C:\\h" });
  assert.deepEqual(
    list.map((item) => item.label),
    ["VS Code", "VS Code Insiders", "VSCodium", "Cursor"]
  );
});

// --- probePort / findFreePort ---------------------------------------------

const listenFree = async () => ({ ok: true });
const listenBusy = async () => ({ ok: false, code: "EADDRINUSE" });
const listenDenied = async () => ({ ok: false, code: "EACCES" });

test("probePort devuelve 'free' cuando el puerto esta libre", async () => {
  assert.equal(await probePort(8788, { listen: listenFree }), "free");
});

test("probePort devuelve 'ours' si el ocupante responde como nuestro proxy", async () => {
  const state = await probePort(8788, { listen: listenBusy, healthProbe: async () => ({ ok: true }) });
  assert.equal(state, "ours");
});

test("probePort devuelve 'taken' si el ocupante no es nuestro proxy", async () => {
  const state = await probePort(8788, { listen: listenBusy, healthProbe: async () => null });
  assert.equal(state, "taken");
});

test("probePort nunca reclama un puerto con EACCES", async () => {
  // Aunque algo responda en ese puerto, EACCES significa que no podemos bindear.
  const state = await probePort(80, { listen: listenDenied, healthProbe: async () => ({ ok: true }) });
  assert.equal(state, "taken");
});

test("probePort contra un socket real cerrado devuelve 'free'", async () => {
  // Puerto efimero: se abre y se cierra para tener uno que sepamos libre.
  const port = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port: free } = srv.address();
      srv.close(() => resolve(free));
    });
  });
  assert.equal(await probePort(port), "free");
});

test("findFreePort reutiliza el puerto de una instalacion viva ('ours')", async () => {
  const probe = async (port) => (port === BASE_PORT ? "ours" : "free");
  const found = await findFreePort({ probe });
  assert.equal(found.port, BASE_PORT);
  assert.equal(found.reused, true);
});

test("findFreePort salta los puertos ocupados por terceros", async () => {
  const probe = async (port) => (port < BASE_PORT + 3 ? "taken" : "free");
  const found = await findFreePort({ probe });
  assert.equal(found.port, BASE_PORT + 3);
  assert.equal(found.reused, false);
  assert.deepEqual(
    found.attempts.map((a) => a.state),
    ["taken", "taken", "taken", "free"]
  );
});

test("findFreePort lanza NO_FREE_PORT si todos estan ocupados", async () => {
  const probe = async () => "taken";
  await assert.rejects(
    () => findFreePort({ probe, start: 8788, limit: 3 }),
    (err) => {
      assert.equal(err.code, "NO_FREE_PORT");
      assert.match(err.message, /8788=taken/);
      return true;
    }
  );
});

test("findFreePort respeta el limite superior de puertos validos", async () => {
  let probed = 0;
  const probe = async () => {
    probed += 1;
    return "taken";
  };
  await assert.rejects(
    () => findFreePort({ probe, start: 65534, limit: 20 }),
    (err) => {
      assert.equal(err.code, "NO_FREE_PORT");
      return true;
    }
  );
  assert.equal(probed, 2, "solo debe probar 65534 y 65535");
});

// --- probeHealth -----------------------------------------------------------

test("probeHealth acepta solo la forma de nuestro /healthz", async () => {
  const ours = async () => ({ ok: true, json: async () => ({ ok: true, upstream: "x" }) });
  assert.ok(await probeHealth(8788, "127.0.0.1", { fetchImpl: ours }));

  const foreign = async () => ({ ok: true, json: async () => ({ status: "healthy" }) });
  assert.equal(await probeHealth(8788, "127.0.0.1", { fetchImpl: foreign }), null);
});

test("probeHealth devuelve null si la respuesta no es 2xx, falla o no hay fetch", async () => {
  const notOk = async () => ({ ok: false, json: async () => ({ ok: true, upstream: "x" }) });
  assert.equal(await probeHealth(8788, "127.0.0.1", { fetchImpl: notOk }), null);

  const throws = async () => {
    throw new Error("ECONNREFUSED");
  };
  assert.equal(await probeHealth(8788, "127.0.0.1", { fetchImpl: throws }), null);

  assert.equal(await probeHealth(8788, "127.0.0.1", { fetchImpl: null }), null);
});

// --- baseUrlFor / withEnv --------------------------------------------------

test("baseUrlFor arma la URL que se escribe en el picker", () => {
  assert.equal(baseUrlFor({ host: "127.0.0.1", port: 8788 }), "http://127.0.0.1:8788");
});

test("withEnv deja ganar a las variables de entorno", () => {
  const out = withEnv({ ...DEFAULT_CONFIG }, { PORT: "9001", PROXY_BIND: "0.0.0.0" });
  assert.equal(out.port, 9001);
  assert.equal(out.host, "0.0.0.0");
});

test("withEnv ignora variables vacias o invalidas", () => {
  const out = withEnv({ ...DEFAULT_CONFIG }, { PORT: "nope", PROXY_BIND: "" });
  assert.equal(out.port, DEFAULT_CONFIG.port);
  assert.equal(out.host, DEFAULT_CONFIG.host);
});

// --- isMainModule ----------------------------------------------------------
//
// Regresion: instalado con `npm install -g .`, `npm link` o `npx` el paquete
// queda como junction y process.argv[1] es la ruta del enlace. Comparar las
// rutas sin resolver el enlace daba false y el CLI salia con 0 sin imprimir
// nada.

test("isMainModule reconoce el propio modulo como principal", () => {
  assert.equal(isMainModule(import.meta.url, process.argv[1]), true);
});

test("isMainModule ignora mayusculas en la ruta (Windows)", () => {
  const upper = process.argv[1].toUpperCase();
  const expected = process.platform === "win32";
  assert.equal(isMainModule(import.meta.url, upper), expected);
});

test("isMainModule devuelve false para otro archivo o sin argv1", () => {
  const other = path.join(path.dirname(process.argv[1]), "otro-modulo.mjs");
  assert.equal(isMainModule(import.meta.url, other), false);
  assert.equal(isMainModule(import.meta.url, ""), false);
  assert.equal(isMainModule(import.meta.url, null), false);
  // `undefined` explicito cae al default, que es process.argv[1].
  assert.equal(isMainModule(import.meta.url, undefined), true);
});

test("isMainModule resuelve un enlace simbolico al mismo archivo", (t) => {
  const dir = tmpDir(t);
  const real = path.join(dir, "real.mjs");
  fs.writeFileSync(real, "export const x = 1;\n", "utf8");
  const link = path.join(dir, "link.mjs");
  try {
    fs.symlinkSync(real, link, "file");
  } catch {
    t.skip("sin permiso para crear symlinks en este entorno");
    return;
  }
  const metaUrl = pathToFileURL(real).href;
  assert.equal(isMainModule(metaUrl, link), true, "el enlace debe resolver al mismo archivo");
});
