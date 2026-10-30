# Model Loom 0.2.0
Released 2026-10-30.

Desktop Computer Use: Claude and GPT agents can open and operate approved apps on macOS and Windows, with a visible AI cursor and a per-app approval window.

## Added

- **Desktop Computer Use (macOS 14+ and Windows 10/11 x64).** Agents load the `computer` tool group, list running apps, connect to an approved app, and read its window as a screenshot plus its Accessibility / UI Automation tree. They can press accessible controls, click, type Unicode text, send key chords and scroll. Every action needs the latest snapshot and returns a fresh observation; a changed process, stale snapshot, moved window, another foreground window or an obstructed click is refused. It works with Claude and with GPT through the ChatGPT account; no extra API key is needed. A built-in Computer Use skill guides the agent.
- **Per-app approval window.** Each app needs your approval, also in Allow everything mode: **Allow in this chat** (blue) remembers the app for that chat, including after a restart, until `computer_release` or the chat is deleted; **Allow Once** (gray) lasts for the current task; **Deny** (red), Esc or closing the window refuses. An approval in a chat is shared by the AI members of that chat and never by other chats.
- **AI cursor and Stop.** A translucent, click-through cursor shows where the agent clicks, scrolls or types and pulses after each action. It stays on screen for the whole task, gliding from action to action, and is hidden from the agent's screenshots. The real pointer stays where you left it on macOS and Windows. Stop with the chat Stop button, **⌘⇧Esc** on macOS, **Ctrl+Alt+Esc** on Windows or Stop Computer Use in the tray menu. Chats share one queue, so desktop actions never overlap.
- **Session notice.** While a task uses an approved app, a glowing frame outlines every display and a notice at the top of the main display reads "AI is controlling your computer" with the stop shortcut. It is click-through, hidden from screenshots and goes when the task ends or is stopped.
- **Computer Use in every app language.** The session notice, the approval window and the tray Stop item are translated into all 10 app languages.
- **3D Multi AI roles.** 3D model planning and 3D model generation roles for Multi AI teams.
- **Only in Multi AI.** Image, video or audio models can be marked Only in Multi AI: they are hidden from a chat's AI menu and work only as Multi AI members.
- **Drag to order.** AIs and Multi AIs in Settings are ordered by dragging their handle; the AI menus follow that order.

## Changed

- **Steps fold under one row.** Thinking and tool rows between answer texts fold into one "N steps" row that shows the latest step; click it to expand.
- **Live background tasks.** A finished background task's line appears right away, as it does after reopening the chat; task notes are no longer shown escaped.
- **Clearer AI labels.** AIs that use a Claude account are labelled Claude Code · Claude account; the Usage tab shows known limits immediately.
- **File paths in code spans are links.** Paths written in backticks, such as `src/main.js:12`, open the file like other file links.
- The new-chat AI choice is kept with the draft. While saved chats load, the chat list shows placeholder rows.
- The time and step count shown after a GPT or tool-continued answer cover the whole task.

## Fixed

- The Diff panel of a chat in a subfolder of a repository shows only that folder's files, with paths from it; images and other binary files are no longer counted as text lines.

## Downloads

- **macOS Apple Silicon:** `Model-Loom-0.2.0-mac-arm64.zip`. Extract and copy Model Loom.app to Applications.
- **Windows x64:** `Model-Loom-Setup-0.2.0.exe`. Run the installer.
- **Checksums:** `SHA256SUMS.txt`.

Fully quit Model Loom before replacing or updating it. On macOS, Computer Use needs **Accessibility** and **Screen Recording** for Model Loom in System Settings → Privacy & Security; the agent can open these prompts with `computer_request_permissions`.

## Validation

- Syntax checks passed; 212 tests passed and one Windows-only test was skipped on macOS.
- On macOS, the agent opened Calculator and calculated 10 × 10 = 100 through Computer Use; the new helper typed `12*12=` into Calculator in full and showed 144.
- In a live macOS run the notice appeared when the task started, the agent pressed 7 × 8 = and read 56, the AI cursor was never hidden across 532 samples, and the cursor and notice disappeared when the task ended. The agent's screenshot did not contain the frame.
- The approval window and the notice were rendered in Electron in several languages; each button, Esc and closing the window return the expected choice.
- On Windows the real pointer stayed in place during clicks and scrolls (tested on a Windows 11 PC). The Windows click test through the notice overlay was not completed.
- Both packages contain version 0.2.0 and the native helper built from the bundled source. macOS signature verification passed.
- The Windows x64 installer was cross-built on macOS with the bundled Windows Claude, Codex and Computer Use executables.
