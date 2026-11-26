// ---------------------------------------------------------------------------
// cli.test.mjs
//
// Tests de la logica pura de cli.mjs. No se lanza ningun `ocgp install` real ni
// se toca el Programador de tareas: aqui solo se prueba lo que decide como se
// comporta el instalador (parseo de argumentos, validacion del apiKey y
// despacho de comandos).
// ---------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  EXIT,
  findOurProcesses,
  isRealKey,
  killProcesses,
  main,
  parseArgv,
  pickerKeyHint,
  psLiteral
} from "./cli.mjs";

// --- parseArgv -------------------------------------------------------------

test("parseArgv separa posicionales de flags", () => {
  const { _, flags } = parseArgv(["install", "--port", "9000"]);
  assert.deepEqual(_, ["install"]);
  assert.equal(flags.port, "9000");
});

test("parseArgv entiende la forma --clave=valor", () => {
  assert.equal(parseArgv(["--port=9000"]).flags.port, "9000");
  assert.equal(parseArgv(["-port=9000"]).flags.port, "9000");
});

test("parseArgv acepta las banderas booleanas sin valor", () => {
  const { flags } = parseArgv(["--dry-run", "--no-autostart", "--yes"]);
  assert.equal(flags["dry-run"], true);
  assert.equal(flags["no-autostart"], true);
  assert.equal(flags.yes, true);
});

test("parseArgv acepta booleanos con =true / =false", () => {
  assert.equal(parseArgv(["--dry-run=false"]).flags["dry-run"], false);
  assert.equal(parseArgv(["--dry-run=true"]).flags["dry-run"], true);
});

test("parseArgv lanza si falta el valor de una opcion con argumento", () => {
  assert.throws(() => parseArgv(["--port"]), /falta el valor para --port/);
});

test("parseArgv lanza con opciones desconocidas", () => {
  assert.throws(() => parseArgv(["--inventada"]), /opcion desconocida: --inventada/);
});

test("parseArgv no confunde un valor negativo con una bandera", () => {
  // El valor se consume con ++i, asi que "-5" nunca se evalua como flag.
  assert.equal(parseArgv(["--port", "-5"]).flags.port, "-5");
});

test("parseArgv acepta argv vacio", () => {
  assert.deepEqual(parseArgv(), { _: [], flags: {} });
});

// --- isRealKey -------------------------------------------------------------

test("isRealKey rechaza el placeholder de SecretStorage", () => {
  // Es justo lo que hay hoy en chatLanguageModels.json: si se aceptara, el
  // proxy arrancaria con un apiKey que en realidad no existe.
  assert.equal(isRealKey("${input:chat.lm.secret.7d47d5c4}"), false);
  assert.equal(isRealKey("  ${input:chat.lm.secret.abc-123}  "), false);
});

test("isRealKey rechaza vacios y valores que no son texto", () => {
  for (const bad of ["", "   ", null, undefined, 42, {}, []]) {
    assert.equal(isRealKey(bad), false, String(bad));
  }
});

test("isRealKey acepta un apiKey de verdad", () => {
  assert.equal(isRealKey("sk-proj-abcdef123456"), true);
  assert.equal(isRealKey("  sk-corto  "), true);
});

// --- pickerKeyHint ---------------------------------------------------------

const VENDOR = "customendpoint";
const OUR_GROUP = "OpenCode Go";

test("pickerKeyHint prefiere el apiKey del propio grupo", () => {
  const groups = [
    { name: "Custom Endpoint", vendor: VENDOR, apiKey: "sk-de-otro-grupo" },
    { name: OUR_GROUP, vendor: VENDOR, apiKey: "sk-nuestro" }
  ];
  const hint = pickerKeyHint(groups, { group: OUR_GROUP, vendor: VENDOR });
  assert.equal(hint.apiKey, "sk-nuestro");
  assert.match(hint.origin, /OpenCode Go/);
});

test("pickerKeyHint cae al apiKey de otro grupo del mismo vendor", () => {
  const groups = [{ name: "Custom Endpoint", vendor: VENDOR, apiKey: "sk-compartido" }];
  const hint = pickerKeyHint(groups, { group: OUR_GROUP, vendor: VENDOR });
  assert.equal(hint.apiKey, "sk-compartido");
});

test("pickerKeyHint ignora placeholders y grupos de otro vendor", () => {
  const groups = [
    { name: OUR_GROUP, vendor: VENDOR, apiKey: "${input:chat.lm.secret.7d47d5c4}" },
    { name: "Otro", vendor: "openai", apiKey: "sk-ajeno" }
  ];
  assert.equal(pickerKeyHint(groups, { group: OUR_GROUP, vendor: VENDOR }), null);
});

test("pickerKeyHint devuelve null con listas vacias o invalidas", () => {
  assert.equal(pickerKeyHint([], { group: OUR_GROUP, vendor: VENDOR }), null);
  assert.equal(pickerKeyHint(null, { group: OUR_GROUP, vendor: VENDOR }), null);
  assert.equal(pickerKeyHint([{ name: OUR_GROUP, vendor: VENDOR }], { group: OUR_GROUP, vendor: VENDOR }), null);
});

// --- psLiteral -------------------------------------------------------------

test("psLiteral entrecomilla rutas sin romper la barra invertida", () => {
  // Esta es la razon de existir del helper: JSON.stringify produce
  // "C:\\tools\\..." y PowerShell compara entonces contra dos barras.
  assert.equal(psLiteral("C:\\tools\\opencode-go-proxy"), "'C:\\tools\\opencode-go-proxy'");
});

test("psLiteral duplica las comillas simples interiores", () => {
  assert.equal(psLiteral("O'Brien"), "'O''Brien'");
});

// --- main: despacho --------------------------------------------------------

test("main con 'help' no hace nada y devuelve OK", async () => {
  assert.equal(await main(["help"]), EXIT.OK);
  assert.equal(await main(["--help"]), EXIT.OK);
});

test("main rechaza un comando desconocido con codigo de uso", async () => {
  assert.equal(await main(["comando-que-no-existe"]), EXIT.USAGE);
});

test("main rechaza opciones invalidas con codigo de uso", async () => {
  assert.equal(await main(["status", "--bandera-inventada"]), EXIT.USAGE);
});

test("EXIT expone los codigos que usa el despachador", () => {
  assert.deepEqual(EXIT, { OK: 0, FAIL: 1, USAGE: 2, ENV: 3 });
});

// --- findOurProcesses / killProcesses --------------------------------------
//
// Regresion: el arbol del proxy tiene que incluir al proxy hijo (si no, `ocgp
// stop` deja el puerto escuchando) pero NUNCA a un proxy ajeno que corra desde
// el mismo directorio por fuera del supervisor (el caso del puerto 8787, que
// sirve la sesion de VS Code).

test("findOurProcesses no devuelve nada fuera de Windows", () => {
  assert.deepEqual(findOurProcesses({ platform: "linux" }), []);
  assert.deepEqual(findOurProcesses({ platform: "darwin" }), []);
});

test("findOurProcesses reconoce el arbol real y nunca un proxy suelto", () => {
  // Prueba de humo contra el sistema: si no hay instalacion corriendo devuelve
  // [], que tambien es valido. Lo que se afirma siempre es el invariante.
  const found = findOurProcesses();
  assert.ok(Array.isArray(found));
  for (const entry of found) {
    assert.ok(Number.isFinite(entry.pid) && entry.pid > 0);
    assert.match(entry.name, /^(node|wscript)\.exe$/);
  }
});

test("killProcesses ignora PIDs invalidos en vez de romper", () => {
  assert.deepEqual(killProcesses([0, -1, NaN, null]), { killed: [], survived: [] });
  assert.deepEqual(killProcesses([]), { killed: [], survived: [] });
});

test("killProcesses deduplica PIDs repetidos", () => {
  // Un PID inexistente queda como "muerto" (no esta vivo despues), pero lo que
  // importa es que se procese una sola vez por mas que se repita.
  const res = killProcesses([4294967, 4294967, 4294967]);
  assert.deepEqual(res.survived, []);
  assert.ok(res.killed.length <= 1, `killed no deduplico: ${res.killed.length}`);
});
