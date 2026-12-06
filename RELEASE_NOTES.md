# Model Loom 0.3.2
Released 2026-12-06.

Background tasks you can stop, an Economy mode for short answers, two new Multi AI team modes (Weave and Split), and an Advisor that works like Claude's advisor tool.

## Chats

- **Background tasks above the composer:** tasks a chat started in the background now show above the message box while they run, each with a **Stop** button.
- **Added Settings → General → Economy mode:** answers carry only the key facts — the result, what changed, what is not done or not checked. Works with every AI and every Multi AI team, from the next message, also in open chats.
- **Chat continuity:** a chat moved to a GPT model carries its history over; with Trim old steps on, the older steps are shortened in a copy first and the original chat is never changed.
- **Trim old steps** now also shortens old tool commands and outputs that a GPT chat keeps as text; the hint explains the option more plainly.
- **Saving a chat image keeps its format:** Save adds the right extension (png, jpg, svg, ico, …) when the name lacks it, also after the save dialog, and the dialog filters by that format.

## Multi AI

- **New team mode Weave:** each AI builds its own full version in a separate copy of the project, and the Leader joins the best of them. It replaces the former Solution panel role; saved teams are renamed automatically.
- **New team mode Split:** each AI builds its own part of the task.
- A team uses one mode at a time; Weave and Split both need a Leader, and every AI in the team gets the mode.
- **Advisor follows Claude's advisor tool:** its answers are sized and passed on the same way, the coder consults the advisor once more before its final report, and tool calls an AI writes as text are sent back to be run.

## Other

- Translations of the new texts in all app languages; Multi_Readme.md describes the new team modes.
- Updated third-party licenses.
- The `tests/` folder is no longer part of the published repository.

# Model Loom 0.3.1
Released 2026-11-29.

Added a notification system and a richer menu bar (tray) menu.

## Notifications

- **Added system notifications about chats:** when a chat needs action (an approval or a question waits for you), finishes its task, reaches a limit, its limit resets so it can go on, or an error occurs.
- **Added Settings → Notifications:** turn notifications on or off, pick which events to show, when to show them (when the chat is not on screen, only when Model Loom is in the background, or always) and sound. Changes apply right away.
- **Click to open:** a click on a notification brings up Model Loom and opens that chat.
- **macOS permission check:** the tab shows whether macOS allows notifications for Model Loom, with **Allow notifications** or **Open System Settings** when they are off.
- **Computer Use approvals** now come as a notification when Model Loom is not in front.

## Menu bar (tray)

- **Added a Usage submenu:** the limits reported by each connected AI provider and Model Loom's own token limits, with their reset times.
- **Added Stop Computer Use** to the tray menu, enabled while a chat is controlling the desktop.
- New tray icons for macOS and Windows.

## Other

- Translations of the new texts in all app languages.

# Model Loom 0.3.0
Released 2026-11-29.

Fewer tokens on a cold start, updated Multi AI roles, a reworked sidebar and appearance settings, chat compression without a stop, and new Computer Use actions.

## Tokens and cold start

- **Trim old steps when the cache is cold** (Settings → General, on by default). When a Claude chat moves to another model, or goes on more than an hour after its last message, the prompt cache is gone and the whole chat is read again. With this option it resumes as a fork whose older steps leave out long outputs and commands, written file texts, pictures and earlier reasoning: **about 30-50% fewer input tokens** in measured chats on Claude and GPT.
- **The full history stays reachable.** The original chat stays linked to every trimmed, compressed or carried-over chat. Each new message gets short excerpts from it (answers, user messages, old tool output, exact values such as URLs, model IDs, versions and IDs, and measured values with the command that produced them). The model can look up more with `history_details` on demand.
- **Allow viewing old images** (on by default, works with the option above): the model can list and open pictures from the original chat instead of carrying them in every request.
- **Max thinking** in Settings → General (31,999 by default, as in Claude Code, from 1,024 to 128,000) with a per-AI override. Thinking levels keep their own budgets again.
- **Context safeguards, on by default.** Tool output is capped and the full text is saved to a file; runaway reads, runaway reasoning or a second compaction in one turn pause the chat instead of burning the limit.
- A GPT chat moved to Claude carries only what its model was given, built from Codex's own record of the thread; base64 in tool output is left out and no longer saved.

## Chat compression

- **Compression inside a turn, without a stop.** A chat on a local or OpenAI-compatible server is compacted by the relay from a summary written ahead in the background; other Claude chats are compacted by Claude Code at the point Model Loom chooses, below Claude Code's own limit and with room for the next step.
- A turn that outgrows the context window is compressed and continued automatically; Claude Code's "Prompt is too long" stays hidden while Model Loom recovers. A window too small for the instructions and tools says so.
- Compression reads the selected model's context window before it starts, splits parts the model cannot read, retries passing errors and shows its progress part by part. A local server gets parts of at most 48k tokens; a part that times out is read in halves.

## Multi AI roles and team work

- **Renamed roles:** Planning → **Planner**, Code planning → **Code planner**, Code review → **Code reviewer**, 3D model planning → **3D model planner**.
- **Team tasks:** a task queue, status, staged plans and a progress view. Team task chats are filed under their lead and stay out of Recent.
- **Code reviewer:** checks the coder's own tests and harness instead of trusting their pass count, and reviews in a fresh session with the brief and the whole activity log, so it does not defend earlier advice.
- **Verify commands:** after the coder reports, Model Loom runs the plan's check commands in the project itself (the exit code decides). Failures go back to the coder for up to 2 fix rounds, and the results go to the review and to the lead.
- **Advisor mode:** the lead's plan reaches the coder as an outline, not a fixed contract; the advisor gives what it cannot run as probes, not decisions.
- A member stopped from outside reports what it had done. Built-in browser-verification and short-answers skills, and the lead skill now plans, accepts and supervises the team's work.
- Image, video and audio tools are offered only in Multi AI chats.

## Sidebar and folders

- **Folder order:** pinned project folders come first, in your order; the other folders follow, newest added first.
- **Collapse all / expand all** for Folders, Claude Code and Archived; Archived is split by folder, and fork chains are shown one step in.
- **Auto-archive:** chats can move to Archived after a stretch with no activity; chats that are working, waiting for you, unread or pinned are never archived.
- **Needs action** tag on chats that wait for you.
- Search scrolls the sidebar to the chat or folder it opens and has a Folders tab.
- Drafts of a new chat show under their folder while you type.

## Interface

- **Settings → Appearance:** a menu with Themes and **Text Size** (chat text, chat names, section names, folder names), a live preview, the same sizes in every theme, and one Reset to defaults.
- **Chapters:** right-click a message → Pin as chapter, then jump back to it from the bookmark in the chat header.
- **Chat header:** click the name to rename the chat in place; the chevron opens the same menu as a right-click in the sidebar.
- The chat ring can show the hourly (5-hour) limit instead of the weekly one.
- Confirmations use the app's own themed dialog instead of the system one. Bold section names; Clean Light sidebar with darker, larger text. Submenus open to the left when there is no room.
- **Settings → Storage:** pick and delete individual chats, largest first; deleted chats go to the Trash in one dated "Model Loom chats" folder, so they can be restored.

## Computer Use

- New actions: drag, hover, adjust sliders, clicks with modifier keys, triple and middle clicks, and several inputs in one batch.
- macOS clicks reach apps again; the real pointer stays in place during drags.

## Under the hood

- **Claude Agent SDK 0.3.330** (Claude Code 2.1.330), with SDK compatibility tests (`npm run test:sdk`).
- Shell commands stop together with every process they started.
- Claude plan limits near the maximum, or past their reset time, are checked again with the next message.

## Fixed

- A question card closes when its turn ends or is stopped, so a late answer cannot act on another turn.
- Local models name chats properly; open chats take their generated names.
- Team chats made before team links were saved are filed under their lead again.
- On Windows a thinking reply no longer shifts the chat when the scroll bar appears.

## Downloads

- **macOS Apple Silicon:** `Model-Loom-0.3.0-mac-arm64.zip`. Extract and copy Model Loom.app to Applications.
- **Windows x64:** `Model-Loom-Setup-0.3.0.exe`. Run the installer.
- **Checksums:** `SHA256SUMS.txt`.

Fully quit Model Loom before replacing or updating it.

## Validation

- Syntax checks passed; 498 tests passed and one Windows-only test was skipped on macOS.
- The packaged macOS app passed the preview smoke test (menus, viewer, gallery, keyboard) and reports version 0.3.0; macOS signature verification passed.
- The Windows x64 installer was cross-built on macOS; the bundled Windows Claude, Codex and Computer Use executables were verified. It was not run on a Windows PC for this release.
