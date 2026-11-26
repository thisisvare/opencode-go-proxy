# opencode-go-proxy

Proxy local, sin dependencias, que expone **OpenCode Go** (`https://opencode.ai/inference/go`) como un
endpoint compatible con OpenAI para cualquier cliente (VS Code Copilot Chat BYOK, Copilot CLI, SDKs de
OpenAI/Anthropic, `curl`).

Objetivo: replicar el comportamiento del **OpenCode CLI** sobre el gateway de Go, especialmente lo que
más afecta al rendimiento y a la cache de prompts:

- **Session id estable por conversación** (`x-opencode-session`), que es lo que usa el gateway para
  afinidad de proveedor y enrutamiento de prompt-cache. El CLI lo genera una vez por sesión; el proxy lo
  resuelve por petición con tres niveles (header explícito → huella del body → aleatorio).
- **Passthrough transparente de la credencial** del cliente (el proxy nunca guarda ni loguea la API key).
- **Traducción de rutas** entre familias de API (`chat/completions`, `responses`, `messages`, `embeddings`).
- **Streaming SSE sin buffering ni recompresión**, con extracción de `usage` para telemetría.

Requiere **Node.js ≥ 18** (usa `fetch`/`AbortSignal` modernos; probado en Node 24).

---

## Instalación (recomendada)

Todo se gestiona con un solo comando, `ocgp`, que instala, arranca, sincroniza y diagnostica. No hay
dependencias que descargar: es Node puro.

> **El paquete todavía no está publicado en npm**, así que `npx opencode-go-proxy` y
> `npm install -g opencode-go-proxy` fallan con `E404`. Mientras tanto usa las opciones A o B de abajo.
> En cuanto se publique, las opciones C y D quedan disponibles sin cambiar nada más.

```powershell
# Opción A: desde la carpeta del proyecto, sin instalar nada (la más directa)
cd C:\tools\opencode-go-proxy
node cli.mjs install --yes

# Opción B: dejando `ocgp` en el PATH, desde la carpeta del proyecto
cd C:\tools\opencode-go-proxy
npm install -g .
ocgp install

# Opción C: instalación global, cuando el paquete esté publicado
npm install -g opencode-go-proxy
ocgp install

# Opción D: sin instalar nada globalmente, cuando el paquete esté publicado
npx opencode-go-proxy install
```

En la opción B, `npm install -g .` deja el paquete como *junction* apuntando a la carpeta del proyecto:
los cambios que hagas ahí se aplican sin reinstalar. Si mueves o borras `C:\tools\opencode-go-proxy`, el
comando `ocgp` deja de funcionar y hay que repetir la instalación.

Para llevar esto a **otra máquina** basta copiar la carpeta completa (los 9 archivos del paquete) y
ejecutar la opción A u B ahí. El instalador detecta usuario, edición de VS Code, puerto libre y rutas por
su cuenta; no hay nada escrito a mano que ajustar.

`ocgp install` es **idempotente**: se puede volver a ejecutar para reparar o migrar una instalación
existente sin perder el grupo del picker ni las URLs ya escritas en VS Code.

Lo que hace, en orden:

1. Verifica que Node sea ≥ 18.
2. Detecta el `chatLanguageModels.json` de la edición de VS Code instalada (Code, Insiders, VSCodium, Cursor).
3. Elige el puerto: parte de **8788** y reutiliza el que ya esté sirviendo esta misma instalación, para no
   invalidar las URLs del picker. Si está ocupado por otro programa, prueba el siguiente.
4. Resuelve el `apiKey` (ver más abajo).
5. Escribe la configuración en `~/.opencode-go-proxy/config.json` con permisos restringidos.
6. Detiene la instalación anterior y registra las dos tareas programadas.
7. **Arranca el proxy** y espera a que responda en `/healthz`.
8. Sincroniza el grupo del picker con el catálogo real del proxy.

Después quedan dos pasos manuales, una sola vez: elegir un modelo del grupo **OpenCode Go** en el picker
de Copilot Chat y, si VS Code lo pide, pegar ahí el `apiKey`.

### El `apiKey`

El `apiKey` que necesita `sync` es el de OpenCode Go. Se resuelve en cascada:

| Origen                                    | Cuándo                                        |
| ----------------------------------------- | --------------------------------------------- |
| `--api-key <valor>`                       | siempre gana                                  |
| `~/.opencode-go-proxy/config.json`        | instalaciones posteriores sin pasar la opción |
| Un `apiKey` real en `chatLanguageModels.json` | si ya lo tenías configurado               |
| Pregunta interactiva                      | cuando no hay ninguno de los anteriores       |

Ojo: en `chatLanguageModels.json` VS Code guarda un **placeholder de SecretStorage**
(`${input:chat.lm.secret.…}`), no la clave. El instalador lo detecta y lo ignora; nunca lo confunde con una
clave real, y nunca escribe la clave en ese JSON.

### Comandos

| Comando             | Para qué                                                        |
| ------------------- | --------------------------------------------------------------- |
| `ocgp install`      | Instala o repara. Idempotente.                                   |
| `ocgp status`       | Puerto resuelto, salud del proxy y estado de las tareas.         |
| `ocgp doctor`       | Diagnóstico completo, con el comando exacto que arregla cada problema. |
| `ocgp sync`         | Sincroniza el grupo del picker con el catálogo.                  |
| `ocgp start` / `stop` / `restart` | Controla el proxy a través de la tarea programada. |
| `ocgp port`         | Muestra el puerto resuelto y si está libre, ocupado o es nuestro. |
| `ocgp uninstall`    | Quita el arranque automático y las tareas (no borra el picker).  |

Banderas útiles de `install`: `--port <n>`, `--api-key <valor>`, `--models-file <ruta>`, `--group <nombre>`,
`--no-autostart`, `--no-start`, `--yes` (no pregunta nada) y `--dry-run` (muestra la configuración calculada
sin escribir nada).

`ocgp doctor --check` devuelve código de salida 1 si hay algo pendiente, así que sirve en scripts y CI.

### Configuración de la máquina

Un único archivo, `~/.opencode-go-proxy/config.json`:

```json
{
  "version": 1,
  "host": "127.0.0.1",
  "port": 8788,
  "group": "OpenCode Go",
  "vendor": "customendpoint",
  "modelsFile": "C:\\Users\\<usuario>\\AppData\\Roaming\\Code\\User\\chatLanguageModels.json",
  "installDir": "C:\\tools\\opencode-go-proxy",
  "logDir": "C:\\Users\\<usuario>\\.opencode-go-proxy\\logs",
  "autostart": true,
  "taskName": "OpenCodeGoProxy",
  "syncTaskName": "OpenCodeGoModelSync",
  "syncIntervalHours": 6,
  "apiKey": null
}
```

El archivo se puede editar a mano; las variables de entorno (`PORT`, `PROXY_PORT`, `PROXY_BIND`) siguen
ganando en tiempo de ejecución. El grupo **`Custom Endpoint`** está protegido: el instalador lo trata como
intocable y rechaza llamar así a su propio grupo.

#### Token del relé (`upstreamHeaders`)

Si el gateway está detrás de un relé que exige un header propio (por ejemplo el relé nginx en Railway con
`x-proxy-token`), conviene declararlo en el proxy y **no** en `chatLanguageModels.json`: el sync reescribe
el grupo cada 6 h y borra los `requestHeaders` del cliente.

Dos formas equivalentes (la variable de entorno gana sobre el archivo):

```json
{
  "upstreamHeaders": { "x-proxy-token": "<TOKEN>" }
}
```

```powershell
[Environment]::SetEnvironmentVariable("UPSTREAM_BASE","https://opencode-go-edge-production.up.railway.app/inference/go","User")
[Environment]::SetEnvironmentVariable("UPSTREAM_HEADERS",'{"x-proxy-token":"<TOKEN>"}',"User")
powershell -NoProfile -ExecutionPolicy Bypass -File C:\tools\opencode-go-proxy\install-autostart.ps1 restart
```

El supervisor propaga `...process.env`, así que las variables de usuario llegan al proceso hijo. Los
headers configurados se aplican también a `/v1/models`, que es lo que permite que `sync-models.mjs`
funcione contra el relé (sin ellos el catálogo devuelve `401`).


### Cómo se reparte el trabajo

```mermaid
flowchart LR
  cli["ocgp CLI"] --> cfg["~/.opencode-go-proxy/config.json"]
  cli --> task["Tarea OpenCodeGoProxy"]
  cli --> sync["Tarea OpenCodeGoModelSync"]
  task --> vbs["start-proxy.vbs"]
  vbs --> sup["supervisor.mjs"]
  sup --> proxy["opencode-go-proxy.mjs"]
  sync --> json["chatLanguageModels.json"]
  proxy --> json
```

---

## Arranque manual

La forma soportada es a través del supervisor, que mantiene el proxy vivo y lo reinicia solo:

```powershell
node supervisor.mjs
# [2026-01-01 00:00:00] info proxy_starting {"port":8788,"attempt":0}
# 2026-01-01T00:00:01.000Z info event=listening url=http://127.0.0.1:8788 upstream=https://opencode.ai/inference/go env=client-auth-passthrough
# [2026-01-01 00:00:01] info proxy_ready {"port":8788}
```

Para arrancarlo una sola vez, sin supervisor:

```powershell
node opencode-go-proxy.mjs
# 2026-01-01T00:00:00.000Z info event=listening url=http://127.0.0.1:8787 upstream=https://opencode.ai/inference/go env=client-auth-passthrough
```

Comprobación (ajustá el puerto al que uses: `8788` con supervisor, `8787` en manual):

```powershell
curl.exe http://127.0.0.1:8788/healthz
curl.exe http://127.0.0.1:8788/v1/models
```

No hace falta configurar ninguna API key en el proxy: la clave viaja en la cabecera `Authorization` de
cada petición del cliente y se reenvía tal cual al upstream.

---

## Endpoints

| Método            | Ruta                     | Destino upstream                        | Notas                                              |
| ----------------- | ------------------------ | --------------------------------------- | -------------------------------------------------- |
| `GET` / `HEAD`    | `/v1/models`, `/models`  | `GET /v1/models`                        | Cacheado (TTL + stale-while-error + single-flight) |
| `GET`             | `/healthz`, `/health`    | —                                       | Estado local: uptime, sesiones, cache de modelos, errores de red |
| `GET`             | `/`                      | —                                       | Índice con las rutas disponibles                   |
| `POST`            | `/v1/chat/completions`   | `POST /openai/v1/chat/completions`      | Familia principal (sirve a los 31 modelos chat)    |
| `POST`            | `/v1/responses`          | `POST /openai/v1/responses`             | API nativa de `gpt-6-luna`, `grok-4.7`, …          |
| `POST`            | `/v1/messages`           | `POST /anthropic/v1/messages`           | API nativa de `claude-haiku-5-5`, `qwen4-max`, …   |
| `POST`            | `/v1/embeddings`         | `POST /openai/v1/embeddings`            | La ruta correcta es `/openai/…`, no `/v1/…`        |
| `POST`            | `/openai/*`, `/anthropic/*`, `/google/*`, `/systemone/*` | misma ruta | Passthrough literal para los SDK oficiales         |
| `OPTIONS`         | cualquiera               | —                                       | `204`, CORS preflight                              |

Cualquier otra ruta responde `404` con un JSON de error (`error.code = "not_found"`), y los métodos no
soportados `405` con la cabecera `Allow`.

Gracias a la traducción del gateway, `POST /v1/chat/completions` alcanza **todos** los modelos de chat
aunque su `recommended_api` sea `responses` o `messages`.

---

## Configuración por variables de entorno

Todas son opcionales; los valores mostrados son los defaults.

| Variable                | Default                              | Descripción                                                                 |
| ----------------------- | ------------------------------------ | --------------------------------------------------------------------------- |
| `PORT` / `PROXY_PORT`   | `8787`                               | Puerto de escucha. El supervisor inyecta `8788`.                            |
| `PROXY_BIND` / `HOST`   | `127.0.0.1`                          | Interfaz de escucha. Usá `0.0.0.0` sólo en redes de confianza.              |
| `UPSTREAM_BASE` / `OPENCODE_BASE_URL` | `https://opencode.ai/inference/go` | Base del gateway.                                            |
| `MODELS_TTL_MS`         | `300000` (5 min)                     | Vida del catálogo de modelos en cache.                                      |
| `MODELS_FILTER`         | `all`                                | `chat` filtra `/v1/models` a los modelos de tipo chat.                      |
| `REQUEST_TIMEOUT_MS`    | `1800000` (30 min)                   | Tope duro por petición (pensado para streams largos con razonamiento).      |
| `FIRST_BYTE_TIMEOUT_MS` | `120000`                             | Si el upstream no manda el primer byte en este plazo, se reintenta.         |
| `IDLE_TIMEOUT_MS`       | `180000`                             | Silencio máximo dentro de un stream antes de cortar.                        |
| `MAX_ATTEMPTS`          | `3`                                  | Intentos ante errores del upstream con status reintentable (`408/409/425/429/5xx`). |
| `NETWORK_MAX_ATTEMPTS`  | `5`                                  | Intentos ante errores de red (`ECONNRESET`, `ENETUNREACH`, timeouts). Presupuesto aparte. |
| `AGENT_REBUILD_AFTER`   | `2`                                  | Errores de red consecutivos antes de recrear el agente keep-alive (ver *cambios de red*). |
| `MAX_BODY_BYTES`        | `67108864` (64 MB)                   | Tamaño máximo del request body; por encima responde `413`.                  |
| `LOG_LEVEL`             | `info`                               | `debug` \| `info` \| `warn` \| `error` \| `silent`.                         |
| `USER_AGENT`            | `opencode-go-proxy/2.0 (local)`      | User-Agent usado cuando el cliente no manda uno.                            |
| `INJECT_STREAM_USAGE`   | `true`                               | Fuerza `stream_options.include_usage` para que el stream cierre con `usage`.|
| `STRIP_MODEL_DECORATIONS` | `false`                            | Quita prefijos/sufijos tipo `custom-local:` y `-opencode` del campo `model`.|
| `MODEL_ALIASES`         | `{}`                                 | Mapa JSON `{"alias":"modelo-real"}` aplicado al campo `model`.              |
| `UPSTREAM_HEADERS`      | `{}`                                 | Mapa JSON de headers que se añaden a **toda** petición saliente (chat, responses, messages, embeddings y `/v1/models`). Gana sobre los headers del cliente. |

Ejemplos:

```powershell
$env:PORT="9000"; $env:LOG_LEVEL="debug"; node opencode-go-proxy.mjs
```

```powershell
$env:MODEL_ALIASES='{"fast":"gpt-5.6-luna","smart":"gpt-6-luna"}'; node opencode-go-proxy.mjs
```

```powershell
# Token del relé nginx: viaja en todas las peticiones salientes (incluido /v1/models)
$env:UPSTREAM_BASE="https://opencode-go-edge-production.up.railway.app/inference/go"
$env:UPSTREAM_HEADERS='{"x-proxy-token":"<TOKEN>"}'; node opencode-go-proxy.mjs
```

Los valores de `UPSTREAM_HEADERS` **nunca** se escriben en el log.

---

## Uso desde VS Code Copilot Chat (BYOK / Custom Endpoint)

Configurá el proveedor con el asistente (*Chat: Manage Language Models* → **Add Models** → **Custom
Endpoint** → API type **Chat Completions**), que abre `chatLanguageModels.json`. Contenido recomendado:

La forma recomendada es **no escribir este archivo a mano**: el script `sync-models.mjs` genera y
mantiene un grupo **`OpenCode Go`** aparte (ver [Sincronización del picker](#sincronización-del-picker)).
El grupo `Custom Endpoint` que ya exista **no se toca**. Ejemplo de lo que produce el script:

```jsonc
[
  {
    "name": "OpenCode Go",
    "vendor": "customendpoint",
    "apiKey": "${input:opencodeGoApiKey}",
    "apiType": "chat-completions",
    "models": [
      {
        "id": "gpt-6-luna",
        "name": "GPT-6 Luna (Go)",
        "url": "http://127.0.0.1:8788/v1/chat/completions",
        "toolCalling": true,
        "vision": true,
        "thinking": true,
        "contextWindow": 1050000,
        "maxOutputTokens": 128000,
        "supportsReasoningEffort": ["low", "medium", "high", "xhigh", "max"],
        "reasoningEffortFormat": "chat-completions"
      },
      {
        "id": "claude-haiku-5-5",
        "name": "Claude Haiku 5.5 (Go)",
        "url": "http://127.0.0.1:8788/v1/chat/completions",
        "toolCalling": true,
        "vision": true,
        "thinking": true,
        "contextWindow": 1000000,
        "maxOutputTokens": 128000
      }
    ]
  }
]
```

Notas importantes:

- `apiType: "chat-completions"` es lo que hace que el proxy reciba el formato que ya sabe traducir.
- Con `contextWindow`, VS Code deriva `maxInputTokens = contextWindow - maxOutputTokens`. Si preferís
  declararlo explícito, `maxInputTokens + maxOutputTokens` **no debe superar** el contexto del modelo o
  Copilot Chat rechaza la configuración antes de llamar al proxy. Los valores reales están en
  `GET /v1/models` (`limit.context`, `limit.input`, `limit.output`).
- `url` a nivel de modelo lleva la **ruta completa** (`/v1/chat/completions`). No pongas `url` a nivel de
  proveedor: eso activa el descubrimiento automático de modelos y pierde las capacidades declaradas acá.
- `toolCalling: true` es obligatorio para que el modelo aparezca en el picker de agentes.
- Para fijar una sesión estable por workspace, mandá la cabecera explícita:

  ```jsonc
  "requestHeaders": { "x-opencode-session": "ses_mi-workspace-01" }
  ```

  No es obligatorio: sin header, el proxy deriva la sesión de una huella `sha256(model + system + primer
  mensaje de usuario)`, así que la misma conversación mantiene el mismo id entre turnos de todos modos
  (y la primera petición de una conversación nueva obtiene un id distinto).
- Para usar la API nativa de Anthropic, poné `apiType: "messages"` y
  `"url": "http://127.0.0.1:8788/v1/messages"`. Con `apiType: "responses"` usá `/v1/responses` y agregá
  `"statefulResponses": false` (el gateway no retiene respuestas previas).

---

## Sincronización del picker

`sync-models.mjs` lee el catálogo (`GET /v1/models` del proxy, o `--source=upstream` para ir directo al
gateway), traduce cada modelo al esquema `chatLanguageModels.json` y escribe un grupo **`OpenCode Go`**
que aparece en el picker junto al `Custom Endpoint` existente. **Nunca modifica los otros grupos.**

```powershell
node sync-models.mjs --dry-run     # muestra el grupo y la acción sin escribir
node sync-models.mjs --check       # exit 1 si el archivo está desincronizado (para CI o tareas)
node sync-models.mjs               # crea o actualiza el grupo
node sync-models.mjs --watch       # revisa cada 5 minutos
```

Qué hace por cada modelo del catálogo:

- `url` completa con el puerto del proxy (`http://127.0.0.1:8788` por defecto, `--port` para cambiarlo)
  y la ruta de la familia que pide el gateway: `/v1/chat/completions`, `/v1/messages` o `/v1/responses`.
- `apiType` por modelo (`chat-completions` \| `messages` \| `responses`) para que Copilot use la API
  correcta sin tocar la del grupo.
- `contextWindow`, `maxOutputTokens` (tope 128 000 y siempre dejando 16 384 de margen para la entrada) y
  `maxInputTokens` derivados de `limit.context` / `limit.input` / `limit.output`.
- `toolCalling` y `vision` desde `capabilities`, y `thinking` / `supportsReasoningEffort` /
  `reasoningEffortFormat` sólo cuando el modelo declara esfuerzos de razonamiento.
- `apiKey`: reutiliza la del grupo `Custom Endpoint` (mismo `vendor`), así **no hay que volver a
  autenticarse**. Se puede forzar con `--api-key`.

Toggles útiles: `--all` (incluye `embedding`/`decision`), `--limit <n>`, `--min-models <n>`,
`--keep-backups <n>` (default 5), `--allow-remove`. Códigos de salida:

| Código | Significado                                                                 |
| ------ | --------------------------------------------------------------------------- |
| `0`    | Sincronizado (o sin cambios)                                                |
| `1`    | Error genérico                                                              |
| `2`    | Argumentos, JSON inválido, estructura inesperada o falta `apiKey`            |
| `3`    | No se pudo leer el catálogo (proxy caído y sin caché)                       |
| `4`    | Selección vacía o por debajo de `--min-models`                              |
| `5`    | Se intentó quitar modelos sin `--allow-remove` o con catálogo sospechoso     |

VS Code vigila `chatLanguageModels.json`, así que el cambio se refleja **sin reiniciar**: basta reabrir
el picker. Cada escritura deja un `.bak` con marca de tiempo al lado del archivo.

---

## Mantenimiento: `supervisor.mjs` y arranque automático

`supervisor.mjs` mantiene el proxy vivo y sólo actúa sobre **su propia instancia**:

- **Lock por archivo**: dos supervisores no pueden coexistir (exit `4`).
- **Sin adopción destructiva**: si en el puerto ya hay un proxy sano, se limita a vigilarlo; si hay otro
  proceso distinto responde exit `3` y **no mata nada**.
- **Watchdog**: 3 fallos consecutivos de `/healthz` → reinicia el hijo.
- **Backoff**: `1s → 2s → 4s → 8s → 16s → 32s → 60s`, con reset tras 5 minutos sano.
- **Logs** con rotación diaria en `logDir` (`~/.opencode-go-proxy/logs` en una instalación normal) y
  retención de 14 días. En este checkout, `./logs/` es un *junction* de Windows que apunta a esa carpeta,
  así que leer `logs\proxy-YYYYMMDD.log` muestra el log vivo.

```powershell
node supervisor.mjs                 # primer plano (útil para depurar)
node supervisor.mjs --quiet         # sin salida por consola
node supervisor.mjs --help          # todas las opciones
```

Arranque automático al iniciar sesión (no requiere administrador). Lo normal es dejar que lo haga
`ocgp install`; a mano sería:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 install
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 status
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 restart
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 uninstall
```

`install` registra dos tareas programadas de usuario:

| Tarea                  | Qué hace                                                                       |
| ---------------------- | ------------------------------------------------------------------------------ |
| `OpenCodeGoProxy`      | Lanza `start-proxy.vbs` al iniciar sesión (oculto, sin ventana de consola).     |
| `OpenCodeGoModelSync`  | Corre `sync-models.mjs --quiet` cada 6 horas para refrescar el picker.          |

La tarea del proxy no tiene límite de tiempo de ejecución, se relanza si falla (3 veces, 1 min) y
arranca aunque se haya perdido el inicio de sesión (`StartWhenAvailable`).

---

## Cambios de red (Wi-Fi ↔ cable ↔ VPN ↔ suspensión)

Síntoma típico: cambiás de red y el proxy “se cae” para el cliente, pero el proceso sigue vivo y
`/healthz` responde. La causa no es el proceso: son los **sockets keep-alive** del agente HTTP, atados a
la interfaz de red anterior. Todas las peticiones reutilizan esos sockets muertos y fallan en ráfaga con
`ECONNRESET` / `ETIMEDOUT` / `ENETUNREACH`.

El proxy ahora lo resuelve solo:

1. Los errores de red tienen su **propio presupuesto** (`NETWORK_MAX_ATTEMPTS=5`) con backoff más largo
   (`1s, 2s, 4s, 8s`), pensado para que la interfaz nueva termine de levantarse.
2. Tras `AGENT_REBUILD_AFTER=2` errores de red consecutivos se **recrea el agente** (`event=agent_rebuilt`
   en el log) y se destruyen los sockets viejos.
3. `/healthz` expone `consecutive_network_errors` para ver el estado sin leer logs.

Si aun así el proceso muere, el supervisor lo relanza (`watchdog`); y si muere el supervisor, lo relanza
la tarea programada. Ojo con el detalle: la tarea **no** usa la política `RestartOnFailure` del Programador
(esa sólo actúa cuando la acción termina con código de error y, en la práctica, deja la tarea en `Ready`
sin reintentar). El auto-arranque real lo da un segundo disparador de hora con **repetición cada 1 minuto,
indefinida**: mientras el supervisor vive, `MultipleInstances=IgnoreNew` hace que las repeticiones se
ignoren; cuando el proceso muere, la siguiente repetición lo relanza en menos de un minuto. El lanzador
`start-proxy.vbs` traduce el código `4` (`LOCKED`, otra instancia ya viva) a `0` para que el
`LastTaskResult` no quede en rojo por solapamiento de disparadores. Para forzar el
reinicio a mano:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-autostart.ps1 restart
```

---

## Uso desde Copilot CLI / SDKs

```powershell
$env:OPENAI_BASE_URL="http://127.0.0.1:8788/v1"
$env:OPENAI_API_KEY="TU_API_KEY_DE_OPENCODE_GO"
```

Para la API de Anthropic apuntá a `http://127.0.0.1:8788` (el proxy enruta `/v1/messages` a
`/anthropic/v1/messages`).

---

## Comportamiento operativo

- **Sesiones**: `SESSION_HEADER_ORDER = x-opencode-session → x-conversation-id → x-session-id →
  x-client-conversation-id → conversation_id`. Se sanean a ASCII imprimible (≤128 chars). Si no hay
  header, se usa la huella del body; si el body no es JSON, se genera `ses_<uuid>` aleatorio. El log
  indica el origen con `src=header|fingerprint|random`.
- **Reintentos**: sólo antes de enviar bytes al cliente, y sólo para `408, 409, 425, 429, 500, 502, 503,
  504` o errores de red transitorios. Backoff exponencial `250ms·2ⁿ` con jitter, respetando `Retry-After`
  (segundos o fecha HTTP, tope 30 s). Un `401` **nunca** se reintenta y se propaga con su
  `x-opencode-log-id` intacto.
- **Streaming**: el cuerpo se reenvía byte a byte (sin recompresión: `accept-encoding: identity` en SSE),
  con backpressure vía `drain`, `cache-control: no-cache, no-transform` y `x-accel-buffering: no`. Si el
  cliente corta, se aborta el upstream. Si el upstream falla **después** de mandar headers, se corta la
  respuesta (`res.destroy()`) en lugar de inyectar un JSON de error a mitad del stream.
- **Telemetría**: se extrae `usage` del último evento del stream (y del JSON en respuestas no stream) a
  los logs, sin alterar un solo byte de lo entregado al cliente. No se persiste nada.
- **Cache de modelos**: single-flight (una sola descarga concurrente), TTL configurable y
  *stale-while-error*: si el upstream falla y hay copia previa, se sirve la copia con
  `x-proxy-cache: stale` en vez de romper el cliente.
- **Seguridad**: `Authorization` nunca se loguea; se descartan cabeceras hop-by-hop; el servidor escucha
  en loopback por defecto.

---

## Tests

```powershell
npm test        # 128 casos: proxy + sync + supervisor + config + cli
```

20 casos contra un upstream falso en `node:http`: estabilidad de sesión entre turnos y en concurrencia,
prioridad del header explícito, inmunidad a headers volátiles, retry con `Retry-After`, no-retry de `401`
con passthrough de `x-opencode-log-id`, aborto del upstream cuando corta el cliente, truncado seguro tras
el fallo de un stream, `/v1/models` (miss/hit/stale), `OPTIONS`/`405`, extracción de `usage` con entrega
byte-idéntica, ruteo de `messages`/`embeddings`/`responses`, preservación del query string, alias de
modelos, `413` por body grande, ausencia de `Authorization` en logs y `/healthz` + `/`.

Aparte, `proxy.test.mjs` incluye la suite **resiliencia de red** (23 casos en total): recreación del
agente tras errores consecutivos, presupuesto extendido de reintentos y no-invalidación del agente cuando
todo va bien. Los demás scripts tienen sus propias suites:

Además hay suites para `config.mjs` (detección de VS Code, curso de puertos, normalización, escritura
atómica, invariante del grupo protegido) y para `cli.mjs` (parseo de argumentos, validación del apiKey,
cascada de resolución y despacho de comandos).

---

## Troubleshooting

| Síntoma                                                       | Causa probable / solución                                                                                   |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `EADDRINUSE` en el arranque                                   | Ya hay otro proceso en el puerto. `Get-NetTCPConnection -LocalPort 8787 -State Listen`, o cambiá `PORT`.    |
| El supervisor sale con `3` y `port_taken_by_other_process`     | El puerto lo ocupa algo que **no** es este proxy (p. ej. la instancia vieja de 8787). No se toca: usá otro `--port` o cerralo a mano. |
| El supervisor sale con `4` y `already_running`                 | Ya hay un supervisor vivo (`supervisor.lock`). Mirá `install-autostart.ps1 status`.                        |
| El picker quedó vacío o sin el grupo `OpenCode Go`              | Corré `node sync-models.mjs` y reabrí el picker. Si el proxy está caído, arrancalo primero.                |
| El picker muestra modelos que ya no existen                    | El script no quita modelos sin `--allow-remove` (red de seguridad). Borralos con ese flag o a mano.        |
| `401 {"error":{"type":"authentication_error","message":"Invalid credential"}}` | La API key del cliente es inválida o no llegó. Revisá `Authorization` en el cliente; el `x-opencode-log-id` del log sirve para reportar al soporte de OpenCode. |
| Copilot Chat dice que el modelo no soporta la configuración   | Revisá que `maxInputTokens + maxOutputTokens ≤ contextWindow` y que `apiType` sea `chat-completions`.       |
| El stream “se corta” y el log muestra `status=200`             | El upstream cerró el stream. Mirá `ms=` y `upstream_log=` en el log; el cliente debería reintentar.         |
| `413 body_too_large`                                          | Subí `MAX_BODY_BYTES` (por defecto 64 MB; útil con imágenes en base64).                                     |
| `/v1/models` devuelve `502`                                   | El gateway no respondió y no había cache. El proxy reintenta solo; verificá conectividad al upstream.       |
| Cambié un modelo en el gateway y no aparece                   | Esperá el `MODELS_TTL_MS` o reiniciá el proxy; forzá con `MODELS_TTL_MS=0`. Después corré `node sync-models.mjs`. |
| Tras cambiar de red todo falla y `/healthz` sigue en 200       | Es el agente keep-alive con sockets de la red anterior: se auto-repara en `AGENT_REBUILD_AFTER` errores. Ver *Cambios de red*. |

### Problemas propios del instalador

| Síntoma | Solución |
| ------- | -------- |
| `ocgp: command not found` | Desde la carpeta del proyecto, `npm install -g .` y reabrí la terminal para que tome el PATH. Si el paquete ya está publicado, también sirve `npm install -g opencode-go-proxy`. |
| `ocgp` sale sin imprimir nada y con código 0 | Bug de detección de módulo principal en instalaciones con *junction* (`npm install -g .`, `npm link`, `npx`). Corregido en 1.0.0: actualizá con `npm install -g .` desde la carpeta del proyecto. |
| `ocgp install` dice que no hay apiKey | No es un error: el endpoint funciona con el que configures en VS Code. Solo `ocgp sync` lo necesita. Pasalo con `ocgp install --api-key <valor>` o `ocgp sync --api-key <valor>`. |
| El grupo `OpenCode Go` no aparece en el picker | Corré `ocgp sync` con el proxy arriba, y recargá la ventana de VS Code. `ocgp doctor` dice si el JSON está bien. |
| `ocgp doctor` marca la tarea proxy `Ready` pero sin procesos | Es el árbol huérfano que no se recupera solo. `ocgp restart`; si se repite, `ocgp install` para re-registrar las tareas. |
| El puerto cambió y los modelos dan error de conexión | Las URLs del picker quedaron apuntando al puerto viejo. `ocgp sync` las reescribe (con el proxy arriba). |
