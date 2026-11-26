#!/usr/bin/env node
/**
 * cli.mjs — instalador y gestor de opencode-go-proxy.
 *
 * Un solo comando para dejar el proxy funcionando en cualquier maquina Windows:
 *
 *   npx opencode-go-proxy install     (o `ocgp install` tras `npm i -g`)
 *
 * Lo que hace `install`:
 *   1. Verifica Node.
 *   2. Detecta el chatLanguageModels.json de la edicion de VS Code instalada.
 *   3. Elige un puerto libre a partir de 8788 (reutiliza el existente si ya es
 *      nuestro proxy, para no invalidar las URLs ya escritas en el picker).
 *   4. Resuelve el apiKey: flag > config previa > JSON del picker > pregunta.
 *   5. Escribe ~/.opencode-go-proxy/config.json.
 *   6. Detiene la instalacion anterior (solo procesos nuestros).
 *   7. Registra las tareas programadas (arranque + sincronizacion).
 *   8. Sincroniza el grupo "OpenCode Go" y arranca el proxy.
 *
 * Invariantes que NO se tocan nunca:
 *   - El grupo "Custom Endpoint" del picker.
 *   - Procesos ajenos: solo se matan arboles cuyo ancestro es nuestro
 *     supervisor o nuestro lanzador.
 *
 * Cero dependencias. Node >= 18.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  BASE_PORT,
  DEFAULT_CONFIG,
  PROTECTED_GROUP,
  configDir,
  configPath,
  defaultLogDir,
  detectModelsFile,
  findFreePort,
  listModelsFileCandidates,
  loadConfig,
  probeHealth,
  probePort,
  normalizeConfig,
  withEnv,
  writeConfig,
  isMainModule
} from "./config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WINDOWS = process.platform === "win32";

const PS1 = path.join(HERE, "install-autostart.ps1");
const SUPERVISOR = path.join(HERE, "supervisor.mjs");
const SYNC = path.join(HERE, "sync-models.mjs");

export const EXIT = { OK: 0, FAIL: 1, USAGE: 2, ENV: 3 };

const C = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  bold: "\u001b[1m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  cyan: "\u001b[36m"
};

const colorEnabled = () => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (color, text) => (colorEnabled() ? `${C[color]}${text}${C.reset}` : text);

const ok = (text) => `${paint("green", "OK")}   ${text}`;
const warn = (text) => `${paint("yellow", "AVISO")} ${text}`;
const fail = (text) => `${paint("red", "FALLO")} ${text}`;
const info = (text) => `${paint("cyan", "·")}    ${text}`;

function say(line = "") {
  process.stdout.write(`${line}\n`);
}

function step(text) {
  say(`${paint("bold", "==>")} ${text}`);
}

// --- utilidades de sistema -------------------------------------------------

/**
 * Literal de PowerShell entre comillas simples.
 *
 * Importante: no sirve `JSON.stringify` para rutas, porque produce
 * "C:\\tools\\..." y PowerShell no usa la barra invertida como escape, asi que
 * compara contra dos barras y no encuentra nada. Entre comillas simples solo
 * hay que duplicar la comilla simple.
 */
export function psLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Ejecuta un script de PowerShell sin pelearse con el quoting de Windows.
 *
 * `-Command` con saltos de linea se rompe al pasar por la linea de comandos
 * (Node escapa los argumentos y el salto de linea se pierde), asi que se manda
 * en base64 con -EncodedCommand, que ademas evita problemas de acentos.
 */
export function runPowerShellScript(script, { timeout = 30_000 } = {}) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { encoding: "utf8", windowsHide: true, timeout }
  );
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || ""
  };
}

/**
 * Busca los procesos de ESTA instalacion.
 *
 * Las raices se reconocen por la linea de comandos: el `supervisor.mjs` o el
 * `start-proxy.vbs` de este directorio. Nunca se busca el proxy por nombre
 * suelto, porque puede haber otro corriendo por fuera (el caso del puerto 8787,
 * que sirve la sesion de VS Code) y matarlo tumbaria la sesion.
 *
 * El proxy hijo SI se incluye, pero solo como descendiente de una raiz: asi se
 * limpia el arbol entero sin tocar nunca un proxy ajeno.
 */
export function findOurProcesses({ installDir = HERE, platform = process.platform } = {}) {
  if (platform !== "win32") return [];

  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$dir = ${psLiteral(installDir)}`,
    "$self = $PID",
    "$all = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $self })",
    "$roots = @($all | Where-Object {",
    "  ($_.Name -eq 'node.exe' -or $_.Name -eq 'wscript.exe') -and",
    "  $_.CommandLine -and (",
    "    $_.CommandLine -like \"*$dir*supervisor.mjs*\" -or",
    "    $_.CommandLine -like \"*$dir*start-proxy.vbs*\"",
    "  )",
    "})",
    "$picked = New-Object 'System.Collections.Generic.HashSet[int]'",
    "foreach ($r in $roots) { [void]$picked.Add([int]$r.ProcessId) }",
    "# Descendientes transitivos de las raices (el proxy hijo del supervisor).",
    "$changed = $true",
    "while ($changed) {",
    "  $changed = $false",
    "  foreach ($p in $all) {",
    "    $pid2 = [int]$p.ProcessId",
    "    if (-not $picked.Contains($pid2) -and $picked.Contains([int]$p.ParentProcessId)) {",
    "      [void]$picked.Add($pid2); $changed = $true",
    "    }",
    "  }",
    "}",
    "$hits = @($all | Where-Object {",
    "  $picked.Contains([int]$_.ProcessId) -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'wscript.exe')",
    "})",
    "if ($hits.Count -eq 0) { '[]'; exit 0 }",
    "$hits | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress -Depth 3"
  ].join("\r\n");

  const res = runPowerShellScript(script, { timeout: 20_000 });
  if (!res.ok || !res.stdout.trim()) return [];

  let parsed;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list
    .filter((entry) => entry && Number.isFinite(Number(entry.ProcessId)))
    .map((entry) => ({ pid: Number(entry.ProcessId), name: entry.Name, cmd: entry.CommandLine }));
}

/** Mata por PID explicito, sin `-Name`, y verifica que desaparecio. */
export function killProcesses(pids, { timeoutMs = 8000, sleepMs = 200 } = {}) {
  const unique = [...new Set(pids.map(Number).filter((pid) => Number.isFinite(pid) && pid > 0))];
  if (unique.length === 0) return { killed: [], survived: [] };

  for (const pid of unique) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  }

  const deadline = Date.now() + timeoutMs;
  let alive = unique;
  while (alive.length && Date.now() < deadline) {
    alive = alive.filter((pid) => isAlive(pid));
    if (alive.length) sleepBlocking(sleepMs);
  }
  return { killed: unique.filter((pid) => !alive.includes(pid)), survived: alive };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sleepBlocking(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(port, host, { timeoutMs = 25_000, pollMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await probeHealth(port, host);
    if (health) return health;
    await sleep(pollMs);
  }
  return null;
}

// --- tareas programadas ----------------------------------------------------

function runPowerShell(action, config, { extra = [] } = {}) {
  if (!IS_WINDOWS) return { ok: true, skipped: true, status: 0 };
  if (!fs.existsSync(PS1)) return { ok: false, status: -1, stderr: `falta ${PS1}` };

  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    PS1,
    action,
    "-TaskName",
    config.taskName,
    "-SyncTaskName",
    config.syncTaskName,
    "-Port",
    String(config.port),
    "-SyncIntervalHours",
    String(config.syncIntervalHours),
    ...extra
  ];

  const res = spawnSync("powershell.exe", args, { encoding: "utf8", windowsHide: true, timeout: 120_000 });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || ""
  };
}

export function taskState(taskName) {
  if (!IS_WINDOWS) return null;
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$name = ${psLiteral(taskName)}`,
    "$t = Get-ScheduledTask -TaskName $name",
    "if (-not $t) { 'absent'; exit 0 }",
    "$i = Get-ScheduledTaskInfo -TaskName $name",
    "'{0}|{1}|{2}|{3}' -f $t.State, $i.LastTaskResult, $i.LastRunTime, $i.NextRunTime"
  ].join("\r\n");

  const res = runPowerShellScript(script, { timeout: 30_000 });
  const out = res.stdout.trim();
  if (!out || out === "absent") return null;
  const [state, lastResult, lastRun, nextRun] = out.split("|");
  return { state, lastResult: Number(lastResult), lastRun, nextRun };
}

// --- apiKey interactivo ----------------------------------------------------

/**
 * Pregunta el apiKey sin mostrarlo. Si no hay TTY (CI, pipe) devuelve null en
 * vez de quedarse colgado esperando una entrada que nunca llegara.
 */
export async function promptApiKey({ input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY) return null;

  output.write("  apiKey de OpenCode Go (no se muestra, Enter para omitir): ");

  const wasRaw = input.isRaw;
  input.setRawMode?.(true);
  input.resume();

  let value = "";
  try {
    await new Promise((resolve) => {
      const onData = (chunk) => {
        const text = chunk.toString("utf8");
        for (const ch of text) {
          if (ch === "\r" || ch === "\n") {
            input.removeListener("data", onData);
            resolve();
            return;
          }
          if (ch === "\u0003") {
            // Ctrl+C
            input.removeListener("data", onData);
            output.write("\n");
            process.exit(130);
          }
          if (ch === "\u007f" || ch === "\b") {
            value = value.slice(0, -1);
            continue;
          }
          value += ch;
        }
      };
      input.on("data", onData);
    });
  } finally {
    input.setRawMode?.(wasRaw ?? false);
    input.pause();
    output.write("\n");
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// --- resolucion del apiKey -------------------------------------------------

/**
 * Cascada: flag explicito > config previa > JSON del picker > pregunta.
 *
 * El JSON solo aporta una pista (puede ser un placeholder de SecretStorage),
 * por eso se filtra por `isRealKey`.
 */
export function isRealKey(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/\$\{input:chat\.lm\.secret\.[^}]+\}/.test(trimmed)) return false;
  return true;
}

function readPickerGroups(modelsFile) {
  try {
    const raw = fs.readFileSync(modelsFile, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function pickerKeyHint(groups, { group, vendor }) {
  if (!Array.isArray(groups)) return null;
  const candidates = groups.filter((entry) => entry && isRealKey(entry.apiKey));
  const own = candidates.find((entry) => entry.name === group && entry.vendor === vendor);
  if (own) return { apiKey: own.apiKey.trim(), origin: `grupo "${own.name}"` };
  const sameVendor = candidates.find((entry) => entry.vendor === vendor);
  if (sameVendor) return { apiKey: sameVendor.apiKey.trim(), origin: `grupo "${sameVendor.name}"` };
  return null;
}

// --- argumentos ------------------------------------------------------------

const HELP = `Uso: ocgp <comando> [opciones]

Proxy local compatible con OpenAI para OpenCode Go, con sincronizacion del
picker de modelos de VS Code Copilot Chat.

Comandos:
  install       Instala o repara la instalacion (idempotente).
  uninstall     Quita el arranque automatico y las tareas programadas.
  start         Arranca el proxy (via tarea programada).
  stop          Detiene el proxy.
  restart       Reinicia el proxy.
  status        Estado de la instalacion (puerto, tarea, salud).
  doctor        Diagnostico con la solucion de cada problema.
  sync          Sincroniza el grupo del picker con el catalogo.
  port          Muestra el puerto resuelto y si esta libre.

Opciones de install:
  --port <n>          primer puerto a probar (default ${BASE_PORT})
  --api-key <valor>   apiKey de OpenCode Go (si falta, se pregunta)
  --models-file <r>   ruta de chatLanguageModels.json
  --group <nombre>    grupo del picker (default "${DEFAULT_CONFIG.group}")
  --no-autostart      no registra el arranque automatico
  --no-start          no arranca el proxy al terminar
  --yes, -y           no pregunta nada (usa los valores detectados)
  --dry-run           muestra lo que haria, sin escribir nada

Ejemplos:
  npx opencode-go-proxy install
  ocgp install --api-key sk-... --port 8788
  ocgp doctor`;

export function parseArgv(argv = []) {
  const out = { _: [], flags: {} };
  const bools = new Set(["yes", "y", "dry-run", "no-autostart", "no-start", "help", "h", "json", "quiet", "check", "force"]);
  const strings = new Set(["port", "api-key", "models-file", "group", "vendor"]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("-")) {
      out._.push(token);
      continue;
    }
    const body = token.replace(/^--?/, "");
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    const inline = eq === -1 ? null : body.slice(eq + 1);

    if (bools.has(name)) {
      out.flags[name] = inline === null ? true : inline !== "false";
      continue;
    }
    if (strings.has(name)) {
      const value = inline === null ? argv[++i] : inline;
      if (value === undefined) throw new Error(`falta el valor para --${name}`);
      out.flags[name] = value;
      continue;
    }
    throw new Error(`opcion desconocida: ${token}`);
  }
  return out;
}

// --- install ---------------------------------------------------------------

function resolveInstallDir() {
  return HERE;
}

function readExistingConfig() {
  try {
    const loaded = loadConfig();
    return loaded.source === "file" ? loaded.config : null;
  } catch {
    return null;
  }
}

async function choosePort({ existing, requested, host, quiet }) {
  const start = requested ?? existing?.port ?? BASE_PORT;
  const found = await findFreePort({ start, host });
  if (!quiet && found.reused) {
    say(info(`puerto ${found.port} ya servido por esta instalacion: se reutiliza`));
  } else if (!quiet && found.port !== BASE_PORT) {
    say(info(`puerto ${BASE_PORT} ocupado por otro programa; se usa ${found.port}`));
  }
  return found;
}

async function resolveApiKey({ flags, config, modelsFile, quiet }) {
  if (isRealKey(flags["api-key"])) return { apiKey: flags["api-key"].trim(), origin: "--api-key" };
  if (isRealKey(config.apiKey)) return { apiKey: config.apiKey.trim(), origin: "config.json" };

  const hint = pickerKeyHint(readPickerGroups(modelsFile), { group: config.group, vendor: config.vendor });
  if (hint) return hint;

  if (flags.yes || flags.y || !process.stdin.isTTY) {
    return { apiKey: null, origin: null };
  }

  if (!quiet) {
    say("");
    say(`  El JSON del picker todavia no tiene un apiKey utilizable (solo guarda`);
    say(`  referencias a SecretStorage). Se puede pegar uno ahora, o dejarlo`);
    say(`  vacio y configurarlo luego desde VS Code.`);
    say("");
  }
  const typed = await promptApiKey();
  return typed ? { apiKey: typed, origin: "respuesta manual" } : { apiKey: null, origin: null };
}

async function stopOwnInstallation({ config, quiet }) {
  const stopped = [];

  if (IS_WINDOWS) {
    const state = taskState(config.taskName);
    if (state) {
      runPowerShellScript(
        [
          "$ErrorActionPreference = 'SilentlyContinue'",
          `Stop-ScheduledTask -TaskName ${psLiteral(config.taskName)}`
        ].join("\r\n"),
        { timeout: 60_000 }
      );
      if (!quiet) stopped.push(`tarea ${config.taskName}`);
    }
  }

  // Margen para que el arbol de la tarea muera solo.
  for (let i = 0; i < 15; i += 1) {
    if (!(await probeHealth(config.port, config.host))) break;
    await sleep(400);
  }

  const leftovers = findOurProcesses({ installDir: resolveInstallDir() });
  if (leftovers.length) {
    const { killed, survived } = killProcesses(leftovers.map((entry) => entry.pid));
    if (killed.length) stopped.push(`${killed.length} proceso(s) nuestro(s)`);
    if (survived.length) {
      throw new Error(`no se pudieron detener los procesos: ${survived.join(", ")}`);
    }
  }

  const lock = path.join(resolveInstallDir(), "supervisor.lock");
  try {
    fs.rmSync(lock, { force: true });
  } catch {
    /* el lock lo recrea el supervisor */
  }

  return stopped;
}

async function runSync(config, { quiet, retries = 3 } = {}) {
  const args = [SYNC, "--quiet"];
  let last = { ok: false, status: -1, stdout: "", stderr: "" };

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    // En un arranque limpio el catalogo aun no esta en cache: el primer /v1/models
    // puede tardar o fallar, asi que se reintenta antes de dar el sync por perdido.
    await waitForHealth(config.port, config.host, { timeoutMs: 20_000 });

    const res = spawnSync(process.execPath, args, {
      cwd: HERE,
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
      env: { ...process.env, OPENCODE_GO_PROXY_HOME: configDir() }
    });
    last = { ok: res.status === 0, status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };

    if (!quiet) {
      const out = `${last.stdout}${last.stderr}`.trim();
      if (out) say(paint("dim", out));
    }
    if (last.ok) return { ...last, attempts: attempt };

    if (attempt < retries) {
      if (!quiet) say(info(`reintentando sincronizacion (${attempt}/${retries - 1})`));
      await sleep(2000);
    }
  }
  return { ...last, attempts: retries };
}

async function cmdInstall(flags) {
  const quiet = Boolean(flags.quiet);
  const dryRun = Boolean(flags["dry-run"]);

  step("Verificando Node");
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 18) {
    say(fail(`Node ${process.versions.node} es demasiado antiguo`));
    say(info("Instala Node 18 o superior: https://nodejs.org"));
    return EXIT.ENV;
  }
  say(ok(`Node ${process.versions.node}`));

  step("Detectando el JSON del picker");
  const existing = readExistingConfig();
  const detected = detectModelsFile();
  const modelsFile = flags["models-file"] || existing?.modelsFile || detected.file;

  if (flags["models-file"]) {
    say(ok(`ruta indicada: ${modelsFile}`));
  } else if (detected.detected) {
    say(ok(`${detected.label}: ${modelsFile}`));
  } else {
    say(warn(`no se encontro ningun chatLanguageModels.json de VS Code`));
    for (const candidate of listModelsFileCandidates()) {
      say(paint("dim", `      ${candidate.label}: ${candidate.file}`));
    }
    say(info(`se usara ${modelsFile} (VS Code lo crea al configurar el endpoint)`));
  }

  step("Eligiendo puerto");
  const host = existing?.host || DEFAULT_CONFIG.host;
  let chosen;
  try {
    chosen = await choosePort({ existing, requested: flags.port ? Number(flags.port) : null, host, quiet });
  } catch (err) {
    say(fail(err.message));
    return EXIT.FAIL;
  }
  say(ok(`puerto ${chosen.port} (${chosen.state === "ours" ? "ya servido por esta instalacion" : "libre"})`));

  step("Resolviendo el apiKey");
  const base = normalizeConfig({
    ...(existing || {}),
    port: chosen.port,
    host,
    group: flags.group || existing?.group || DEFAULT_CONFIG.group,
    vendor: flags.vendor || existing?.vendor || DEFAULT_CONFIG.vendor,
    modelsFile,
    installDir: resolveInstallDir(),
    logDir: existing?.logDir || defaultLogDir()
  });

  const key = await resolveApiKey({ flags, config: base, modelsFile, quiet });
  if (key.apiKey) {
    say(ok(`apiKey obtenido de ${key.origin}`));
  } else {
    say(warn("sin apiKey: el endpoint funcionara con el que configures en VS Code"));
    say(info("`ocgp sync` necesitara uno; vuelve a ejecutar `ocgp install --api-key ...` cuando lo tengas"));
  }

  const config = normalizeConfig({ ...base, apiKey: key.apiKey });
  if (config.group === PROTECTED_GROUP) {
    say(fail(`el grupo no puede llamarse "${PROTECTED_GROUP}": ese grupo es intocable`));
    return EXIT.USAGE;
  }

  if (dryRun) {
    step("dry-run: no se escribe nada");
    say(info(`config.json -> ${configPath()}`));
    say(paint("dim", JSON.stringify(config, null, 2)));
    return EXIT.OK;
  }

  step("Escribiendo configuracion");
  writeConfig(config);
  say(ok(`${configPath()}`));

  step("Deteniendo la instalacion anterior");
  try {
    const stopped = await stopOwnInstallation({ config, quiet });
    say(stopped.length ? ok(`detenido: ${stopped.join(", ")}`) : ok("no habia nada que detener"));
  } catch (err) {
    say(fail(err.message));
    return EXIT.FAIL;
  }

  if (flags["no-autostart"]) {
    step("Arranque automatico");
    say(info("omitido (--no-autostart)"));
  } else if (!IS_WINDOWS) {
    step("Arranque automatico");
    say(warn(`no soportado en ${process.platform}: arranca con \`ocgp start\` o systemd`));
  } else {
    step("Registrando tareas programadas");
    const res = runPowerShell("install", config);
    if (!res.ok) {
      say(fail(`install-autostart.ps1 salio con codigo ${res.status}`));
      if (res.stderr) say(paint("dim", res.stderr.trim()));
      return EXIT.FAIL;
    }
    say(ok(`tarea "${config.taskName}" (arranque + auto-recuperacion)`));
    say(ok(`tarea "${config.syncTaskName}" (sincronizacion cada ${config.syncIntervalHours} h)`));
  }

  // El proxy tiene que estar arriba ANTES de sincronizar: el catalogo de
  // modelos lo sirve el mismo. Al reves, en un arranque limpio el sync siempre
  // falla con "fetch failed" porque todavia no hay nada escuchando en el puerto.
  let proxyUp = false;
  if (flags["no-start"]) {
    step("Arranque del proxy");
    say(info("omitido (--no-start)"));
  } else {
    step("Arrancando el proxy");
    const started = await startProxy(config, quiet);
    if (!started.ok) {
      say(fail(started.message));
      return EXIT.FAIL;
    }
    say(ok(`escuchando en http://${config.host}:${config.port}`));
    proxyUp = true;
  }

  step("Sincronizando el grupo del picker");
  if (!proxyUp) {
    say(info("omitido: el proxy no esta corriendo; ejecuta `ocgp sync` cuando arranque"));
  } else {
    const sync = await runSync(config, { quiet: false });
    if (sync.ok) {
      say(ok(`grupo "${config.group}" actualizado en ${modelsFile}`));
    } else {
      say(warn(`la sincronizacion fallo (codigo ${sync.status})`));
      const detail = `${sync.stdout}${sync.stderr}`.split("\n").find((line) => line.trim());
      if (detail) say(paint("dim", `      ${detail.trim()}`));
      say(info("reintenta con `ocgp sync` cuando el apiKey este disponible"));
    }
  }

  printChecklist(config, modelsFile);
  return EXIT.OK;
}

async function startProxy(config, quiet) {
  // Si hay tarea programada se arranca POR LA TAREA: asi el proceso queda dentro
  // del arbol que supervisa Task Scheduler y no se crea un supervisor suelto que
  // despues pelee con el arranque automatico.
  const viaTask = IS_WINDOWS && Boolean(taskState(config.taskName));
  if (viaTask) {
    runPowerShell("start", config);
  } else {
    const child = spawn(process.execPath, [SUPERVISOR, "--quiet"], {
      cwd: HERE,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        OPENCODE_GO_PROXY_HOME: configDir(),
        PORT: String(config.port),
        PROXY_PORT: String(config.port),
        PROXY_BIND: config.host
      }
    });
    child.unref();
    if (!quiet) say(info("arrancado sin tarea programada (proceso suelto)"));
  }

  const health = await waitForHealth(config.port, config.host);
  if (!health) {
    return {
      ok: false,
      message: `el proxy no respondio en ${config.host}:${config.port}. Revisa los logs en ${config.logDir || defaultLogDir()}`
    };
  }
  return { ok: true, health, viaTask };
}

function printChecklist(config, modelsFile) {
  const url = `http://${config.host}:${config.port}/v1`;
  say("");
  say(paint("bold", "Listo. Queda un paso manual (una sola vez):"));
  say("");
  say(`  1. En VS Code abre Copilot Chat y elige un modelo del grupo`);
  say(`     ${paint("bold", `"${config.group}"`)}. Si no aparece, recarga la ventana.`);
  say(`  2. Si te pide el apiKey, pegalo ahi.`);
  say("");
  say(`  URL del endpoint : ${paint("cyan", url)}`);
  say(`  JSON del picker  : ${modelsFile}`);
  say(`  Configuracion    : ${configPath()}`);
  say(`  Logs             : ${config.logDir || defaultLogDir()}`);
  say("");
  say(`  El grupo ${paint("bold", `"${PROTECTED_GROUP}"`)} no se toca.`);
  say(`  Comprueba el estado cuando quieras con: ${paint("cyan", "ocgp doctor")}`);
  say("");
}

// --- otros comandos --------------------------------------------------------

async function cmdStatus(flags) {
  const config = withEnv(normalizeConfig(readExistingConfig() || DEFAULT_CONFIG));
  const health = await probeHealth(config.port, config.host);
  const task = taskState(config.taskName);
  const state = await probePort(config.port, { host: config.host });

  if (flags.json) {
    say(JSON.stringify({ config, health, task, port: state }, null, 2));
    return EXIT.OK;
  }

  say(paint("bold", "opencode-go-proxy"));
  say(`  puerto   : ${config.port} (${state})`);
  say(`  endpoint : http://${config.host}:${config.port}/v1`);
  say(`  proxy    : ${health ? paint("green", `arriba, uptime ${health.uptime_s}s`) : paint("red", "caido")}`);
  say(`  tarea    : ${task ? `${task.state} (resultado ${task.lastResult})` : paint("yellow", "no registrada")}`);
  say(`  config   : ${configPath()}`);
  return EXIT.OK;
}

async function cmdPort(flags) {
  const config = normalizeConfig(readExistingConfig() || DEFAULT_CONFIG);
  const port = flags.port ? Number(flags.port) : config.port;
  const state = await probePort(port, { host: config.host });
  const found = await findFreePort({ start: port, host: config.host });
  say(`puerto ${port}: ${state}`);
  say(`elegido : ${found.port} (${found.state}${found.reused ? ", reutilizado" : ""})`);
  return EXIT.OK;
}

async function cmdSync(flags) {
  const config = normalizeConfig(readExistingConfig() || DEFAULT_CONFIG);
  const args = [SYNC];
  if (flags.check) args.push("--check");
  if (flags.quiet) args.push("--quiet");
  const res = spawnSync(process.execPath, args, {
    cwd: HERE,
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, OPENCODE_GO_PROXY_HOME: configDir() }
  });
  return res.status ?? EXIT.FAIL;
}

async function cmdTaskAction(action, flags) {
  const config = normalizeConfig(readExistingConfig() || DEFAULT_CONFIG);
  if (!IS_WINDOWS) {
    say(warn(`${action} no esta implementado para ${process.platform}`));
    return EXIT.ENV;
  }

  // Parar solo la tarea deja vivos al supervisor y al proxy: la tarea lanza un
  // wscript que retorna enseguida, asi que matar la tarea no mata el arbol. Por
  // eso stop y restart pasan por stopOwnInstallation, que ademas barre los
  // procesos nuestros por PID explicito.
  if (action === "stop" || action === "restart") {
    try {
      const stopped = await stopOwnInstallation({ config, quiet: Boolean(flags.quiet) });
      if (stopped.length) say(ok(`detenido: ${stopped.join(", ")}`));
      else say(info("no habia nada corriendo"));
    } catch (err) {
      say(fail(err.message));
      return EXIT.FAIL;
    }
    if (action === "stop") return EXIT.OK;
  }

  const res = runPowerShell(action, config);
  if (!res.ok) {
    say(fail(`${action} fallo (codigo ${res.status})`));
    if (res.stderr) say(paint("dim", res.stderr.trim()));
    return EXIT.FAIL;
  }
  if (res.stdout.trim()) say(res.stdout.trim());
  if (action !== "stop") {
    const health = await waitForHealth(config.port, config.host);
    say(health ? ok(`proxy arriba en puerto ${config.port}`) : warn("el proxy todavia no responde"));
  }
  return EXIT.OK;
}

async function cmdUninstall(flags) {
  const config = normalizeConfig(readExistingConfig() || DEFAULT_CONFIG);
  step("Deteniendo y quitando tareas");
  const res = runPowerShell("uninstall", config);
  if (!res.ok && IS_WINDOWS) {
    say(warn(`install-autostart.ps1 salio con ${res.status}`));
  }
  try {
    await stopOwnInstallation({ config, quiet: Boolean(flags.quiet) });
    say(ok("procesos detenidos"));
  } catch (err) {
    say(warn(err.message));
  }

  if (flags.force) {
    try {
      fs.rmSync(configDir(), { recursive: true, force: true });
      say(ok(`eliminado ${configDir()}`));
    } catch (err) {
      say(warn(`no se pudo borrar ${configDir()}: ${err.message}`));
    }
  } else {
    say(info(`se conserva ${configDir()} (usa --force para borrarla)`));
  }
  say("");
  say(`El grupo "${config.group}" sigue en el picker; borralo desde VS Code si quieres.`);
  say(`El grupo "${PROTECTED_GROUP}" nunca se toca.`);
  return EXIT.OK;
}

export async function cmdDoctor(flags) {
  const problems = [];
  const config = withEnv(normalizeConfig(readExistingConfig() || DEFAULT_CONFIG));

  say(paint("bold", "Diagnostico"));
  say("");

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 18) {
    say(ok(`Node ${process.versions.node}`));
  } else {
    say(fail(`Node ${process.versions.node} < 18`));
    problems.push("Actualiza Node a 18 o superior (https://nodejs.org) y vuelve a ejecutar `ocgp install`.");
  }

  const source = loadConfig().source;
  if (source === "file") {
    say(ok(`config.json en ${configPath()}`));
  } else if (source === "defaults") {
    say(warn(`no hay config.json (${configPath()})`));
    problems.push("Ejecuta `ocgp install` para crear la configuracion de esta maquina.");
  } else {
    say(fail(`config.json corrupto (${configPath()})`));
    problems.push("Borra el archivo y ejecuta `ocgp install` de nuevo para regenerarlo.");
  }

  const health = await probeHealth(config.port, config.host);
  const portState = await probePort(config.port, { host: config.host });
  if (health) {
    say(ok(`proxy arriba en ${config.host}:${config.port} (uptime ${health.uptime_s}s)`));
    if (health.consecutive_network_errors > 0) {
      say(warn(`${health.consecutive_network_errors} error(es) de red consecutivos`));
      problems.push("Si persiste, reinicia con `ocgp restart` (el agente se reconstruye solo al cambiar de red).");
    }
  } else if (portState === "taken") {
    say(fail(`puerto ${config.port} ocupado por otro programa`));
    problems.push(`Ejecuta \`ocgp port\` para ver uno libre y \`ocgp install --port <n>\` para moverlo.`);
  } else {
    say(fail(`proxy caido en ${config.host}:${config.port}`));
    problems.push("Arrancalo con `ocgp start`; si no levanta, revisa los logs en " + (config.logDir || defaultLogDir()));
  }

  if (IS_WINDOWS) {
    const task = taskState(config.taskName);
    const processes = findOurProcesses({ installDir: resolveInstallDir() });

    // "Ready" NO es un fallo: la tarea es un disparador que relanza el proxy cada
    // minuto, asi que en regimen normal esta Ready con el hijo vivo. Lo que hay
    // que detectar es Ready SIN procesos, que es el arbol huerfano que nunca se
    // recupera.
    if (!task) {
      say(warn(`tarea "${config.taskName}" no registrada`));
      problems.push("Ejecuta `ocgp install` para registrar el arranque automatico.");
    } else if (processes.length > 0) {
      const estado = task.state === "Running" ? "en ejecucion" : `${task.state}, auto-recuperacion activa`;
      say(ok(`tarea "${config.taskName}" ${estado} (resultado ${task.lastResult})`));
    } else {
      say(fail(`tarea "${config.taskName}" ${task.state} pero SIN procesos: el proxy no se esta recuperando`));
      problems.push("Ejecuta `ocgp restart` para relanzar el arbol; si vuelve a pasar, `ocgp install` para re-registrar las tareas.");
    }

    const syncTask = taskState(config.syncTaskName);
    if (!syncTask) {
      say(warn(`tarea "${config.syncTaskName}" no registrada`));
      problems.push("Ejecuta `ocgp install` para programar la sincronizacion periodica.");
    } else if (syncTask.lastResult === 0) {
      say(ok(`tarea "${config.syncTaskName}" OK (ultima ${syncTask.lastRun})`));
    } else if (syncTask.lastResult === 267011) {
      // 0x41303 = SCHED_S_TASK_HAS_NOT_RUN: programada y esperando su primera vez.
      say(ok(`tarea "${config.syncTaskName}" programada (aun sin ejecutar; proxima ${syncTask.nextRun})`));
    } else {
      say(warn(`tarea "${config.syncTaskName}" resultado ${syncTask.lastResult}`));
      problems.push("Revisa el apiKey con `ocgp install --api-key ...` y luego `ocgp sync`.");
    }
  }

  const candidates = listModelsFileCandidates();
  const found = candidates.find((candidate) => fs.existsSync(candidate.file));
  if (!found) {
    say(warn("no se encontro ningun chatLanguageModels.json"));
    problems.push("Abre VS Code y configura el endpoint una vez; luego `ocgp sync`.");
  } else if (config.modelsFile && path.resolve(config.modelsFile) !== path.resolve(found.file)) {
    say(warn(`config apunta a ${config.modelsFile} pero VS Code usa ${found.file}`));
    problems.push(`Vuelve a ejecutar \`ocgp install\` para corregir la ruta.`);
  } else {
    say(ok(`${found.label}: ${found.file}`));

    const groups = readPickerGroups(found.file);
    const own = groups.find((entry) => entry && entry.name === config.group && entry.vendor === config.vendor);
    const protectedGroup = groups.find((entry) => entry && entry.name === PROTECTED_GROUP);

    if (own) {
      const count = Array.isArray(own.models) ? own.models.length : 0;
      say(ok(`grupo "${config.group}": ${count} modelo(s)`));
      const stale = (own.models || []).filter(
        (model) => typeof model?.url === "string" && !model.url.includes(`:${config.port}/`)
      );
      if (stale.length) {
        say(warn(`${stale.length} modelo(s) apuntan a otro puerto`));
        problems.push("Ejecuta `ocgp sync` para reescribir las URLs con el puerto actual.");
      }
      if (count === 0) problems.push("Ejecuta `ocgp sync` para poblar el grupo desde el catalogo.");
    } else {
      say(warn(`grupo "${config.group}" ausente en el picker`));
      problems.push("Ejecuta `ocgp sync` para crearlo (con el proxy arriba).");
    }

    if (protectedGroup) say(info(`grupo "${PROTECTED_GROUP}" presente (intacto, no se modifica)`));
  }

  const orphans = findOurProcesses({ installDir: resolveInstallDir() });
  if (orphans.length) {
    say(info(`${orphans.length} proceso(s) nuestro(s) activos: ${orphans.map((entry) => entry.pid).join(", ")}`));
  }

  say("");
  if (problems.length === 0) {
    say(ok(paint("bold", "Sin problemas detectados.")));
    return EXIT.OK;
  }

  say(paint("bold", `Pendientes (${problems.length}):`));
  for (const problem of problems) say(`  - ${problem}`);
  return flags.check ? EXIT.FAIL : EXIT.OK;
}

// --- main ------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (err) {
    say(fail(err.message));
    say("");
    say(HELP);
    return EXIT.USAGE;
  }

  const command = parsed._[0] || "status";
  const flags = parsed.flags;

  if (flags.help || flags.h) {
    say(HELP);
    return EXIT.OK;
  }

  switch (command) {
    case "install":
      return cmdInstall(flags);
    case "uninstall":
      return cmdUninstall(flags);
    case "start":
      return cmdTaskAction("start", flags);
    case "stop":
      return cmdTaskAction("stop", flags);
    case "restart":
      return cmdTaskAction("restart", flags);
    case "status":
      return cmdStatus(flags);
    case "doctor":
      return cmdDoctor(flags);
    case "sync":
      return cmdSync(flags);
    case "port":
      return cmdPort(flags);
    case "help":
      say(HELP);
      return EXIT.OK;
    default:
      say(fail(`comando desconocido: ${command}`));
      say("");
      say(HELP);
      return EXIT.USAGE;
  }
}

const invokedDirectly = isMainModule(import.meta.url);

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code ?? EXIT.OK))
    .catch((err) => {
      say(fail(err?.message || String(err)));
      process.exit(EXIT.FAIL);
    });
}
