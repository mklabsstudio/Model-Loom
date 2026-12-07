# Model Loom

**A desktop workspace for AI agents, built on the unmodified Claude Agent SDK and Codex app-server.**
Run the Claude Code agent with Claude or with any local or online model, join several models into one team,
and get code, images, video and audio in the same chat.

> **Claude Code is not modified.** Model Loom installs the official
> [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) package from
> npm at a pinned version, together with the Claude Code CLI binary it ships, and drives it only through the
> SDK's public API: `query()`, hooks, permission callbacks, MCP servers and an appended system prompt. The agent
> loop, the tools, permissions, compaction and session files are Claude Code's own. Models that are not
> Anthropic's are reached through small loopback relays in Model Loom's own process, which forward HTTP requests
> (or translate them, for OpenAI-style APIs); the SDK and the CLI binary stay exactly as published.

> **Codex CLI is not modified either.** The pinned official `@openai/codex` package runs through its native
> app-server; Model Loom provides configuration, UI and a tool bridge without patching the executable.

Model Loom is an independent project, not made or endorsed by Anthropic or OpenAI. Its code is under the MIT License
([LICENSE](LICENSE)); the software it uses keeps its own licenses ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## What it does

- **Both API types: Claude and OpenAI.** Each AI in Settings → AI is set to the Anthropic (Claude Messages API)
  or the OpenAI-compatible (Chat Completions) API, so both kinds work side by side, in one team as well.
- **Native Codex through your ChatGPT account.** Sign in, add models, and run standalone or Multi AI chats
  through the official Codex app-server, without an API key. Streaming, app tools, permissions, stop,
  follow-up messages, native thread resume and saved history use the same chat interface.
- **Any model behind Claude Code.** Anthropic models through the Claude Code sign-in (`claude auth login`) or an
  API key; any Anthropic-compatible server (Unsloth Studio, llama.cpp, LM Studio, Strata); OpenAI-compatible
  APIs (OpenAI, OpenRouter, Ollama, vLLM) through a translating relay. Models on your local network work too.
- **Multi AI teams.** Give each model roles: planning, text, code, review, testing, research, design, docs,
  translation, images, video, speech, transcription, music. The planner leads the chat and hands each step to
  the member that owns it through a `delegate` tool; every member keeps its own Claude Code session or Codex thread for the
  whole chat. See [Multi_Readme.md](Multi_Readme.md).
- **Images, video and audio in the chat.** Generate and edit images (edit, inpaint, outpaint, upscale), make
  video clips, speech and cloned voices, transcripts and subtitles, music and sound effects with the models on
  your servers (images also from ComfyUI with a checkpoint or FLUX.2/FLUX.3 model), in a Multi AI chat (a chat with one AI does not get these tools; a ChatGPT chat still draws with
  ChatGPT's own image generation). The files are saved in the project and shown in the chat. Each image
  generation is logged in the project's `.model-loom/images.jsonl` (prompt, seed, model, files), so later images
  can avoid repeating earlier ones; `generate_image` also takes `seed`, `negative` (models with a negative
  prompt) and `quality` (GPT-Image).
- **A workspace around the agent.** Chats per project folder; another git branch runs in its own worktree;
  a side panel with a terminal, the uncommitted diff, a browser the agent can drive, and the files it wrote.
  Messages sent while the agent works reach it at its next step. Chats keep running in the tray.
- **No background model warm-up.** Opening saved chats and changing their selected model do not prepare or compress history. Context preparation starts on Send or explicit `/compact`.
- **Context and limits you can see.** The context window is read from the model server; a card shows what
  fills it and where the chat will compact. Per-AI token budgets and requests per minute or day.
  **Compress for AI** moves a long chat to a model with a smaller window
  ([Readme_CompressChat.md](Readme_CompressChat.md)).
- **Skills, rules and plugins.** A built-in skill for every role, rules appended to the system prompt, and
  individual external skills or agents per chat, without touching your Claude Code setup.
- **Guards for weaker models.** Tools follow each model's roles; a lead that does not own code cannot write it;
  a loop of identical tool calls is refused and then stopped; a turn that only announces its next step is sent
  back to do it.
- **Ten interface languages:** English, Ukrainian, German, Spanish, French, Italian, Korean, Polish, Portuguese,
  Turkish.

## How it works

```
Model Loom (Electron)
  ├─ Claude Agent SDK query() ── Claude Code CLI, unchanged
  │    ├─ Anthropic API ......................................... directly
  │    └─ 127.0.0.1 relay ── Anthropic-compatible or OpenAI-compatible server
  └─ native Codex app-server ── ChatGPT account
       └─ Model Loom tools, MCP bridge, permissions, streamed events and UI history
```

A Multi AI member runs on its selected engine with its own session/thread; image, video and audio requests go from
Model Loom's MCP tools straight to the model servers.

## Requirements

- macOS on Apple Silicon, or Windows 10/11 x64. Linux is not packaged.
- A model: an Anthropic account or API key, or any server above. The Claude Code CLI comes with the SDK package;
  nothing else needs to be installed.
- To build: Node.js 24 and npm. On macOS also the Xcode Command Line Tools (`xcode-select --install`), since
  node-pty is rebuilt for Electron. Windows needs no compiler: node-pty's prebuilt binaries are used.

## Build it yourself

```sh
git clone https://github.com/<owner>/model-loom.git
cd model-loom
npm ci
```

### macOS (Apple Silicon)

```sh
npm run app     # run from source as its own macOS app
npm run dist    # → dist/mac-arm64/Model Loom.app
```

Install the build (quit a running Model Loom first):

```sh
rm -rf "/Applications/Model Loom.app" && cp -R "dist/mac-arm64/Model Loom.app" /Applications/
```

- `npm run app` starts it through LaunchServices, so macOS asks Model Loom itself for Local Network access
  (needed for a model server on 192.168.x.x). `npm start` runs it as a child of the terminal and inherits that
  terminal's access; from a terminal without it, LAN requests fail with EHOSTUNREACH. `postinstall` adds the
  Local Network usage string and an own bundle ID to the development Electron app; without them macOS never asks.
- On the first connection to a LAN server macOS asks for Local Network access; allow it. The first launch may ask
  once for keychain access to the stored API keys ("Model Loom Safe Storage"); choose Always Allow. Settings,
  skills, rules and chats stay in `~/Library/Application Support/Model Loom`.
- The build (electron-builder, config under `build` in `package.json`) rebuilds node-pty for the bundled Electron
  and unpacks it and the Claude Code CLI binary from the asar archive. `scripts/macos-after-pack.mjs` gives the
  app a fixed LC_UUID (so a rebuild keeps the Local Network grant) and signs it with the first "Apple
  Development" / "Developer ID Application" certificate in the keychain, `AGENT_DESK_SIGN_IDENTITY` if set, else
  ad-hoc. An ad-hoc signed app runs, but macOS may not keep its Local Network grant. The app is not notarized:
  copied to another Mac, it needs right-click → Open the first time.

### Windows (x64)

```sh
npm start           # run from source
npm run dist:win    # → dist/Model-Loom-Setup-0.3.3.exe (NSIS installer) and dist/win-unpacked
```

`dist:win` skips electron-builder's native rebuild (`-c.npmRebuild=false`): node-pty ships N-API prebuilds for
win32-x64 that load in any Electron, so no Python or Visual Studio is needed. The installer is not code-signed,
so Windows SmartScreen may ask for confirmation (More info → Run anyway). API keys are stored with DPAPI for the
Windows account.

### Tests

```sh
npm run check                                                      # syntax of every source file
node --experimental-test-module-mocks --test tests/*.test.mjs      # all tests
npx electron tests/preview-smoke.cjs /absolute/path/to/app.asar     # packaged preview and keyboard checks
```

## Using it

- **New session**: pick the folder (recent folders or Choose folder…) and, in a git repository, the
  branch. Another branch than the checked-out one runs in its own worktree under
  `~/.agent-desk/worktrees/`, so your checkout is not switched.
- **Composer**: `+` attaches files (images go to the model, other files as paths the agent reads);
  you can also drop files on the window or paste images. The chip next to it is the permission mode.
  The ring on the right is the context window in use (hover for the breakdown).
- **Image preview**: use `←` / `→` to switch between images in the chat or attached images, or between
  images in the current Files folder, on macOS and Windows. Right-click media in the preview for file actions;
  images also support copying and saving a copy. `Esc` closes the menu first, then the preview.
- **Thinking and tool calls**: collapsed rows use compact, muted text. Click the arrow to expand reasoning,
  inputs and results. Running and failed calls keep visible status indicators.
- Messages sent while the agent works reach it at its next step.
- **Anthropic account**: `claude auth login` in the panel's terminal signs Claude Code in on Anthropic's own page;
  Model Loom then shows the account in Settings → AI, and **Add models…** turns its models into AIs (no address,
  no key). Model Loom has no sign-in of its own and never sees the credentials. Anthropic's terms for apps on the
  Agent SDK prefer API keys (code.claude.com/docs/en/legal-and-compliance).
- **Tray**: closing the window keeps Model Loom in the tray (the menu bar on macOS) with its chats running; the
  tray menu opens the window or quits. On Windows the window has no menu bar.
- **Codex / ChatGPT account** (Settings → AI, below Anthropic): **Sign in with ChatGPT** opens OpenAI's official
  OAuth page in the system browser. The bundled, pinned `@openai/codex` CLI owns the localhost callback, token
  refresh and credential storage; Model Loom receives only signed-in state, email and plan. **Cancel sign-in**
  stops a pending login. Once signed in, **Add models…** loads the visible model catalog from Codex (with
  pagination); tick models and press **Add** to save them in the AI list. Already saved Codex models are
  hidden from the picker; saving a selection is atomic and cannot create duplicates. Deleting a Codex AI makes
  its model available to add again. Names and IDs come from
  Codex rather than a hard-coded catalog; actual inference access still depends on the account and plan.
  These AIs retain the distinct `codex` engine when edited and never use the Anthropic relay or account.
  **Sign out** removes this installation's cached login and its Codex AIs, pruning affected teams; Anthropic
  AIs are independent. Codex models run through native app-server threads in standalone chats and Multi AI teams.
  App tool calls (including image/media tools) use the same permissions and role checks as other AIs. Native
  file/shell tools are restricted; controlled Model Loom Read/Write/Edit/Bash tools perform project actions.
  Local chat display history is in `<userData>/codex-chats`, with native conversation state in `<userData>/codex`.
  Rename, archive, delete and turn-boundary forks are supported. Switching between Codex and Claude engines keeps the chat interface and transfers the active history
  on the next send. Oversized history is compressed with the shared **Compress for AI** algorithm;
  native Codex overflow safeguards remain available during long turns.
  The separate Codex home is `<Model Loom userData>/codex` (`~/Library/Application Support/Model Loom/codex`
  on macOS). It does not reuse `~/.codex` or its credentials. `cli_auth_credentials_store="keyring"` is required:
  macOS Keychain / Windows Credential Manager protect tokens at rest. There is no `auto`/plaintext fallback;
  unavailable secure storage causes an error. Effective storage/login configuration is checked before use.
  Passwords, OAuth URLs and tokens never cross the renderer bridge or enter Model Loom's settings file.
  Local Codex state/logs are ordinary files, so this protection applies to credentials, not the entire folder.
  See [Codex authentication](https://learn.chatgpt.com/docs/auth). To verify native storage with a random,
  invalid test credential (written, reloaded in a fresh process and removed), run `node scripts/verify-codex-keyring.mjs`.
- **Compress for AI** (right-click a chat): a new chat for an AI with a smaller context window (a local model
  that cannot take a 1M-token chat). Thinking, images and long tool output are cut first; then that AI summarizes
  the rest part by part, and the newest turns stay word for word, so the new chat starts at about 40% of that AI's
  window. Needs the AI's context window (Settings → AI → Limits). The original chat stays as it is. Switching a
  chat to an AI that sees less than it holds offers the same. See [Readme_CompressChat.md](Readme_CompressChat.md).
- **Header**: the three-line menu on Windows and Linux (File, Edit, View, Go, Help), sidebar toggle (`⌘B` / `Ctrl+B`),
  back/forward chat navigation, and a chat title that opens search.
  The icons on the right open or close the side panel: Overview (environment, context, connectors, files the agent
  wrote), Terminal (your shell in the session folder), Changes (uncommitted diff; the `+N −M` badge in
  the header opens it), Browser (also driven by the agent through its `browser_*` tools), Files.
  Links in the chat open in that Browser (⌘-click: the system browser). Browser servers from your own Claude Code
  setup (a plugin's chrome-devtools, Playwright, Puppeteer, Claude in Chrome) are turned off in Model Loom's
  chats, since they open Chrome in a window of its own.
- **Settings → Multi AI** (opens with two or more AIs): joins several AIs in one chat, each with roles;
  the one with Planner leads and hands the other roles' work to their AIs. See [Multi_Readme.md](Multi_Readme.md).
  Overview → Context lists each member's own usage. Rows start collapsed; opening another member closes
  the previous breakdown. The list scrolls within a limited height, and members show their context after answering.
  Local model windows are read from the active server (Unsloth status or llama.cpp `/props`), with a model-list
  fallback. The SDK is updated per AI, including after a server loads a model on its first request. A smaller
  limit set in Model Loom wins. Below 64k, replies are capped at a quarter of the window (at most 8192 tokens)
  so the default 32k reply reserve does not exceed the model's context. Unavailable server windows are labeled
  as SDK estimates; model catalog sizes are labeled separately from the active runtime window.
- **Settings → Skills / Rules**: skills load when a task matches; rules are appended to the system
  prompt of new sessions. Model Loom ships a skill for every Multi AI role: planning
  (`compact-description`), text (`writing`), code (`code-correctness`), images, video and audio
  (`image-generation`, `video-generation`, `audio`), review (`review-diff`), testing (`fix-bug`), research
  (`data-analysis`), design (`web-site`) and docs (`documentation`), from `src/builtin-skills/` and `src/skills.js`.
  Each is written once into Settings → Skills; an edited or removed one stays as the user left it.
  Only names and descriptions load initially. **Prefer** adds a reminder to consider a skill; its full
  instructions still load through `Skill` only when relevant. Runtime plugin copies omit the old injecting
  skill-router hooks while retaining file checks.
- **Settings → Plugins**: with standard Claude Code plugins and skills off, select individual external skills
  and agents for new Model Loom chats; global plugins are then disabled in the session overlay. Selected items and their resources are
  copied into an app-managed runtime plugin; Claude Code's settings and original plugins stay intact.
  Selected subagents are available in standalone chats; Multi AI continues to route work through `delegate`.
- A foreground `sleep` over 15 s is refused with what to do instead (background run or an `until` loop).

## Settings

- **Standard Claude Code plugins and skills** (on by default): sessions load the project's, the user's and the
  enabled plugins' skills, agents and hooks as Claude Code does, next to Model Loom's own skills. Off: only
  Model Loom's skills and the items selected in Settings → Plugins.
- **Separate Claude config for Model Loom** (off by default): sessions use their own chat and memory store
  in the app's data folder instead of `~/.claude`. User-level
  MCP configurations from `~/.claude.json` are copied in once, and chats started from
  Model Loom before (entrypoint `sdk-ts`) are copied over. A `CLAUDE_CONFIG_DIR` in the environment
  variables takes precedence.
- **Lean tool set** (on by default): built-ins follow each AI's roles: a planner reads, searches and delegates;
  a coder edits and runs commands; a reviewer reads; a researcher also gets web tools. Custom roles keep
  implementation tools. Turn this off for the full built-in tool set, including task tracking and monitoring.
  MCP groups start unloaded except `delegate` and the small `enable_tools` control. A matching user request
  loads the relevant group before inference; the model can request additional groups with
  `mcp__tools__enable_tools`. If SDK tool schemas need a new turn, Model Loom continues the same task
  automatically, retaining existing images and completed work. Native permission checks still apply.
  `generate_image` and `edit_image` are separate groups: editing loads on words for a change ("brighter",
  "remove the background", «змін», «прибери») or an attached picture, and saves ~1.4k tokens otherwise.
  The context card warns when instructions and tools alone reach the compaction point: the SDK compacts at
  window − reply limit − a fixed 13k reserve, so a ~30k server window compacts on every turn.
- **Loop guard** (every chat and every Multi AI member): the third identical tool call in a row (same tool,
  same input) is refused with what to do instead; a lead is pointed to `delegate`. Three more and the turn stops
  with a notice. Any other call in between resets the count (a test run after an edit is fine); polling tools
  such as TaskOutput are never counted, and each new message or member task starts clean.
- **Thinking** (composer): Low / Medium / High / Extra. Sent as the effort; for a LAN server the relay
  also adds a thinking budget (2k / 6k / 12k / 24k tokens), since such servers treat high and above alike.

- **Base URL**: empty uses Anthropic. Any Anthropic-compatible server works, e.g. a local
  Strata/llama.cpp server: `http://127.0.0.1:8081` (without `/v1`).
- **API key**: stored encrypted (the macOS keychain; on Windows, DPAPI for the Windows account). With a Base URL it is sent as a bearer token
  (`ANTHROPIC_AUTH_TOKEN`); without one it is an Anthropic API key. Empty: the login Claude Code already has.
- **Model**: the model's name (not the server address); empty uses the default.
- **Environment variables**: `KEY=VALUE` per line, given to the agent process last, so they win over the
  fields above. Applied to sessions started after saving. One exception: model names here
  (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_*_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`)
  are shared by every AI, so an AI with its own **Model** uses that model in their place.

For a local Qwen on Strata:

```
ANTHROPIC_MODEL=qwen3.8-flash-next-iq3_s
ANTHROPIC_SMALL_FAST_MODEL=qwen3.8-flash-next-iq3_s
ANTHROPIC_DEFAULT_OPUS_MODEL=qwen3.8-flash-next-iq3_s
ANTHROPIC_DEFAULT_SONNET_MODEL=qwen3.8-flash-next-iq3_s
ANTHROPIC_DEFAULT_HAIKU_MODEL=qwen3.8-flash-next-iq3_s
CLAUDE_CODE_SUBAGENT_MODEL=qwen3.8-flash-next-iq3_s
CLAUDE_CODE_MAX_CONTEXT_TOKENS=172032
CLAUDE_CODE_MAX_OUTPUT_TOKENS=32768
MAX_THINKING_TOKENS=16384
API_TIMEOUT_MS=1800000
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
CLAUDE_CONFIG_DIR=~/.claude-qwen
```

`CLAUDE_CONFIG_DIR` keeps these sessions, their rules (`CLAUDE.md`), skills and MCP servers apart from
the normal `~/.claude`; the sidebar history reads the same folder.

## Layout

- `src/main.js`: window, IPC, session history (`listSessions`, `getSessionMessages`)
- `src/sessions.js`: one SDK `query()` per session, fed by a message queue (mid-task messages),
  permission requests through `canUseTool`
- `src/codex-query.js`, `src/codex-tools.js`, `src/codex-history.js`: native Codex turns, public MCP transport,
  controlled project tools, streaming/stop/steer, and the UI transcript store; `src/codex-account.js` owns the
  app-server connection and secure managed ChatGPT login.
- `src/workspace.js`: git branches, worktrees, attachments
- `src/browser.js`: side-panel browser and its MCP tools
- `src/terminal.js`: node-pty terminals
- `src/compress.js`: Compress for AI: cleans a chat, summarizes it in parts and writes the compaction into a fork
- `src/multi.js`: Multi AI roles, team prompts, the `delegate` tool that runs a member's own session
- `src/skills.js`, `src/rules.js`: skills plugin and system-prompt rules
- `src/relay.js`: loopback relay for a LAN model server (macOS Local Network privacy)
- `src/settings.js`: settings file, keychain-encrypted key, environment for the agent process
- `scripts/`: macOS app identity for the development app (`postinstall`) and the packaged build (`afterPack`)
- `src/renderer/`: the chat window (streaming text and thinking, tool cards, permission prompts)


### Desktop Computer Use (macOS 14+ and Windows 10/11 x64)

Codex and other chat agents can use approved desktop apps through Model Loom’s local
`computer` tool group. The existing Codex app-server login supplies the OpenAI model;
no additional OpenAI API key is needed. Local controls use macOS Accessibility and
ScreenCaptureKit, or Windows UI Automation, PrintWindow and SendInput. This is Model
Loom’s own integration; the official OpenAI desktop plugin is not embedded or redistributed.

Run `npm run build:computer` to compile the helper on its target OS: Xcode Command Line
Tools on macOS, or .NET Framework 4.8 on Windows. `npm start` builds it automatically.
Packaging embeds the helper outside app.asar. A Mac cross-build of Windows requires a
current Windows-built helper and its .sha256 marker in `build/computer-use/win32-x64`;
the build rejects missing/stale prebuilds. End users do not need developer tools.

Ask: “Use Computer Use to open Calculator and calculate 12 × 34.” The agent loads
`computer` with `mcp__tools__enable_tools`, checks `computer_status`, lists running apps,
asks for access with `computer_open`, then calls `computer_observe`. On Windows, use
the exact `appId` from `computer_apps` to connect to a running app, or supply an absolute
local `.exe` path without arguments to launch it. Apps that redirect startup (including
some packaged app aliases) need a fresh running `appId`. On macOS, `appId` or the
backward-compatible `bundleId` accepts a bundle ID, such as `com.apple.TextEdit`.

On macOS, enable **Accessibility** and **Screen Recording** for Model Loom (or its helper)
in **System Settings → Privacy & Security**. `computer_request_permissions` opens the
system prompts; restart after granting access if macOS requires it. Windows requires an
unlocked interactive desktop and has no equivalent system permission toggles. Model Loom
asks for approval of each app in its own window on both platforms, including in Allow everything
mode: **Allow in this chat** (blue), **Allow Once** (gray) or **Deny** (red); Esc or closing it denies.
**Allow Once** grants access for the current task and expires on completion or Stop.
**Allow in this chat** remembers the app for that saved chat, including subsequent
`computer_open` calls and other AI members in that chat. It survives AI changes, context
compression, closing the chat tab and restarting Model Loom, and is never shared with another chat.
`computer_release` or deleting the chat revokes that app's approval and targets for the chat.
Each connection still checks the executable path and process identity; a changed path needs
a new approval, and restarting an app needs a new target even when its chat approval remains.

The agent can capture one window, read its Accessibility/UI Automation tree, activate
accessible controls, click, type Unicode text, send key chords and scroll. Windows UIA
supports Invoke, Select and Toggle; password field values are omitted. Coordinates use
image pixels. Every action consumes the latest snapshot and returns a fresh observation.
A changed process, stale snapshot, moved window, different foreground window or an
obstructed click is refused. After an uncertain result, observe before retrying input.

**Controls use the foreground.** Keep the computer unlocked and avoid using the target
while the agent operates it. Chats share a queue so desktop actions cannot overlap.
Stop with the chat **Stop** button, **⌘⇧Esc** on macOS, **Ctrl+Alt+Esc** on Windows, or
**Stop Computer Use** in the tray menu. Stop cancels active/queued operations and
invalidates snapshots; input already delivered cannot be undone.

Windows input respects normal Windows access boundaries. Elevated apps, secure/UAC
screens, protected content, apps that cannot render a PrintWindow capture, minimized
windows and apps with incomplete UI Automation may need manual interaction. Windows
keys that switch to other apps or invoke OS-level UI are refused. The integration does
not request elevation or disable security controls, and does not provide background control.
Windows wheel deltas use wheel units (120 per notch); macOS scroll deltas use pixels.

Run `npm run test:computer` for bridge/permission tests. On an unlocked Windows desktop,
`npm run test:computer:windows` builds a disposable test window and verifies real screenshots,
Unicode input, keyboard chords, mouse clicks, UIA Invoke/Toggle, scrolling and refusal of
changed windows/processes, stale UIA elements and app-switching keys. It does not open
user documents or sign in to an OpenAI account.

On macOS, `npm run test:computer:mac` exercises the helper entry point and the actual
ScreenCaptureKit desktop-independent filter and PNG capture with a disposable window
in the test process. It requires a graphical login; current-process capture testing
requires macOS 14.4+. It does not request access to other apps or change TCC permissions.

`npm run test:computer:mac:focus` checks that an unsupported AXRaise does not block
a window that actually receives focus, that a successful AXRaise does not grant input
to the wrong window, and that the production activation path brings Calculator forward
from the background. It restores the previously active application and sends no input
to Calculator. The helper runs an AppKit event loop so focus notifications are serviced.

Computer Use shows a translucent AI cursor on macOS and Windows. It moves to the
next click, scroll point or accessible control and briefly pulses after a successful
action. Keyboard activity follows the last confirmed pointer location in that window.
The overlay is click-through, non-focusable and hidden from screen captures, so it stays
on screen during input and observations: the helpers' hit tests look past Model Loom's own
click-through windows. It glides from action to action without disappearing until the task
finishes, fails, or is stopped; Stop, release and chat closure hide it immediately. After an
observation it moves with the window if the window moved.
Windows physical coordinates are converted to display-independent Electron coordinates.
The real system pointer stays where the user left it: on macOS input goes to the app's
process; on Windows each click or scroll moves the pointer and returns it in the same input batch.

While a task uses an approved app, a glowing frame outlines every display and a notice at
the top of the main one reads **AI is controlling your computer** in the app language, with the stop shortcut
(**⌘⇧Esc** on macOS, **Ctrl+Alt+Esc** on Windows). It is click-through and hidden from
captures, and it goes when the task finishes, is stopped or the chat closes.
Run `npm run test:computer:cursor` for geometry/lifecycle tests; run
`electron tests/computer-cursor-ui.cjs` for the real-window focus and visibility check.
