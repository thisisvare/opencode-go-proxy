import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";

import { createProxy } from "./opencode-go-proxy.mjs";

// ---------------------------------------------------------------------------
// Upstream falso: registra cada request y responde segun el escenario pedido.
// ---------------------------------------------------------------------------

function createFakeUpstream() {
  const state = {
    requests: [],
    handler: null
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
      json: null
    };
    try {
      record.json = body.length ? JSON.parse(body.toString("utf8")) : null;
    } catch {
      record.json = null;
    }
    state.requests.push(record);

    const text = (status, payload, headers = {}) => {
      const buf = Buffer.from(JSON.stringify(payload));
      res.writeHead(status, { "content-type": "application/json", "content-length": buf.length, ...headers });
      res.end(buf);
    };

    const sse = (chunksList, headers = {}) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
      for (const chunk of chunksList) res.write(chunk);
      res.end();
    };

    const ctx = { record, res, text, sse, state };
    if (state.handler) await state.handler(ctx);
    else text(200, { ok: true });
  });

  return {
    state,
    server,
    listen: () =>
      new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
      }),
    close: () => new Promise((resolve) => (server.listening ? server.close(resolve) : resolve()))
  };
}

// ---------------------------------------------------------------------------
// Helpers HTTP
// ---------------------------------------------------------------------------

function request(url, { method = "POST", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
            text: body.toString("utf8"),
            complete: res.complete
          });
        };
        res.on("data", (c) => chunks.push(c));
        res.on("end", settle);
        res.on("close", settle);
        res.on("error", settle);
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseJson(text) {
  return JSON.parse(text);
}

const CHAT_BODY = {
  model: "gpt-6-luna",
  stream: false,
  messages: [
    { role: "system", content: "Eres un asistente util." },
    { role: "user", content: "hola" }
  ]
};

function chatWith(userText, systemText = "Eres un asistente util.") {
  return {
    model: "gpt-6-luna",
    stream: false,
    messages: [
      { role: "system", content: systemText },
      { role: "user", content: userText }
    ]
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("opencode-go-proxy", () => {
  let upstream;
  let base;
  let proxy;
  let logs;

  before(async () => {
    upstream = createFakeUpstream();
    base = await upstream.listen();

    logs = [];
    proxy = createProxy({
      env: {},
      upstreamBase: base,
      logLevel: "info",
      logSink: (line) => logs.push(line),
      modelsTtlMs: 60_000
    });
    const address = await proxy.listen(0, "127.0.0.1");
    proxy.baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await proxy.close();
    await upstream.close();
  });

  // 1 -----------------------------------------------------------------------
  it("mantiene el mismo session id entre turnos de la misma conversacion", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(200, { id: "chatcmpl-1" });

    await request(`${proxy.baseUrl}/v1/chat/completions`, { body: chatWith("primer turno") });
    await request(`${proxy.baseUrl}/v1/chat/completions`, {
      body: {
        model: "gpt-6-luna",
        stream: false,
        messages: [
          { role: "system", content: "Eres un asistente util." },
          { role: "user", content: "primer turno" },
          { role: "assistant", content: "respuesta" },
          { role: "user", content: "segundo turno" }
        ]
      }
    });

    const [a, b] = upstream.state.requests;
    assert.match(a.headers["x-opencode-session"], /^ses_[0-9a-f]{32}$/);
    assert.equal(a.headers["x-opencode-session"], b.headers["x-opencode-session"]);
  });

  // 2 -----------------------------------------------------------------------
  it("genera session ids distintos para conversaciones distintas", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(200, { id: "chatcmpl-2" });

    await request(`${proxy.baseUrl}/v1/chat/completions`, { body: chatWith("conversacion A") });
    await request(`${proxy.baseUrl}/v1/chat/completions`, { body: chatWith("conversacion B") });

    const [a, b] = upstream.state.requests;
    assert.notEqual(a.headers["x-opencode-session"], b.headers["x-opencode-session"]);
  });

  // 3 -----------------------------------------------------------------------
  it("prioriza el header explicito del cliente sobre la huella", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(200, { id: "chatcmpl-3" });

    await request(`${proxy.baseUrl}/v1/chat/completions`, {
      headers: { "x-opencode-session": "ses_cliente_123" },
      body: chatWith("hola")
    });
    await request(`${proxy.baseUrl}/v1/chat/completions`, {
      headers: { "x-conversation-id": "conv-abc" },
      body: chatWith("hola")
    });

    assert.equal(upstream.state.requests[0].headers["x-opencode-session"], "ses_cliente_123");
    assert.equal(upstream.state.requests[1].headers["x-opencode-session"], "conv-abc");
  });

  // 4 -----------------------------------------------------------------------
  it("ignora headers volatiles al calcular la huella", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(200, { id: "chatcmpl-4" });

    await request(`${proxy.baseUrl}/v1/chat/completions`, {
      headers: { "x-request-id": "req-1", traceparent: "00-aaa-bbb-01" },
      body: chatWith("hola")
    });
    await request(`${proxy.baseUrl}/v1/chat/completions`, {
      headers: { "x-request-id": "req-2", traceparent: "00-ccc-ddd-01" },
      body: chatWith("hola")
    });

    assert.equal(
      upstream.state.requests[0].headers["x-opencode-session"],
      upstream.state.requests[1].headers["x-opencode-session"]
    );
  });

  // 5 -----------------------------------------------------------------------
  it("reintenta 503 con Retry-After y termina en 200", async () => {
    upstream.state.requests.length = 0;
    let calls = 0;
    upstream.state.handler = ({ text }) => {
      calls += 1;
      if (calls === 1) return text(503, { error: { message: "unavailable" } }, { "retry-after": "0" });
      return text(200, { id: "chatcmpl-5" });
    };

    const res = await request(`${proxy.baseUrl}/v1/chat/completions`, { body: chatWith("retry") });
    assert.equal(res.status, 200);
    assert.equal(parseJson(res.text).id, "chatcmpl-5");
    assert.equal(upstream.state.requests.length, 2);

    const retryLog = logs.find((line) => line.includes("event=retry"));
    assert.ok(retryLog, "deberia registrar el reintento");
    assert.match(retryLog, /attempt=1/);
  });

  // 6 -----------------------------------------------------------------------
  it("no reintenta 401 y preserva body y x-opencode-log-id", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) =>
      text(401, { error: { type: "authentication_error", message: "Invalid credential" } }, { "x-opencode-log-id": "log-abc-123" });

    const res = await request(`${proxy.baseUrl}/v1/chat/completions`, {
      headers: { authorization: "Bearer test" },
      body: chatWith("sin credenciales")
    });

    assert.equal(res.status, 401);
    assert.equal(parseJson(res.text).error.type, "authentication_error");
    assert.equal(res.headers["x-opencode-log-id"], "log-abc-123");
    assert.equal(upstream.state.requests.length, 1);
    assert.equal(upstream.state.requests[0].headers.authorization, "Bearer test");
  });

  // 7 -----------------------------------------------------------------------
  it("aborta el upstream cuando el cliente corta el stream", async () => {
    upstream.state.requests.length = 0;
    let upstreamClosed = false;
    let resolveClosed;
    const closed = new Promise((resolve) => (resolveClosed = resolve));

    upstream.state.handler = ({ res }) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"delta":"a"}\n\n');
      res.on("close", () => {
        upstreamClosed = true;
        resolveClosed();
      });
      const timer = setInterval(() => res.write('data: {"delta":"b"}\n\n'), 20);
      res.on("close", () => clearInterval(timer));
    };

    await new Promise((resolve, reject) => {
      const target = new URL(`${proxy.baseUrl}/v1/chat/completions`);
      const payload = Buffer.from(JSON.stringify({ ...chatWith("aborta"), stream: true }));
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: "POST",
          headers: { "content-type": "application/json", "content-length": payload.length }
        },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.on("error", () => resolve());
      req.end(payload);
      setTimeout(() => reject(new Error("timeout esperando primer chunk")), 5000);
    });

    await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error("upstream no se cerro")), 3000))]);
    assert.equal(upstreamClosed, true);
  });

  // 8 -----------------------------------------------------------------------
  it("sirve /v1/models, cachea y devuelve copia stale si el upstream cae", async () => {
    upstream.state.requests.length = 0;
    const catalog = { object: "list", data: [{ id: "gpt-6-luna", type: "chat" }] };
    upstream.state.handler = ({ text }) => text(200, catalog);

    const first = await request(`${proxy.baseUrl}/v1/models`, { method: "GET" });
    assert.equal(first.status, 200);
    assert.deepEqual(parseJson(first.text), catalog);
    assert.equal(first.headers["x-proxy-cache"], "miss");
    assert.equal(upstream.state.requests.length, 1);
    assert.equal(upstream.state.requests[0].url, "/v1/models");

    const second = await request(`${proxy.baseUrl}/v1/models`, { method: "GET" });
    assert.equal(second.headers["x-proxy-cache"], "hit");
    assert.equal(upstream.state.requests.length, 1, "la segunda llamada no debe ir al upstream");

    upstream.state.handler = ({ text }) => text(500, { error: { message: "boom" } });
    proxy.config.modelsTtlMs = 0;
    const third = await request(`${proxy.baseUrl}/v1/models`, { method: "GET" });
    assert.equal(third.status, 200);
    assert.equal(third.headers["x-proxy-cache"], "stale");
    assert.deepEqual(parseJson(third.text), catalog);
    proxy.config.modelsTtlMs = 60_000;
  });

  // 9 -----------------------------------------------------------------------
  it("trunca la respuesta si el upstream falla despues de enviar headers", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ res }) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"delta":"parcial"}\n\n');
      setTimeout(() => res.destroy(), 10);
    };

    const res = await request(`${proxy.baseUrl}/v1/chat/completions`, { body: { ...chatWith("corta"), stream: true } });
    assert.equal(res.status, 200);
    assert.match(res.text, /parcial/);
    assert.ok(!res.text.includes("proxy_error"), "no debe inyectar un error JSON dentro del stream");
  });

  // 10 ----------------------------------------------------------------------
  it("responde OPTIONS 204 y 405 para metodos no soportados", async () => {
    const options = await request(`${proxy.baseUrl}/v1/chat/completions`, { method: "OPTIONS" });
    assert.equal(options.status, 204);
    assert.match(String(options.headers.allow), /POST/);

    const put = await request(`${proxy.baseUrl}/v1/chat/completions`, { method: "PUT", body: {} });
    assert.equal(put.status, 405);
    assert.equal(parseJson(put.text).error.code, "method_not_allowed");
    assert.match(String(put.headers.allow), /POST/);
  });

  // 11 ----------------------------------------------------------------------
  it("extrae usage del stream sin alterar los bytes entregados", async () => {
    upstream.state.requests.length = 0;
    const chunks = [
      'data: {"id":"chatcmpl-11","choices":[{"delta":{"content":"hola"}}]}\n\n',
      'data: {"id":"chatcmpl-11","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":5},"cost":0.00042}}\n\n',
      "data: [DONE]\n\n"
    ];
    upstream.state.handler = ({ sse }) => sse(chunks);

    const res = await request(`${proxy.baseUrl}/v1/chat/completions`, { body: { ...chatWith("usage"), stream: true } });
    assert.equal(res.status, 200);
    assert.equal(res.text, chunks.join(""), "el cuerpo debe llegar byte a byte igual");

    const sent = upstream.state.requests[0].json;
    assert.equal(sent.stream_options.include_usage, true, "debe forzar include_usage");

    const usageLog = logs.find((line) => line.includes("usage=in=11,out=7,cached=5"));
    assert.ok(usageLog, `deberia registrar el usage extraido. Logs:\n${logs.join("\n")}`);
    assert.match(usageLog, /session=/);
  });

  // 12 ----------------------------------------------------------------------
  it("enruta /v1/messages y /v1/embeddings a la familia correcta", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(200, { ok: true });

    await request(`${proxy.baseUrl}/v1/messages`, { body: { model: "claude-haiku-5-5", messages: [] } });
    await request(`${proxy.baseUrl}/v1/embeddings`, { body: { model: "text-embedding", input: "x" } });
    await request(`${proxy.baseUrl}/v1/responses`, { body: { model: "gpt-5.6-luna", input: "x" } });

    assert.equal(upstream.state.requests[0].url, "/anthropic/v1/messages");
    assert.equal(upstream.state.requests[1].url, "/openai/v1/embeddings");
    assert.equal(upstream.state.requests[2].url, "/openai/v1/responses");
  });

  // 13 ----------------------------------------------------------------------
  it("preserva la query string al reenviar", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(200, { ok: true });

    await request(`${proxy.baseUrl}/v1/chat/completions?trace=1&x=2`, { body: chatWith("query") });
    assert.equal(upstream.state.requests[0].url, "/openai/v1/chat/completions?trace=1&x=2");
  });

  // 14 ----------------------------------------------------------------------
  it("aplica MODEL_ALIASES y STRIP_MODEL_DECORATIONS", async () => {
    const aliased = createProxy({
      env: { MODEL_ALIASES: JSON.stringify({ "custom-local:gpt-6-luna-opencode": "gpt-6-luna" }), STRIP_MODEL_DECORATIONS: "1" },
      upstreamBase: base,
      logSink: () => {}
    });
    const address = await aliased.listen(0, "127.0.0.1");
    try {
      upstream.state.requests.length = 0;
      upstream.state.handler = ({ text }) => text(200, { ok: true });
      await request(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
        body: { model: "custom-local:gpt-6-luna-opencode", messages: [{ role: "user", content: "alias" }] }
      });
      assert.equal(upstream.state.requests[0].json.model, "gpt-6-luna");
    } finally {
      await aliased.close();
    }
  });

  // 15 ----------------------------------------------------------------------
  it("responde 413 cuando el body excede MAX_BODY_BYTES", async () => {
    upstream.state.requests.length = 0;
    const tiny = createProxy({ env: { MAX_BODY_BYTES: "32" }, upstreamBase: base, logSink: () => {} });
    const address = await tiny.listen(0, "127.0.0.1");
    try {
      const res = await request(`http://127.0.0.1:${address.port}/v1/chat/completions`, { body: chatWith("body enorme") });
      assert.equal(res.status, 413);
      assert.equal(parseJson(res.text).error.code, "body_too_large");
      assert.equal(upstream.state.requests.length, 0, "no debe llegar nada al upstream");
    } finally {
      await tiny.close();
    }
  });

  // 16 ----------------------------------------------------------------------
  it("mantiene el session id estable en peticiones concurrentes", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => setTimeout(() => text(200, { ok: true }), 20);

    await Promise.all([
      request(`${proxy.baseUrl}/v1/chat/completions`, { body: chatWith("concurrente") }),
      request(`${proxy.baseUrl}/v1/chat/completions`, { body: chatWith("concurrente") }),
      request(`${proxy.baseUrl}/v1/chat/completions`, { body: chatWith("concurrente") })
    ]);

    const ids = new Set(upstream.state.requests.map((r) => r.headers["x-opencode-session"]));
    assert.equal(ids.size, 1);
  });

  // 17 ----------------------------------------------------------------------
  it("no filtra Authorization hacia los logs", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(401, { error: { message: "Invalid credential" } });

    logs.length = 0;
    await request(`${proxy.baseUrl}/v1/chat/completions`, {
      headers: { authorization: "Bearer super-secret-token" },
      body: chatWith("secreto")
    });

    assert.ok(logs.length > 0);
    assert.ok(
      logs.every((line) => !line.includes("super-secret-token")),
      `ningun log debe contener el token:\n${logs.join("\n")}`
    );
  });

  // 18 ----------------------------------------------------------------------
  it("usa un session id aleatorio cuando el body no es JSON", async () => {
    upstream.state.requests.length = 0;
    upstream.state.handler = ({ text }) => text(200, { ok: true });

    await request(`${proxy.baseUrl}/v1/chat/completions`, { body: Buffer.from("esto no es json") });
    const id = upstream.state.requests[0].headers["x-opencode-session"];
    assert.match(id, /^ses_[0-9a-f]{32}$/);
  });

  // 19 ----------------------------------------------------------------------
  it("expone /healthz y el indice raiz", async () => {
    const health = await request(`${proxy.baseUrl}/healthz`, { method: "GET" });
    assert.equal(health.status, 200);
    assert.equal(parseJson(health.text).ok, true);

    const info = await request(`${proxy.baseUrl}/`, { method: "GET" });
    assert.equal(info.status, 200);
    assert.equal(parseJson(info.text).name, "opencode-go-proxy");
  });

  // 20 ----------------------------------------------------------------------
  it("calcula una huella determinista y estable frente a cambios de orden de headers", async () => {
    const fingerprint = (body) => {
      upstream.state.requests.length = 0;
      return request(`${proxy.baseUrl}/v1/chat/completions`, {
        headers: { "x-request-id": crypto.randomUUID() },
        body
      }).then(() => upstream.state.requests[0].headers["x-opencode-session"]);
    };

    upstream.state.handler = ({ text }) => text(200, { ok: true });
    const a = await fingerprint(chatWith("misma conversacion"));
    const b = await fingerprint(chatWith("misma conversacion"));
    assert.equal(a, b);
  });
});

describe("opencode-go-proxy resiliencia de red", () => {
  async function freePort() {
    const server = http.createServer(() => {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  it("reconstruye el agente tras errores de red consecutivos", async () => {
    const logs = [];
    const deadPort = await freePort();
    const proxy = createProxy({
      env: {},
      upstreamBase: `http://127.0.0.1:${deadPort}`,
      logLevel: "info",
      logSink: (line) => logs.push(line),
      maxAttempts: 1,
      networkMaxAttempts: 2,
      agentRebuildAfter: 1
    });
    const address = await proxy.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const agentBefore = proxy.agent;
      const res = await request(`${baseUrl}/v1/chat/completions`, { body: CHAT_BODY });

      assert.equal(res.status, 502, "sin upstream accesible responde 502");
      assert.notEqual(proxy.agent, agentBefore, "el agente keep-alive debe recrearse");
      assert.ok(logs.some((line) => line.includes("event=agent_rebuilt")), "deberia registrar agent_rebuilt");

      const health = await request(`${baseUrl}/healthz`, { method: "GET" });
      const body = parseJson(health.text);
      assert.equal(body.ok, true);
      assert.equal(body.consecutive_network_errors, 0, "el contador se reinicia al reconstruir");
    } finally {
      await proxy.close();
    }
  });

  it("respeta el presupuesto mayor de reintentos ante fallos de red", async () => {
    const logs = [];
    const deadPort = await freePort();
    const proxy = createProxy({
      env: {},
      upstreamBase: `http://127.0.0.1:${deadPort}`,
      logLevel: "info",
      logSink: (line) => logs.push(line),
      maxAttempts: 1,
      networkMaxAttempts: 3,
      agentRebuildAfter: 99
    });
    const address = await proxy.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const startedAt = Date.now();
      const res = await request(`${baseUrl}/v1/chat/completions`, { body: CHAT_BODY });
      const elapsed = Date.now() - startedAt;

      assert.equal(res.status, 502);
      const retries = logs.filter((line) => line.includes("event=retry"));
      assert.equal(retries.length, 2, "con 3 intentos hay 2 reintentos");
      assert.ok(elapsed >= 1000 + 2000, `el backoff de red debe esperar (fue ${elapsed}ms)`);
    } finally {
      await proxy.close();
    }
  });

  it("no reconstruye el agente cuando las peticiones van bien", async () => {
    const upstream = createFakeUpstream();
    const base = await upstream.listen();
    upstream.state.handler = ({ text }) => text(200, { id: "ok" });

    const proxy = createProxy({
      env: {},
      upstreamBase: base,
      logLevel: "info",
      logSink: () => {},
      agentRebuildAfter: 1
    });
    const address = await proxy.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const agentBefore = proxy.agent;
      const res = await request(`${baseUrl}/v1/chat/completions`, { body: CHAT_BODY });
      assert.equal(res.status, 200);
      assert.equal(proxy.agent, agentBefore, "un 200 no debe tocar el agente");
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Headers salientes configurados (UPSTREAM_HEADERS / upstreamHeaders)
// ---------------------------------------------------------------------------

describe("opencode-go-proxy headers salientes", () => {
  it("aplica UPSTREAM_HEADERS a chat y a /v1/models", async () => {
    const upstream = createFakeUpstream();
    const base = await upstream.listen();
    upstream.state.handler = ({ record, text }) => {
      if (record.url.endsWith("/v1/models")) {
        text(200, { data: [{ id: "gpt-6-luna", type: "chat" }] });
        return;
      }
      text(200, { id: "chatcmpl-headers" });
    };

    const proxy = createProxy({
      env: { UPSTREAM_HEADERS: '{"x-proxy-token":"abc123"}' },
      upstreamBase: base,
      logLevel: "info",
      logSink: () => {},
      modelsTtlMs: 60_000
    });
    const address = await proxy.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const chat = await request(`${baseUrl}/v1/chat/completions`, { body: CHAT_BODY });
      assert.equal(chat.status, 200);

      const models = await request(`${baseUrl}/v1/models`, { method: "GET" });
      assert.equal(models.status, 200);
      assert.equal(parseJson(models.text).data.length, 1);

      assert.equal(upstream.state.requests.length, 2);
      for (const record of upstream.state.requests) {
        assert.equal(record.headers["x-proxy-token"], "abc123", `falta el header en ${record.url}`);
      }
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("lee upstreamHeaders del archivo y la variable de entorno gana", async () => {
    const upstream = createFakeUpstream();
    const base = await upstream.listen();
    upstream.state.handler = ({ text }) => text(200, { id: "chatcmpl-file" });

    const proxy = createProxy({
      env: { UPSTREAM_HEADERS: '{"x-proxy-token":"env-gana"}' },
      fileConfig: { upstreamHeaders: { "x-proxy-token": "archivo-pierde", "x-otro": "del-archivo" } },
      upstreamBase: base,
      logLevel: "info",
      logSink: () => {}
    });
    const address = await proxy.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await request(`${baseUrl}/v1/chat/completions`, { body: CHAT_BODY });
      assert.equal(res.status, 200);
      const sent = upstream.state.requests[0].headers;
      assert.equal(sent["x-proxy-token"], "env-gana");
      assert.equal(sent["x-otro"], "del-archivo");
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("no anade ningun header cuando no hay configuracion", async () => {
    const upstream = createFakeUpstream();
    const base = await upstream.listen();
    upstream.state.handler = ({ text }) => text(200, { id: "chatcmpl-sin-headers" });

    const proxy = createProxy({ env: {}, upstreamBase: base, logLevel: "info", logSink: () => {} });
    const address = await proxy.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await request(`${baseUrl}/v1/chat/completions`, { body: CHAT_BODY });
      assert.equal(res.status, 200);
      assert.equal(upstream.state.requests[0].headers["x-proxy-token"], undefined);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});
