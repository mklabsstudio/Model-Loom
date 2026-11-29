# Model Loom 0.3.0
Released 2026-11-29.

Longer tasks without a stop: chats compress inside a turn, old steps can be trimmed when the cache is cold, Multi AI teams get a task queue and progress view, and Computer Use learns drags, sliders and batched input.

## Added

- **Chat compression inside a turn.** A chat on a local or OpenAI-compatible server is compacted by the relay from a summary written ahead in the background; other Claude chats are compacted by Claude Code at Model Loom's point. A turn that outgrows the context window is compressed and continued once; a window too small for the instructions and tools says so.
- **Trim old steps (option).** When the prompt cache is cold, old tool steps are trimmed and the full history stays searchable. Measured on Claude and GPT: 30-50% fewer tokens.
- **Multi AI team tasks.** A queue, status, staged plans and a progress view. The reviewer checks the coder's own harness and reviews in a fresh session; advisor mode treats the lead's plan as an outline. Built-in browser-verification and short-answers skills.
- **Computer Use:** drags, hovers, sliders, clicks with modifiers, triple and middle clicks, and several inputs in one batch. The macOS pointer stays in place during drags.
- **Context safeguards, on by default.** Tool output is capped with the full text saved to a file; runaway reads, reasoning or a second compaction in one turn pause the chat. Max thinking in General settings (31,999 as in Claude Code) with a per-AI override.
- **Settings → Appearance:** Themes and Text Size (chat text, chat names, section names, folder names) with a live preview.
- **Settings → Storage:** pick and delete individual chats, largest first; deleted chats go to the Trash in one dated "Model Loom chats" folder.
- Pinned project folders, a Needs action tag on waiting chats, and the chat ring can show the hourly limit.
- Search scrolls the sidebar to the chat or folder it opens and has a Folders tab.

## Changed

- **Claude Agent SDK 0.3.330** (Claude Code 2.1.330), with SDK compatibility tests (`npm run test:sdk`).
- A GPT chat moved to Claude carries only what its model was given, built from Codex's own record of the thread; base64 in tool output is left out.
- Chat compression reads the model's context window before it starts, splits parts the model cannot read and shows progress part by part.
- Clicking the chat name in the header renames it in place; the chevron opens the chat menu.
- Collapse-all for Folders, Claude Code and Archived; Archived is split by folder. Multi AI task chats stay out of Recent.
- Confirmations use the app's own themed dialog. Image, video and audio tools are offered only in Multi AI chats.
- Shell commands stop together with every process they started.

## Fixed

- Thinking levels keep their own budgets again.
- A question card closes when its turn ends or is stopped, so a late answer cannot act on another turn.
- macOS Computer Use clicks reach apps again. Local models name chats properly.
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
