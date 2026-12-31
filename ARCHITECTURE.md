# Jotflow — Architecture

A VS Code extension that turns a `.chat` file into a full chat editor for LLMs, with
pluggable backends (Ollama, OpenRouter and Venice), local model & voice management (Ollama + Piper TTS), an agentic tool loop
(built-in filesystem tools + MCP servers), live spell-check, multi-language UI, and
neural text-to-speech.

> Conventions: **English is the source language** for code and these docs. User-facing
> strings are English keys translated via `package.nls.<lang>.json` bundles.

---

## 1. The big picture

Everything runs in two worlds that talk over `postMessage`:

- **Extension host** (Node.js, `src/host/**`): owns the document, the network, processes
  (Ollama, Piper, MCP), secrets, and the filesystem.
- **Webviews** (browser sandbox, source in `src/webview/**`, bundled to `media/dist/`): render the
  chat UI and the model browser. They have **no** filesystem/network access of their own — they ask
  the host. Pure isomorphic logic shared by both worlds lives in `src/shared/` (e.g. `zoomMath.ts`).

```mermaid
graph TB
  subgraph Host["Extension host — Node (src/host/**)"]
    EXT["extension.ts<br/>activate · ChatEditorProvider · commands"]
    PROV["providers/**<br/>LLM abstraction"]
    TOOLS["tools.ts + mcp.ts<br/>built-in tools · MCP client"]
    OLL["ollama/**<br/>managed server · downloads"]
    PIP["piper/manager.ts<br/>neural TTS"]
    DOC["chatDocument.ts<br/>.chat parse/serialize"]
    SEC["SecretStorage<br/>API keys"]
  end

  subgraph Web["Webviews — sandbox (src/webview/** → media/dist/)"]
    MAIN["app/main.ts (ES modules)<br/>chat editor UI"]
    MODELS["models.ts<br/>model browser (Ollama/HF)"]
    SPELL["spell.ts + spell-engine.js<br/>nspell"]
    I18N["i18n.ts<br/>UI translation"]
  end

  subgraph Ext["External"]
    LLM["LLM APIs<br/>Ollama · OpenRouter"]
    HF["Hugging Face<br/>GGUF models · Piper voices"]
    MCPSRV["MCP servers<br/>(.mcp.json, stdio)"]
  end

  MAIN <-- postMessage --> EXT
  MODELS <-- postMessage --> EXT
  EXT --> DOC
  EXT --> PROV --> LLM
  EXT --> TOOLS --> MCPSRV
  EXT --> OLL --> HF
  EXT --> PIP --> HF
  EXT --> SEC
  MODELS -. "search/download via host" .-> EXT
```

---

## 2. Module map

> **Modularization invariant: no source file exceeds 500 lines.** The former god-files were
> split by concern (high cohesion, low coupling) with **explicit dependencies** — no global
> bridges. The host passes deps as plain function args / a single context object; the webview
> uses real ES-module `import`/`export`.

```mermaid
graph LR
  subgraph entry["Entry / orchestration (each ≤500 LoC)"]
    extension["extension.ts (434)<br/>activate · ChatEditorProvider"]
    router["messageRouter.ts (+ sysprompt)<br/>webview→host dispatch (~50 cases)"]
    chatOps["chatOps.ts<br/>send/fork/regenerate/variants"]
    btw["btw.ts<br/>/btw side question (ephemeral)"]
    scene["scene.ts<br/>Drawing mode (scene → prompt → draw → revise)"]
    inference["inference.ts<br/>agentic loop"]
    attach["attachmentStore.ts<br/>.attach sidecar"]
    misc["webviewHtml · systemPrompt · summary · applyPatch<br/>loadModels · ttsBackend · localModels"]
  end
  subgraph chat["Chat document"]
    chatDocument["chatDocument.ts"]
  end
  subgraph prov["providers/ — LLM strategy"]
    types["types.ts (interfaces)"]
    index["index.ts (factory)"]
    baseurl["baseUrl.ts (URL validation)"]
    openrouter["openrouter.ts"]
    venice["venice.ts"]
    oaistream["openaiStream.ts (shared wire format)"]
    ollamaP["ollama.ts"]
    helpers["think.ts · stream.ts · multimodal.ts · httpError.ts"]
  end
  subgraph agent["Agentic tools"]
    toolsTs["tools.ts (built-ins)"]
    mcp["mcp.ts (MCP client)"]
  end
  subgraph ollamaSub["ollama/ — local models"]
    omanager["manager.ts (server lifecycle)"]
    oassets["assets.ts (pinned binary)"]
    oreg["registry.ts (/api)"]
    ocat["catalog.ts (HF search)"]
    olib["library.ts (Ollama search/scrape)"]
    ohtml["htmlMarkdown.ts (HTML→MD, pure)"]
    odl["downloads.ts (queue)"]
    oparse["parse.ts (pure)"]
  end
  subgraph tts["TTS"]
    piper["piper/manager.ts"]
  end
  subgraph ui["Sidebar & panels"]
    views["modelsView.ts (TreeViews)"]
    mpanel["modelsPanel.ts (browser)"]
    vpanel["voicesPanel.ts"]
    dpanel["dictionaryPanel.ts"]
    compare["compareView.ts"]
  end
  subgraph infra["Cross-cutting"]
    i18nTs["i18n.ts"]
    httpTs["http.ts (proxy)"]
    spell["spellWords.ts"]
    utils["download.ts · net.ts · audio.ts"]
  end

  extension --> router --> chatOps --> inference
  extension --> chatDocument
  router --> btw --> index
  inference --> index --> openrouter & venice & ollamaP
  openrouter & venice --> oaistream
  index --> types & baseurl
  inference --> toolsTs --> mcp
  chatOps --> attach
  extension --> omanager & odl & ocat
  extension --> piper
  extension --> views & mpanel & vpanel & dpanel & compare
  extension --> i18nTs & spell
  openrouter & venice & ocat --> httpTs
```

**Pure, testable cores** (no VS Code / no network, unit-tested in `src/host/test/`):
`chatHelpers.ts`, `findReplace.ts`, `ollama/parse.ts`, `ollama/assets.ts`, `ollama/htmlMarkdown.ts`,
`providers/multimodal.ts`, `providers/loopGuard.ts` (runaway-repetition detector), `net.ts`, `audio.ts`,
`download.ts`, `circuitBreaker.ts`, `fsRead.ts`
(`decodeUtf8Window`), `shellTool.ts` (`capOutput`), `mcpElicit.ts` (`isConfirmation`), `mcp.ts`
(`computeRoots`), `tools.ts` (`applyTextEdit`), `toolImages.ts` (`sniffImageMime`, `expandToolImages`,
`mcpContentToOutput`), `textToolCalls.ts` (`extractTextToolCalls`). The HTML-scraping parsers in
`ollama/library.ts` (search / tags / cloud / README) are pure and unit-tested too; only its fetch
wrappers touch the network.

---

## 3. The chat document

A chat is a **`.chat` file** (JSON) opened by a `CustomTextEditorProvider`. The file is the
single source of truth; the webview is a projection of it.

- **`<name>.chat`** — JSON: provider, model, params, system prompt (an inline base plus ordered
  `.md` layers, optionally resolved from a path/glob in `systemPromptGlob`), messages
  (role/content/thinking/variants/attachments-as-refs), and the context summary.
  Parsed/serialized by `chatDocument.ts`.
- **`<name>.attach`** — sidecar holding attachment **blobs** (base64 images/docs) keyed by id.
  Messages store only `{kind,name,mime,ref}`; blobs are resolved for the webview and pruned
  when no longer referenced (incl. inside variants).

```mermaid
graph LR
  CHAT["foo.chat (JSON)<br/>messages → attachment refs"] -- "ref id" --> ATTACH["foo.attach (sidecar)<br/>id → base64 blob"]
  DOC["ChatDoc (in memory)"] -- "serializeDoc" --> CHAT
  CHAT -- "parseDoc" --> DOC
  DOC -- "resolveDocForView<br/>(resolve refs)" --> WV["webview history"]
```

Edits go through a `WorkspaceEdit` that replaces the whole text (`writeDoc`). VS Code's
text **undo/redo is neutralized** for `.chat` (it would step through the many internal
writes of a turn) — the chat owns its own history via delete/edit/regenerate/fork.

Persistent state outside the document lives in **globalStorage**: the Ollama binary,
downloaded Piper voices, `spell-words.json`, the download queue, and local-model cards.

---

## 4. Providers — the LLM abstraction

All backends implement one interface; `buildProvider()` is the factory. Each provider maps
the generic `ChatMessage[]` to its wire format, streams the response, and returns a
normalized `ChatResult` (`answer`, `thinking`, `toolCalls`, `usage`, `images`).

```mermaid
classDiagram
  class LLMProvider {
    <<interface>>
    +listModels() ModelInfo[]
    +chat(model, messages, params, cb) ChatResult
  }
  class StreamCallbacks {
    +onDelta(text)
    +onReasoning(text)
    +onToolDelta(text)
    +signal: AbortSignal
  }
  LLMProvider ..> StreamCallbacks
  LLMProvider <|.. OpenRouterProvider
  LLMProvider <|.. VeniceProvider
  LLMProvider <|.. OllamaProvider
  note for OpenRouterProvider "OpenAI-format API + reasoning, top_a, provider sort, modalities"
  note for VeniceProvider "OpenAI-format API + reasoning.enabled, max_completion_tokens, venice_parameters"
```

- **OpenRouterProvider** — OpenRouter's OpenAI-format chat-completions API: its model listing and
  its own request extensions — `reasoning`, `top_a`, provider routing (`sort`) and image-output
  (`modalities`). Messages are shaped by `openaiFormat.ts`; the stream is read by `openaiStream.ts`.
- **VeniceProvider** — Venice's OpenAI-format chat-completions API. Lists the text models with
  their capabilities from `model_spec`; sends `reasoning.enabled` on every request (left out, a
  reasoning model reasons — and bills — by default), `max_completion_tokens` for the output limit,
  and `venice_parameters.include_venice_system_prompt: false` so the chat's system prompt is the
  only one. Venice answers 402 both for a missing/wrong key and for no balance; the error says which.
- **`openaiStream.ts`** — what the two hosted backends share: `openAIChatBody` (the request fields
  every OpenAI-format API takes as they are) and `readOpenAIStream` (the SSE reader: answer,
  reasoning in `reasoning_content` / `reasoning` / `reasoning_details` / `<think>` tags, fragmented
  tool calls, images, usage and cost — inside `usage` on OpenRouter, next to it on Venice — and
  errors sent inside the stream). A provider adds only its own extensions and its model listing.
- **OllamaProvider** — native `/api/chat`.

A `.chat` (or a `jotflow.provider` setting) that still names a removed backend (`openai`, `gemini`,
`anthropic`) falls back to the default backend on load.

Shared helpers: `think.ts` (reasoning splitter), `stream.ts` (NDJSON/SSE line reader with a
runaway-line cap), `multimodal.ts` (attachment + image-output detection), `httpError.ts`
(human error messages), `http.ts` (proxy-aware `fetch`).

---

## 5. Inference flow (the agentic loop)

```mermaid
sequenceDiagram
  participant W as Webview (app/main.js)
  participant H as handleSend (chatOps.ts)
  participant R as runInference (inference.ts)
  participant P as Provider
  participant T as ToolHub
  participant LLM as LLM API

  W->>H: postMessage 'send' (text, attachments)
  H->>H: store attachments → .attach, push user msg, writeDoc
  H->>R: runInference(doc, messages, allowTools)
  R->>R: trim context (last-N / auto-summary)
  R->>R: resolveSystemPrompt (inline base + .md layers)
  R->>R: build wire = [system, summary?, history]
  loop agentic loop (≤ jotflow.tools.maxIterations, 0=∞, one AbortController per turn)
    R->>P: chat(model, wire, params, callbacks) — per-call AbortController chained to the turn's
    P->>LLM: stream request
    LLM-->>P: deltas (content / reasoning / tool_calls / images)
    P-->>W: streamDelta / streamReasoning
    R->>R: LoopGuard per channel (answer / thinking / tool args): a runaway `la la la…` cuts the call
    P-->>R: ChatResult (or, on Stop / a guard cut: the partial text streamed so far)
    alt model requested tools
      R->>T: call(tool, args)
      T-->>R: result (fed back into wire)
    else done
      R->>R: break
    end
  end
  R-->>H: {answer, thinking, usage, images}
  H->>H: save assistant msg (+ image attachments), writeDoc
  H-->>W: history update
```

Context management before sending: **"last N messages"** (token-budget capped) **or**
**auto-summary** (compacts older turns into a running summary against the model window).

Cutting a stream short never loses what was already streamed: `runInference` accumulates the deltas
of the current call and, on **Stop** (the turn's `AbortController`) or a **loop-guard** cut, returns
that partial text as the answer/thinking so the caller persists it like a normal reply.

**`/btw` side questions** (`btw.ts`) reuse the wire mapping but are a separate, read-only path: the
composer intercepts `/btw <question>` (parser in `src/shared/slashCommand.ts`) and posts `btw`; the
host builds a wire from the doc as it stands — same context selection as a turn, but it never
summarizes, tool exchanges are flattened to text (no tool schemas are sent) and same-role neighbours
are merged — and streams `btwDelta` / `btwEnd` / `btwError` to a card (`features/btw.ts`). It runs on
its own `AbortController`, outside the busy lock (so it works mid-turn), and has no `writeDoc`:
nothing reaches the `.chat`.

**Drawing mode** (`scene.ts`) runs under the turn's busy lock and `AbortController` (so **Stop**
cancels it), one `drawScene` message per step of the composer's drawing box (`features/scene.ts`,
which takes over Send through `setSendHook`). The chat's model writes two texts, kept in
`doc.draw.scene` and `doc.draw.imagePrompt` and echoed to the box with `drawState`; the three
requests are worded in `sceneRequests.ts`:
- the **scene** is asked over the conversation — a second user of the side wire (`buildSideWire` in
  `btw.ts`);
- the **image prompt** is asked from the scene alone (no conversation), in the form the image model
  reads: `drawStyles.ts` sorts image models into families by id (`prose`, SDXL `tags`, Danbooru
  `booru`), each with its guide and a length within the model's own limit. For the models that
  honour a negative prompt (the SDXL families and SD 3.5) the answer is asked as `PROMPT:` /
  `NEGATIVE:` lines, taken apart by `splitPrompt` into `doc.draw.imagePrompt` and
  `doc.draw.negativePrompt`; other models are neither asked for nor sent one;
- when the drawing model changes to another family (`step: 'adapt'`, which also stores the choice;
  and as a safeguard before drawing a prompt whose `doc.draw.imagePromptStyle` is not the model's)
  the prompt at hand is asked again in the new form, keeping what it depicts;
- a **correction** (`step: 'revise'`) is asked with reasoning forced on, from the scene, the prompt
  that was used, the user's instruction and — when the chat's model can see — the last drawing in
  the chat as an image attachment.

All three carry the chat's *standing instructions* (`doc.draw.prompt` + `doc.draw.promptFiles`,
assembled by `systemPrompt.ts` exactly like the system prompt; its layers are edited through the
same `*SysPrompt` messages with `target: 'draw'`). The one drawing model chosen for the backend
(`doc.draw.models[provider][0]`, the Drawing panel in `panels/draw.ts`) then draws the prompt
through the provider's optional `generateImage`; `listImageModels` feeds the panel and gives each
model's prompt limit. Venice uses `/image/generate` and reports moderation in response headers: a
blacked-out image (`x-venice-is-content-violation`, or an image too small to be anything else) is
thrown as an error and never stored; a blurred one is kept and flagged. OpenRouter uses its Images
API (`/images`); Ollama implements neither, so the feature reports that it needs one of the two. The results are stored in
the `.attach` sidecar and referenced from `message.scenes` of the last displayable message — a field
the wire mapping never reads, so a drawing is not part of the model's context; `attachmentRefs`
(`chatHelpers.ts`) is the one list of blobs in use, shared by pruning and forking, and it counts
them. The shapes and validation of `draw` live in `promptLayers.ts`.

The loop guard
(`providers/loopGuard.ts`, `jotflow.stopOnRepetition`) watches each channel with three tail rules —
exact period, collapsed vocabulary, collapsed alphabet — aborts the call's own controller on a hit,
trims the text at the run's start, ends the turn (no tool calls from a degenerate model) and posts a
persistent banner. The summarizer uses the same guard and fails the summary instead of storing junk.

---

## 6. Tools & MCP

`ToolHub` aggregates **built-in tools** and **MCP server tools** into one schema list for the
provider's function-calling.

- **Built-in** (`tools.ts` + helpers `fsRead.ts`, `shellTool.ts`): file tools `fs_list`, `fs_read`
  (paginated by byte offset, character-aligned), `fs_write`, `fs_edit` (exact-text patch), `fs_delete`,
  `fs_move`, `fs_glob`, `fs_search`; plus `editor_context`, `web_fetch`, `get_datetime`, `temp_dir`
  (a private scratch dir **outside** the workspace), and `run_command` (shell). File tools are
  **confined** to the workspace folders — or the scratch dir — (resolved + `realpath`-checked to defeat
  symlink escape). The write tools (`fs_write`/`fs_edit`/`fs_delete`/`fs_move`) and `run_command`
  require a **trusted** workspace; `run_command` is gated further (opt-in default-on + a per-command
  in-chat confirmation card).
- **MCP** (`mcp.ts`): a stdio JSON-RPC 2.0 client. Servers are declared in `.mcp.json` / `.mcp/*.json`
  and spawned **only in trusted workspaces** (a malicious repo's config would otherwise be RCE); tools
  are namespaced `server__tool`. It also answers two **server→client** requests: `roots/list`
  (advertises the trusted workspace folders) and `elicitation/create` (`mcpElicit.ts` — the server asks
  the user for input, rendered as an in-chat card via the `uiPrompt` host↔webview bridge).
- **Tool calls sent as text** (`textToolCalls.ts`): a backend sometimes passes a model's own
  tool-call markup through as plain text — in the answer or in the reasoning — with
  `finish_reason: stop` and no `tool_calls` (seen with Gemma 4 via OpenRouter). After each model
  call `adoptTextToolCalls` turns that markup (Gemma `<|tool_call>call:NAME{…}<tool_call|>`,
  Hermes/Qwen `<tool_call>{json}</tool_call>`) back into calls, so the loop runs them instead of
  ending the turn with the markup as the reply. Only tools that were offered and arguments that
  parse completely are adopted; anything else stays as text.
- **Images from tools** (`toolImages.ts`): a tool returns a string or `{ text, images }`. `fs_read`
  (file sniffed by magic bytes, not by extension), `web_fetch` (`webFetchTool.ts`, image
  content-type) and MCP `image` blocks return JPEG/PNG/WebP/GIF up to 8 MB. The image is stored in
  the `.attach` sidecar as an attachment of the `tool` message. A tool result is text-only on the
  wire of both backends, so `expandToolImages` strips those attachments and appends one `user`
  message carrying them after each run of tool results — on the live turn and on every history
  replay. A model whose backend reports no image input (`ModelInfo.vision === false`, OpenRouter)
  gets a note in the tool result instead; unknown (Ollama) is assumed able.

```mermaid
graph TD
  LLMc["LLM function calling"] --> HUB["ToolHub.schemas() / call()"]
  HUB --> BUILTIN["Built-in tools<br/>fs_* (workspace-confined) · web_fetch · …"]
  HUB --> MCPMGR["McpManager"]
  MCPMGR -. "isTrusted? else disabled" .-> GATE{Workspace Trust}
  GATE -- trusted --> SPAWN["spawn .mcp servers (stdio)"]
  GATE -- untrusted --> OFF["MCP disabled"]
```

---

## 7. Local engines

### Ollama (managed local models)

`ollama/manager.ts` can run a **self-contained Ollama**: it downloads the pinned binary
(`assets.ts`, SHA-256 verified) into globalStorage and runs `serve` on a free port —
independent of any system install. `registry.ts` talks to `/api/*`; the model explorer searches
the **Ollama library** (`library.ts`, default) or **Hugging Face** GGUF (`catalog.ts`), selected by
`jotflow.models.source`; `downloads.ts` is a persistent, observable download queue.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> downloading
  downloading --> done
  downloading --> error
  downloading --> cancelled
  downloading --> interrupted: VS Code closed
  error --> queued: retry
  interrupted --> queued: retry
```

Downloads run as a native `ollama pull` (with resume) or, when Hugging Face can't resolve the
`:quant` tag / the model is **split** into shards, fall back to downloading the `.gguf`(s) and
`ollama create` (import mode). A pre-flight probe and a runtime "400" backstop route broken
manifests to import automatically.

`library.ts` scrapes ollama.com (search / tags / model page — no public JSON API) for the Ollama
catalog: downloadable quants, **cloud variants** (`name:cloud`, registered via a stub `pull`), and
the model's README (converted to Markdown by `htmlMarkdown.ts`) + Context/Size. **Cloud models**
run remotely; the managed server proxies them once authenticated — the Ollama API key
(from SecretStorage, via **Set API Key**) is passed to `ollama serve` as `OLLAMA_API_KEY`.

### Piper (neural TTS)

`piper/manager.ts` bootstraps a self-contained Python (or system Python), a venv with
`piper-tts[http]`, and runs an **HTTP daemon** so the model stays resident. Curated voices
(per language, SHA-256 pinned) download on demand into globalStorage. The chat streams
sentence chunks and plays the returned WAV.

---

## 8. Webviews

The **chat editor** is a graph of **ES modules** (`<script type="module">`) under `src/webview/`
(esbuild-bundled to `media/dist/`), grouped by concern (each ≤500 lines, explicit `import`/`export`):

| Layer (`src/webview/`) | Modules | Role |
|---|---|---|
| `core/` | `vscode` · `icons` · `i18n` · `dom` | VS Code API handle, SVG icons, `t()`, DOM helpers + tooltips |
| `render/` | `markdown` · `mermaid` | Markdown renderer (memoized) · Mermaid render + pan/zoom viewer |
| `ui/` | `store` · `notifications` · `prompt` | single owner of `doc` · banners + summarizing indicator · the **confirm/elicit card** (tool confirmations + MCP elicitations over the composer) |
| `features/` | `tts` · `find` · `autocomplete` · `spell` · `btw` | read-aloud · find&replace · emoji/`@file` popups · spell overlay · the `/btw` side-question card |
| `chat/` | `message` · `conversation` · `composer` | one bubble · render + streaming + side panels · input/attachments/send |
| `panels/` | `config` · `models` | ⚙ params + voices · status + model selector + context-budget bar |
| `app/` | `protocol` · `main` | host→webview message dispatch · bootstrap + wiring |

The **entry** is `app/main.ts`; classic scripts that publish window globals
(`i18n.js` → `LangI18n`, `spell-engine.js`/`spell.js` → `LangSpell`)
load **first**, then the deferred module graph. **State has single owners**: `ui/store.js`
owns `doc`; `chat/conversation.js` owns the streaming/tool state; `chat/composer.js` owns the
send busy-state. The **protocol** dispatches host messages by calling feature functions — it
never mutates another module's state directly. A `src/webview/tsconfig.json` + `globals.d.ts`
type-check the whole graph (the webview has no runtime tests, so this catches
broken imports / undefined identifiers).

Other webviews stay single classic scripts: **model browser** (`models.js` + `models.css`),
and the small **voices / dictionary / compare** panels. Spell-check runs **in the webview**
(`nspell` + bundled hunspell dictionaries in `media/dict`), drawing a wavy underline on a
mirror "backdrop" behind the textarea. The model browser does its catalog search (Ollama library or
Hugging Face) and its README rendering **through the host** (it has no network); scraped content is
escaped / `sanitizeHtml`'d under the panel's strict CSP.

---

## 9. Internationalization

English is the key. Each language ships a `package.nls.<lang>.json` bundle (also VS Code's
manifest bundle). The **active** bundle is injected into webviews as `window.I18N_BUNDLE`; a
live language change re-pushes a fresh bundle so the UI re-translates without reload.
Supported: `en, es, pt, fr, de, it` (UI, spell-check, and Piper voices).

```mermaid
graph LR
  KEY["English string (key in code/HTML)"] --> TR["tr() / LangI18n.t()"]
  BUNDLE["package.nls.&lt;lang&gt;.json<br/>(active bundle)"] --> TR
  TR --> OUT["translated text"]
  SET["jotflow.language change"] -- "langChanged event → pushLang" --> BUNDLE
```

---

## 10. Security

- **Workspace Trust** is the gate for code execution: MCP servers, the **write tools** (`fs_write`/
  `fs_edit`/`fs_delete`/`fs_move`), the **`run_command` shell** (on by default but trusted-only and
  **confirmed per command** via an in-chat card — `jotflow.tools.shell: false` removes it), and the
  Piper **system-Python fallback** (a `python`/`py` resolved via `PATH`) are disabled in untrusted
  workspaces (`untrustedWorkspaces: limited`). Enabling **Tools** in an untrusted workspace nudges
  the user (warning + **Manage Trust** → `workbench.trust.manage`) up front, so tools don't fail
  mid-turn — trust itself is still granted only through VS Code's own UI.
- **Backend URL validation**: every configured `baseUrl` passes through `providers/baseUrl.ts`
  before use — malformed URLs and non-`http(s)` schemes are rejected, and attaching an **API key
  over plaintext `http` to a non-loopback host is refused** (the key would travel in cleartext).
- **Settings a repo must not control**: a repo's `.vscode/settings.json` is untrusted input. The two
  `baseUrl` settings (they decide where the API key and the conversation go) are `scope: machine`, so
  a workspace value is never read; `tts.piperPath`, `tts.piperModel` and `ollama.modelsPath` are in
  `restrictedConfigurations`, so a workspace value only applies once trusted (`manifest.test.ts`).
- **Path confinement**: filesystem tools resolve and `realpath`-check every path against the
  workspace roots (blocks `../` and symlink escape).
- **API keys** live in **SecretStorage** (encrypted), entered via a masked input command, not
  in plaintext settings. The **Ollama Cloud** key reaches only the loopback managed server as
  `OLLAMA_API_KEY`; it is never sent over the network by the extension nor exposed to the webview.
- **Scraped catalog content** (ollama.com search/tags/README) is fetched over a fixed host
  (encoded paths → no SSRF), HTML-escaped, and the README is tag-stripped → re-rendered →
  `sanitizeHtml`'d, with the model browser's strict CSP as the backstop.
- **Network** goes through `http.ts` (respects `http.proxy` / env proxy). Binaries (Ollama,
  Piper, voices, GGUFs) are **SHA-256 verified** before use (fail-closed). `web_fetch` blocks SSRF:
  it validates the resolved IP **at connect time** (anti DNS-rebinding) and re-checks the host at
  every redirect hop.
- **Webview CSP**: scripts are **nonce-locked** (`script-src 'nonce-…' 'strict-dynamic'`, no
  inline/eval). `'strict-dynamic'` lets the nonce'd module entry (`app/main.js`) statically
  import the rest of the graph (imports carry no nonce); the lazily-loaded Mermaid bundle is
  injected with that nonce. `style-src` keeps `'unsafe-inline'` **only** for Mermaid's generated SVG
  (per-node `style=` attributes a nonce/hash can't cover) — the extension's own DOM no longer relies
  on it (the one inline-style use, the download bar, sets its width via the CSSOM). Diagrams render
  with `securityLevel: 'strict'`.

---

## 11. Build & packaging

- All hand-written source lives under `src/`, split by runtime: `src/host/**` (Node), `src/webview/**`
  (browser sandbox), `src/shared/**` (pure, isomorphic). TypeScript (`src/host/**` + `src/shared/**`
  → `out/**`) via `tsc` (type-check + `node:test`); ESLint. The code carries **no `any`-as-a-type** —
  external JSON / VS Code boundaries use `unknown` with explicit narrowing or a named `Raw*`/response
  interface, so a typo on a parsed shape is a compile error.
- The shipped extension host is **bundled with esbuild** (`npm run bundle` → a single minified
  `dist/extension.js`, `main`; `undici` inlined, `vscode` external). `.vscodeignore` then excludes
  `out/`, `node_modules/` and `src/` from the `.vsix` (T12 — a small, fast package).
- The webview is **also bundled with esbuild** (`npm run build:webview` → `media/dist/`: `app.js`
  for the chat module graph + one IIFE per classic/standalone panel + `spell-engine.js`, plus the
  `mermaid` UMD copied verbatim from its pinned npm dev dependency). Source is `src/webview/**`; only
  `media/` (CSS, images, `dict/` data, and the generated `dist/`) is served to the webview via
  `asWebviewUri`. `media/dist/` is git-ignored and built on dev/publish — no `.js` is committed.
  Type-checking is a separate gate, not emitted: `npm run typecheck:webview`
  (`tsc -p src/webview/tsconfig.json`, `checkJs` + `globals.d.ts`).
- Packaged with `@vscode/vsce`; published from `master` by a **manual** GitHub Actions
  workflow (`.github/workflows/release.yml`) gated by a `marketplace` environment approval.
  The published version is `package.json`'s `version` (idempotent — re-publishing an existing
  version is a no-op).

---

## Where to start reading

1. `src/host/extension.ts` — `activate()` and the `ChatEditorProvider` wiring; then
   `src/host/messageRouter.ts` (dispatch), `src/host/chatOps.ts` (turn ops), `src/host/inference.ts` (the loop).
2. `src/host/providers/types.ts` + `index.ts` — the LLM abstraction.
3. `src/host/chatDocument.ts` — the `.chat` data model.
4. `src/webview/app/main.ts` — the chat webview entry; then `src/webview/app/protocol.ts` and the
   `core/ → render/ → ui/ → features/ → chat/ → panels/` module layers.
