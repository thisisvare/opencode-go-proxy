import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  mapModel,
  mapCatalog,
  pickApiKind,
  detectVision,
  buildGroup,
  upsertGroup,
  resolveApiKey,
  readGroups,
  writeGroupsAtomic,
  parseArgs,
  syncOnce,
  selectModels
} from "./sync-models.mjs";

// --- fixtures --------------------------------------------------------------

const SECRET = "${input:chat.lm.secret.7d47d5c4}";

function chatModel(id, overrides = {}) {
  return {
    id,
    object: "model",
    name: overrides.displayName || id,
    type: "chat",
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      tools: { supported: true },
      reasoning: { supported: true, effort: ["low", "high"] }
    },
    limit: { context: 1000000, output: 131072 },
    api: { "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" } },
    recommended_api: "chat-completions",
    ...overrides
  };
}

function catalog(models) {
  return { object: "list", data: models };
}

function baseGroups() {
  return [
    {
      name: "Copilot",
      vendor: "copilot",
      settings: { "gpt-5.4": { reasoningEffort: "low" } }
    },
    {
      name: "Custom Endpoint",
      vendor: "customendpoint",
      apiKey: SECRET,
      apiType: "chat-completions",
      models: [
        {
          id: "glm-5.3",
          name: "GLM-5.3 (Go)",
          url: "http://127.0.0.1:8787/v1/chat/completions",
          toolCalling: true,
          vision: false,
          maxInputTokens: 128000,
          maxOutputTokens: 16000
        }
      ]
    }
  ];
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sync-models-"));
}

function writeJson(dir, groups) {
  const file = path.join(dir, "chatLanguageModels.json");
  fs.writeFileSync(file, JSON.stringify(groups, null, "\t"), "utf8");
  return file;
}

function baseConfig(file, overrides = {}) {
  return {
    ...parseArgs([]),
    file,
    quiet: true,
    models: null,
    ...overrides
  };
}

// --- pickApiKind / vision --------------------------------------------------

test("pickApiKind prefiere recommended_api y cae en la preferencia", () => {
  assert.equal(pickApiKind(chatModel("a")), "chat-completions");
  assert.equal(
    pickApiKind(chatModel("b", { recommended_api: "messages", api: { messages: { base_url: "x" } } })),
    "messages"
  );
  assert.equal(
    pickApiKind(
      chatModel("c", {
        recommended_api: "interactions",
        api: { "chat-completions": { base_url: "y" }, interactions: { base_url: "z" } }
      })
    ),
    "chat-completions"
  );
  assert.equal(pickApiKind(chatModel("d", { api: { interactions: { base_url: "z" } } })), null);
});

test("detectVision mira modalities.input", () => {
  assert.equal(detectVision(chatModel("a")), false);
  assert.equal(detectVision(chatModel("b", { modalities: { input: ["text", "image/png"] } })), true);
  assert.equal(detectVision(chatModel("c", { modalities: { input: ["text", "image"] } })), true);
  assert.equal(detectVision({}), false);
});

test("mapModel genera url por modelo, contexto y effort", () => {
  const entry = mapModel(
    chatModel("deepseek-v4.1-flash", {
      displayName: "DeepSeek V4.1 Flash 1017",
      modalities: { input: ["text", "image/png"] }
    }),
    { baseUrl: "http://127.0.0.1:8788" }
  );

  assert.equal(entry.id, "deepseek-v4.1-flash");
  assert.equal(entry.name, "DeepSeek V4.1 Flash 1017");
  assert.equal(entry.url, "http://127.0.0.1:8788/v1/chat/completions");
  assert.equal(entry.apiType, "chat-completions");
  assert.equal(entry.toolCalling, true);
  assert.equal(entry.vision, true);
  assert.equal(entry.thinking, true);
  assert.equal(entry.contextWindow, 1000000);
  assert.equal(entry.maxOutputTokens, 131072);
  assert.deepEqual(entry.supportsReasoningEffort, ["low", "high"]);
  assert.equal(entry.reasoningEffortFormat, "chat-completions");
  assert.equal("maxInputTokens" in entry, false, "sin maxInputTokens: lo deriva el picker");
});

test("mapModel respeta el tope de maxOutputTokens y no invierte el contexto", () => {
  const entry = mapModel(
    chatModel("kimi-k3.1-pro", { limit: { context: 1048576, output: 1048576 } }),
    { baseUrl: "http://127.0.0.1:8788", maxOutputTokens: 131072, minInputTokens: 16384 }
  );
  assert.equal(entry.contextWindow, 1048576);
  assert.ok(entry.maxOutputTokens <= 131072);
  assert.ok(entry.contextWindow - entry.maxOutputTokens >= 16384);
});

test("mapModel omite supportsReasoningEffort cuando no hay effort", () => {
  const entry = mapModel(
    chatModel("glm-5.3", { capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: [] } } })
  );
  assert.equal("supportsReasoningEffort" in entry, false);
  assert.equal(entry.thinking, true);
});

test("mapModel usa la ruta correcta por apiType", () => {
  const responses = mapModel(
    chatModel("grok-4.7", {
      recommended_api: "responses",
      api: { responses: { base_url: "https://opencode.ai/inference/go/openai/v1" } }
    })
  );
  assert.equal(responses.url, "http://127.0.0.1:8788/v1/responses");
  assert.equal(responses.apiType, "responses");

  const messages = mapModel(
    chatModel("qwen3.8-max", {
      recommended_api: "messages",
      api: { messages: { base_url: "https://opencode.ai/inference/go/anthropic/v1" } }
    })
  );
  assert.equal(messages.url, "http://127.0.0.1:8788/v1/messages");
  assert.equal(messages.apiType, "messages");
  assert.equal(messages.reasoningEffortFormat, "messages");
});

// --- mapCatalog ------------------------------------------------------------

test("mapCatalog filtra modelos no-chat y sin API, y ordena por id", () => {
  const { models, skipped } = mapCatalog(
    catalog([
      chatModel("zeta"),
      chatModel("alpha"),
      chatModel("emb", { type: "embedding" }),
      chatModel("inter", { api: { interactions: { base_url: "z" } }, recommended_api: "interactions" }),
      { name: "sin id", type: "chat" }
    ])
  );

  assert.deepEqual(
    models.map((m) => m.id),
    ["alpha", "zeta"]
  );
  assert.equal(skipped.length, 3);
  assert.ok(skipped.some((s) => s.id === "emb" && s.reason.includes("embedding")));
  assert.ok(skipped.some((s) => s.id === "inter"));
});

test("selectModels aplica allowlist y limite", () => {
  const models = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(
    selectModels(models, { models: ["c", "a"], limit: 0 }).map((m) => m.id),
    ["a", "c"]
  );
  assert.deepEqual(
    selectModels(models, { models: null, limit: 2 }).map((m) => m.id),
    ["a", "b"]
  );
});

// --- grupos ----------------------------------------------------------------

test("upsertGroup crea un grupo nuevo sin tocar los existentes", () => {
  const original = baseGroups();
  const snapshot = JSON.parse(JSON.stringify(original));

  const group = buildGroup([{ id: "x" }], { apiKey: SECRET });
  const { groups, action } = upsertGroup(original, group);

  assert.equal(action, "created");
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[0], snapshot[0]);
  assert.deepEqual(groups[1], snapshot[1], "Custom Endpoint intacto");
  assert.equal(groups[2].name, "OpenCode Go");
  assert.equal(groups[2].vendor, "customendpoint");
});

test("upsertGroup reemplaza en sitio y es idempotente", () => {
  const groups = baseGroups();
  const group = buildGroup([{ id: "x" }], { apiKey: SECRET });

  const first = upsertGroup(groups, group);
  const second = upsertGroup(first.groups, group);

  assert.equal(first.action, "created");
  assert.equal(second.action, "unchanged");
  assert.equal(second.groups.length, 3);
  assert.deepEqual(second.groups[1], groups[1]);

  const changed = buildGroup([{ id: "x" }, { id: "y" }], { apiKey: SECRET });
  const third = upsertGroup(second.groups, changed);
  assert.equal(third.action, "updated");
  assert.equal(third.groups.length, 3);
  assert.equal(third.groups[2].models.length, 2);
});

test("upsertGroup no confunde grupos homonimos de otro vendor", () => {
  const groups = [{ name: "OpenCode Go", vendor: "otro", models: [] }];
  const group = buildGroup([{ id: "x" }], { apiKey: SECRET });
  const { groups: next, action } = upsertGroup(groups, group);
  assert.equal(action, "created");
  assert.equal(next.length, 2);
  assert.equal(next[0].vendor, "otro");
});

test("buildGroup exige apiKey", () => {
  assert.throws(() => buildGroup([], {}), /apiKey/);
});

test("resolveApiKey reutiliza el placeholder del grupo existente", () => {
  const groups = baseGroups();
  const own = resolveApiKey(groups, { groupName: "OpenCode Go", vendor: "customendpoint" });
  assert.equal(own.apiKey, SECRET);
  assert.match(own.origin, /Custom Endpoint/);

  const explicit = resolveApiKey(groups, { groupName: "OpenCode Go", vendor: "customendpoint", explicit: "sk-x" });
  assert.equal(explicit.apiKey, "sk-x");

  const none = resolveApiKey([{ name: "Copilot", vendor: "copilot" }], {
    groupName: "OpenCode Go",
    vendor: "customendpoint"
  });
  assert.equal(none.apiKey, null);
});

// --- E/S -------------------------------------------------------------------

test("readGroups tolera archivo ausente y rechaza JSON invalido", () => {
  const dir = tmpDir();
  const missing = path.join(dir, "nope.json");
  assert.deepEqual(readGroups(missing).groups, []);

  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{ nope", "utf8");
  assert.throws(() => readGroups(bad), /JSON invalido/);
});

test("writeGroupsAtomic conserva la indentacion con tabs y deja backup", () => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());

  const next = [...baseGroups(), buildGroup([{ id: "x" }], { apiKey: SECRET })];
  const { backup } = writeGroupsAtomic(file, next, { raw: fs.readFileSync(file, "utf8") });

  const written = fs.readFileSync(file, "utf8");
  assert.ok(written.includes('\t"name": "Custom Endpoint"'), "indentado con tabs");
  assert.ok(backup && fs.existsSync(backup), "deberia crear backup");
  assert.equal(JSON.parse(written).length, 3);
  assert.equal(fs.readFileSync(backup, "utf8").trim(), JSON.stringify(baseGroups(), null, "\t").trim());
});

test("writeGroupsAtomic no deja archivos .tmp", () => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());
  writeGroupsAtomic(file, baseGroups(), {});
  const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

// --- syncOnce --------------------------------------------------------------

function stubFetch(t, payload, status = 200) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Map([["x-proxy-cache", "hit"]]),
      text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload))
    };
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

test("syncOnce crea el grupo OpenCode Go y no toca Custom Endpoint", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());
  const before = fs.readFileSync(file, "utf8");

  const calls = stubFetch(t, catalog([chatModel("glm-5.3"), chatModel("kimi-k3.1-pro")]));
  const result = await syncOnce(baseConfig(file));

  assert.equal(result.action, "created");
  assert.equal(result.wrote, true);
  assert.equal(calls[0], "http://127.0.0.1:8788/v1/models", "pega al puerto 8788 por defecto");

  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.length, 3);
  assert.deepEqual(after[0], baseGroups()[0]);
  assert.deepEqual(after[1], baseGroups()[1], "Custom Endpoint byte-identico");

  const own = after[2];
  assert.equal(own.name, "OpenCode Go");
  assert.equal(own.vendor, "customendpoint");
  assert.equal(own.apiKey, SECRET, "reutiliza el placeholder existente");
  assert.equal(own.apiType, "chat-completions");
  assert.equal("url" in own, false, "sin url a nivel de grupo");
  assert.deepEqual(
    own.models.map((m) => m.id),
    ["glm-5.3", "kimi-k3.1-pro"]
  );
  own.models.forEach((m) => {
    assert.equal(m.url, "http://127.0.0.1:8788/v1/chat/completions");
  });

  const originalGroup = JSON.parse(before)[1];
  assert.deepEqual(after[1], originalGroup);
});

test("syncOnce es idempotente: la segunda corrida no escribe", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());
  stubFetch(t, catalog([chatModel("glm-5.3")]));

  const first = await syncOnce(baseConfig(file));
  const second = await syncOnce(baseConfig(file));

  assert.equal(first.action, "created");
  assert.equal(second.action, "unchanged");
  assert.equal(second.wrote, false);
});

test("syncOnce --dry-run no modifica el archivo", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());
  const before = fs.readFileSync(file, "utf8");
  stubFetch(t, catalog([chatModel("glm-5.3")]));

  const result = await syncOnce(baseConfig(file, { dryRun: true }));
  assert.equal(result.wrote, false);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("syncOnce --check detecta drift sin escribir", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());
  const before = fs.readFileSync(file, "utf8");
  stubFetch(t, catalog([chatModel("glm-5.3")]));

  const result = await syncOnce(baseConfig(file, { check: true }));
  assert.equal(result.drift, true);
  assert.equal(result.wrote, false);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("syncOnce aborta con catalogo vacio y con HTTP 502", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());

  stubFetch(t, catalog([chatModel("x", { type: "embedding" })]));
  await assert.rejects(() => syncOnce(baseConfig(file)), /ningun modelo utilizable/);

  stubFetch(t, { error: "boom" }, 502);
  await assert.rejects(() => syncOnce(baseConfig(file)), /HTTP 502/);
});

test("syncOnce bloquea la perdida de ids ya sincronizados", async (t) => {
  const dir = tmpDir();
  const groups = baseGroups();
  groups.push(
    buildGroup([{ id: "glm-5.3" }, { id: "kimi-k3.1-pro" }], { apiKey: SECRET })
  );
  const file = writeJson(dir, groups);

  stubFetch(t, catalog([chatModel("glm-5.3")]));
  await assert.rejects(() => syncOnce(baseConfig(file)), /--allow-remove/);

  const ok = await syncOnce(baseConfig(file, { allowRemove: true }));
  assert.equal(ok.action, "updated");
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(
    after[2].models.map((m) => m.id),
    ["glm-5.3"]
  );
});

test("syncOnce respeta --min-models", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());
  stubFetch(t, catalog([chatModel("glm-5.3")]));
  await assert.rejects(() => syncOnce(baseConfig(file, { minModels: 5 })), /--min-models/);
});

test("syncOnce exige apiKey cuando no hay ninguno reutilizable", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, [{ name: "Copilot", vendor: "copilot" }]);
  stubFetch(t, catalog([chatModel("glm-5.3")]));
  await assert.rejects(() => syncOnce(baseConfig(file)), /apiKey/);
});

test("syncOnce usa --source=upstream contra el gateway", async (t) => {
  const dir = tmpDir();
  const file = writeJson(dir, baseGroups());
  const calls = stubFetch(t, catalog([chatModel("glm-5.3")]));

  await syncOnce(baseConfig(file, { source: "upstream" }));
  assert.equal(calls[0], "https://opencode.ai/inference/go/v1/models");
});

// --- argumentos ------------------------------------------------------------

test("parseArgs entiende flags, valores y numericos", () => {
  const config = parseArgs([
    "--port=8790",
    "--models",
    "a,b",
    "--dry-run",
    "--min-models",
    "2",
    "--source",
    "upstream"
  ]);
  assert.equal(config.port, 8790);
  assert.deepEqual(config.models, ["a", "b"]);
  assert.equal(config.dryRun, true);
  assert.equal(config.minModels, 2);
  assert.equal(config.source, "upstream");
});

test("parseArgs rechaza source invalido y valores numericos invalidos", () => {
  assert.throws(() => parseArgs(["--source", "raro"]), /--source invalido/);
  assert.throws(() => parseArgs(["--port", "abc"]), /valor invalido/);
});

test("parseArgs --all limpia la allowlist", () => {
  assert.equal(parseArgs(["--models", "a", "--all"]).models, null);
});
