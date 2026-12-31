# Jotflow

**Chat with local (and remote) LLMs right inside VS Code — LM Studio style.** Bring your own
models and keys, keep every conversation as a versionable file, and use tools, embedded model
management and neural text‑to‑speech without leaving the editor.

![Jotflow in action](https://raw.githubusercontent.com/enavarre-cl/jotflow/master/media/vid1.gif)

## Why Jotflow

- 🔒 **Local‑first & private** — runs against your own LLM (Ollama, embedded or your own server), your keys live in
  VS Code SecretStorage, the managed server binds to `127.0.0.1`, and there is **no telemetry**.
- 🧩 **Three backends, one UI** — **Ollama** (local), **OpenRouter** and **Venice** (hosted models),
  switchable per conversation.
- 📄 **Conversations as files** — each chat is a human‑readable `.chat` (config + history) you can
  diff, version and share.
- 🦙 **Models, batteries included** — manage an embedded Ollama and browse/download models from the
  **Ollama library** (default) or **Hugging Face** GGUF repos, without installing anything.
- 🔧 **Agentic tools** — workspace filesystem + MCP servers (function calling) on every backend.
- 🗣️ **Read aloud** — system voices, self‑contained neural **Piper**, or **Chatterbox** voice
  cloning (clone a voice from a short clip and read messages in it).

## Features

| Sidebar — Engines · Models · Voices · Dictionary, with a `.chat` open | Chat with the **Reasoning** & **Tools** panels |
|:---:|:---:|
| ![Jotflow sidebar](https://raw.githubusercontent.com/enavarre-cl/jotflow/master/media/img3.png) | ![Reasoning and Tools panels](https://raw.githubusercontent.com/enavarre-cl/jotflow/master/media/img2.png) |
| **Per‑conversation settings (⚙)** — backend, model, sampling, read‑aloud | **Jotflow settings** in VS Code |
| ![Per-conversation settings panel](https://raw.githubusercontent.com/enavarre-cl/jotflow/master/media/img1.png) | ![Jotflow settings in VS Code](https://raw.githubusercontent.com/enavarre-cl/jotflow/master/media/img4.png) |

- 💬 **Streaming** responses, token by token, with a **Stop** button (keeps what was streamed so far)
  and auto‑save after each turn. A **loop guard** cuts a model stuck repeating itself
  (`la la la la …`) and drops the repeated run.
- 💭 **`/btw` side questions** — type `/btw <question>` in the composer to ask something about the
  conversation **without adding it to the conversation**: the answer streams into a card over the
  composer (no tools, one reply) and is never written to the `.chat`, so it doesn't cost context on
  later turns. It works **while a response is still streaming**. Dismiss with **×** / `Esc`.
- 🎨 **Drawing mode** (Venice and OpenRouter) — the picture button in the composer turns the chat
  box into a drawing box. The chat's own model writes the **scene** (what the conversation looks
  like right now) and from it the **image prompt**, in the form the chosen image model reads
  (sentences, keywords or anime tags) — with a **negative prompt** for the models that use one; all
  are editable and can be written again. Send draws
  it. Then type **what to change** and send: the chat's model looks at the drawing, reasons, and
  rewrites the prompt before it is drawn again. Drawings appear under the last message, are stored
  next to the chat (`.attach`) and are **never part of the conversation sent to the model**. The
  **Drawing** panel (palette button, top bar) holds the drawing model and the **standing
  instructions** (style, what to show, what to leave out), inline and/or in `.md` files.
- 🧠 **Reasoning / thinking** and **Tools** panels for models that expose them — each panel's
  **open/closed state is remembered per conversation** (saved in the `.chat`), so closing one keeps it
  closed even while the next answer streams its reasoning or tool calls.
- 📊 **Markdown + Mermaid** in chat bubbles: ` ```mermaid ` blocks render as diagrams with a
  GitHub‑style viewer — pan pad, zoom (pinch / `Ctrl`·`⌘`+wheel), **fullscreen** and **copy‑as‑image**.
  The library is lazy‑loaded only when a chat contains a diagram.
- 🦙 **Embedded Ollama** + **model explorer** (Ollama library by default, Hugging Face GGUF optional
  via `jotflow.models.source`): capability badges, quantization options and **downloads with
  progress** (shows size and free disk space first; retry/cancel).
- 🔧 **Tools (function calling)**: native **workspace filesystem** + **MCP servers** — agentic loop.
- 🗣️ **Read aloud (TTS)**: system voices (Web Speech), neural **Piper** (local, managed daemon), or
  **Chatterbox (Resemble AI)** with **zero‑shot voice cloning** — create a voice by cloning a short
  sample from a **local audio/video file** (ogg · mp4 · mp3 · wav) with a start/end trim, and read
  messages aloud in it. Each cloned voice carries its language (multilingual). On **Apple Silicon** it
  runs a fast 4‑bit model via MLX; other platforms use PyTorch.
- 🎛️ **Engines panel**: install / start / stop / delete each local engine (Ollama · Piper ·
  Chatterbox) from one view, with download sources, a live progress bar and the RAM each engine uses.
- 🔎 **Find & replace in chat** (`Ctrl/Cmd+F` find · `Ctrl/Cmd+H` replace), 🔍 **zoom** (`Alt`/`Option` + wheel,
  **remembered per conversation**), 🌳 **fork**, 🕓 **compare versions**,
  ♻️ **regenerate / continue / merge / edit / delete** messages.
- 🎚️ **Collapsible settings (⚙)** — the per‑conversation parameters are grouped into foldable
  sections (Response · Context · Capabilities · Sampling · Engine · Read aloud), **collapsed by
  default** with the system prompt open; the open/closed state is **remembered per conversation**.
- 🖼️ **Attachments** (images & documents) and **image generation** — image‑output models on
  OpenRouter (e.g. *flash‑image* / "nano‑banana") render their images inline (copy / save to disk).
- 📎 **`@file` mentions** in the composer **and when editing a message**: type `@`, pick a workspace
  file, insert its full path.
- 🧾 **Export** to standalone HTML / PDF.
- 🧮 **Context management**: auto‑summarize when context fills up, or send only the last *N*
  messages — both shown visually in the chat.
- 🧱 **Layered system prompt**: an open inline base plus **multiple ordered `.md` files** (⚙ panel) —
  resolve them from a **path/glob** (e.g. `systems/*.md`) with **Refresh**, or add individual files;
  **reorder** them and **toggle** any layer on/off. Refresh is additive (keeps your order, appends new
  matches, never drops). At inference time the base and every enabled layer are concatenated, in order,
  into the prompt that is sent.
- 🌍 **6 languages** (UI, spell‑check and TTS): English, Spanish, Portuguese, French, German,
  Italian — switchable live, with a personal spell‑check dictionary per language.

## Backends

Configure any of these per conversation (in the ⚙ panel) or as the default in Settings:

| Backend | Endpoint / notes |
| --- | --- |
| **Ollama** | A local Ollama server (`http://localhost:11434`) **or the extension's own managed server** |
| **OpenRouter** | Hosted models via `https://openrouter.ai/api/v1` |
| **Venice** | Hosted models via `https://api.venice.ai/api/v1` — private and uncensored models, among others. Venice's own system prompt is switched off: the chat's system prompt is the only one sent |

## Quick start

1. Install **Jotflow** from the Marketplace.
2. Command palette (`Cmd/Ctrl+Shift+P`) → **“Jotflow: New chat”** → choose where to save the
   `.chat` file.
3. Pick a backend in the ⚙ panel and start chatting.

> Use the **embedded Ollama** (or have your own Ollama server running) — or use **OpenRouter** or **Venice**
> with an API key.
>
> Set an API key with **“Jotflow: Set API Key (secure)”** — it's stored encrypted in VS Code
> SecretStorage (there is no plain-settings option).

## Local models (embedded Ollama)

Jotflow can manage its **own Ollama server** without you installing anything:

- The **Jotflow** sidebar groups everything into sections: **Engines** (Ollama / Piper / Chatterbox —
  manage them from the **gear** (⚙) in the Engines view: install/start/stop/delete with a live
  progress bar and RAM usage), **Models** (local models + downloads), **Voices** (grouped by engine ›
  language › voice) and **Dictionary**.
- The **＋** button opens an **LM Studio‑style explorer**. By default it browses the **Ollama
  library**; set `jotflow.models.source` to `huggingface` to search **GGUF** repos on Hugging Face
  instead. It shows capability badges, quantization options and **downloads with progress**, and
  renders each model's README (with its benchmarks table) and headline **Context / Size**.
- **Cloud models** (e.g. `gemma4:cloud`, `kimi-k2.7-code:cloud`) are flagged ☁ and offer **Register**
  (pulls a tiny stub, no weights) so you can pick them in chat — inference runs on Ollama Cloud.
  Set an Ollama API key via **“Jotflow: Set API Key”** (stored encrypted in SecretStorage).
- On first use it downloads the Ollama binary (SHA256‑verified, fail‑closed) into your global
  storage; the server runs only on `127.0.0.1`. Configure under *Settings → Jotflow → Ollama*.

## `.chat` files

Each conversation is a **`.chat`** file (human‑readable JSON) storing the **inference config + full
history**. Opening it shows the chat UI; everything is persisted in the file, so it is
git‑versionable. The system prompt is an **open inline base plus any number of ordered `.md` layers**
(`systemPromptFiles`): at send time the base and every enabled layer are concatenated in order to
build the prompt — so you can keep a shared persona/rules in reusable files, reorder them, and toggle
one off without deleting it. Each layer is confined to the workspace (the `.chat`'s folder or any
workspace root). View preferences travel with it too (`ui`) — whether the **Reasoning / Tools**
panels are open, which **⚙ settings sections** you left expanded, and the chat **zoom** level.

## Tools (function calling)

With **Tools** on (⚙, available on every backend), the model can call tools in an agentic loop:

- **Workspace filesystem & helpers** (native, no setup): `fs_list`, `fs_read`, `fs_write`,
  `fs_edit` (exact-text patch — cheaper/safer than a full rewrite), `fs_delete`, `fs_move`,
  `fs_glob`, `fs_search`, plus `editor_context`, `web_fetch`, `get_datetime` and `temp_dir`. File
  tools are **confined to the workspace folder** (resolved + `realpath`‑checked against symlink
  escape) and never touch `.git/`, `.vscode/` or the MCP configs. `temp_dir` returns a private
  **scratch directory outside the workspace** (`/tmp/jotflow-…`) for throwaway files that must not
  touch the project — bounded to that dir only, and cleaned up on close.
- **Tools can return images.** `fs_read` on a JPEG, PNG, WebP or GIF, `web_fetch` on an image URL,
  and MCP tools that return an image hand the picture to the model, so it can look at it (up to
  8 MB per image). The model must accept image input; if OpenRouter lists it as text-only, the tool
  result says the image could not be shown instead of failing the request.
- **Shell** (`run_command`, **on by default**): runs a shell command in the workspace root. It's
  arbitrary code execution, so it only runs in a **trusted workspace** and shows a **confirmation
  card for each command** (skip with `jotflow.tools.shellAutoApprove`, or remove the tool with
  `jotflow.tools.shell: false`).
- **MCP servers**: define them in a **`.mcp/`** folder (one `*.json` per server) or a **`.mcp.json`**
  at the workspace root. Each server's tools are exposed as `server__tool`. Jotflow advertises your
  **workspace folders as MCP roots** (plus a server's own `cwd`), so servers know which directories to
  operate within — re-advertised if the folders change. A server can also **elicit** input from you
  mid-task (a confirmation or a small form, rendered as a VS Code prompt); set
  `jotflow.mcp.autoAcceptElicitations` to skip the dialog on plain yes/no confirmations.

The loop runs up to `jotflow.tools.maxIterations` rounds per turn (default **8**; **`0` = unlimited**,
ending only when the model stops requesting tools or you press Stop).

> MCP servers and `fs_write` only run in a **trusted workspace**. Enabling **Tools** (⚙) in an
> untrusted folder prompts you to **Manage Trust** up front, so tools don't fail mid-turn.

## Privacy

- Your **API keys** are stored **only** in VS Code **SecretStorage** — never in plain settings.
- The managed Ollama server and the Piper / Chatterbox TTS daemons bind to **`127.0.0.1`** only.
- **No telemetry** — Jotflow does not phone home. Network traffic goes only to the LLM backend
  you configure and, on demand, to Hugging Face / PyPI to download models and the TTS engines.
  Chatterbox voice cloning uses a **local audio/video file you pick** — no external download.

## Configuration

Settings under `Settings → Jotflow`:

> **API keys are not settings.** Set them with the **Jotflow: Set API Key** command — they are stored
> encrypted in VS Code SecretStorage, never in `settings.json` (which would sync in plaintext).

| Setting | Default | Description |
| --- | --- | --- |
| `jotflow.provider` | `ollama` | Default backend: `ollama`, `openrouter` or `venice` |
| `jotflow.language` | `auto` | UI language: `auto`, `en`, `es`, `pt`, `fr`, `de`, `it` |
| `jotflow.models.source` | `ollama` | Where the model explorer searches: `ollama` (library) or `huggingface` (GGUF) |
| `jotflow.ollama.baseUrl` | `http://localhost:11434` | Ollama server URL (used when `managed` is off). User settings only — ignored in a workspace's `.vscode/settings.json` |
| `jotflow.ollama.managed` | `true` | Use the extension's own downloaded Ollama server |
| `jotflow.ollama.port` | `0` | Managed server port (`0` = pick a free one) |
| `jotflow.ollama.modelsPath` | _(empty)_ | Optional `OLLAMA_MODELS` path |
| `jotflow.ollama.maxConcurrentDownloads` | `2` | Parallel model downloads |
| `jotflow.openrouter.baseUrl` | `https://openrouter.ai/api/v1` | OpenRouter endpoint. User settings only — ignored in a workspace's `.vscode/settings.json` |
| `jotflow.openrouter.vendors` | _(empty)_ | Filter OpenRouter models by vendor (prefix before `/`) |
| `jotflow.openrouter.customModels` | _(empty)_ | Extra model ids to add even if the API doesn't list them |
| `jotflow.openrouter.sort` | _(default)_ | Provider routing preference (`throughput` / `latency` / `price`) |
| `jotflow.venice.baseUrl` | `https://api.venice.ai/api/v1` | Venice endpoint. User settings only — ignored in a workspace's `.vscode/settings.json` |
| `jotflow.temperature` | `0.7` | Sampling temperature |
| `jotflow.maxTokens` | `2048` | Max tokens (`-1` = unlimited) |
| `jotflow.stopOnRepetition` | `true` | Cut a response once the model gets stuck repeating itself (answer, thinking or tool call); the text before the loop is kept |
| `jotflow.tools.maxIterations` | `8` | Max agentic tool-loop rounds per turn (`0` = unlimited) |
| `jotflow.tools.maxReadBytes` | `100000` | Max bytes returned by the native `fs_read` tool (`0` = unlimited) |
| `jotflow.debug.captureStreams` | `false` | Debugging: save each model request and the raw stream of its response to a local file (see **Output → Jotflow** for the folder). Contains chat content; never the API key |
| `jotflow.mcp.autoAcceptElicitations` | `false` | Auto-accept **confirmation** prompts from MCP servers (yes/no) without a dialog; data requests still ask |
| `jotflow.tools.shell` | `true` | The `run_command` shell tool (**arbitrary code execution**; trusted workspace + per-command confirmation card) |
| `jotflow.tools.shellAutoApprove` | `false` | Run `run_command` commands **without** the confirmation dialog (**dangerous**) |
| `jotflow.tts.chatterboxModel` | `multilingual` | Chatterbox model: `multilingual` (23 languages) or `english` (lighter). Ignored on Apple Silicon (always the MLX multilingual model) |
| `jotflow.tts.chatterboxDevice` | `auto` | Compute device for the PyTorch Chatterbox backend: `auto` / `mps` / `cuda` / `cpu` |
| `jotflow.tts.chatterboxExaggeration` | `0.5` | Chatterbox emotion/intensity (0–1) |

## Third‑party components & licenses

Jotflow is **MIT** licensed. It bundles or downloads third‑party components under their own terms:

| Component | When | License |
| --- | --- | --- |
| Hunspell dictionaries (`media/dict/{en,es,pt,fr,de,it}.*`) | bundled | each under its own license (see the matching `media/dict/<lang>.LICENSE`) |
| [`nspell`](https://github.com/wooorm/nspell) | bundled (spell engine) | MIT |
| [Mermaid](https://github.com/mermaid-js/mermaid) (npm devDep → `media/dist/mermaid.min.js`) | prebuilt UMD copied at build (diagram rendering, lazy‑loaded) | MIT |
| [Piper](https://github.com/OHF-Voice/piper1-gpl) (`piper-tts`) | **downloaded at runtime** for neural TTS | **GPL** |
| [Chatterbox](https://github.com/resemble-ai/chatterbox) (`chatterbox-tts` / [`mlx-audio`](https://github.com/Blaizzy/mlx-audio) on Apple Silicon) | **downloaded at runtime** for voice‑cloning TTS | MIT |
| ffmpeg ([`imageio-ffmpeg`](https://github.com/imageio/imageio-ffmpeg)) | downloaded at runtime (trim a local file into a cloned-voice reference clip) | LGPL |
| [Ollama](https://ollama.com) | **downloaded at runtime** (managed server) | MIT |
| Python (astral‑sh build‑standalone) | downloaded at runtime (for Piper / Chatterbox) | PSF / per upstream |

> The neural TTS engines (Piper, Chatterbox) and their Python deps are fetched on demand from PyPI /
> Hugging Face; they are **not** shipped inside the extension package. Piper is GPL.

## Changelog

Recent highlights — every release is in [CHANGELOG.md](CHANGELOG.md):

- **3.3** — Drawing mode: draw the scene of a chat with an image model of Venice or OpenRouter, and
  correct the drawing in rounds.
- **3.2** — Venice as a third backend, next to Ollama and OpenRouter.
- **3.1** — Tools can show images to the model. Fixes: model list stuck on "Loading…", replies
  hidden in the reasoning panel, tool calls shown as text.
- **3.0.1** — Security fix: a repository's settings can no longer redirect your API key. Please update.
- **3.0** — `/btw` side questions. Backends are now Ollama and OpenRouter only (breaking).

## Contributing

See [ARCHITECTURE.md](ARCHITECTURE.md) for a tour of the codebase (extension host ↔ webviews,
providers, the agentic loop, local engines, i18n and security) with diagrams.
Development conventions are in [BEST-PRACTICES.md](BEST-PRACTICES.md).

## License

Released under the MIT License.
