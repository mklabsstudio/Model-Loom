# Model Loom 0.1.9
Released 2026-10-29.

GPT models through your ChatGPT account, native Codex integration, model switching inside an existing chat, and no automatic model requests just to view saved chats.

## Added

- **Official, unmodified Codex CLI.** Model Loom bundles the pinned official `@openai/codex` 0.165.0 package and uses its native app-server. The CLI executable is not patched. Model Loom supplies its own interface, configuration, tool bridge and permissions. Claude Code and the Claude Agent SDK remain unmodified too.
- **ChatGPT sign-in and GPT models.** Settings → AI → Codex → Sign in with ChatGPT opens the official browser sign-in. Add models loads the model catalog supplied by Codex; availability depends on your account and plan. No API key is needed for this account connection.
- **Separate, secure Codex account storage.** This installation uses its own Codex home and system credential storage: macOS Keychain or Windows Credential Manager. It does not reuse another Codex installation's login. Cancel sign-in and sign out are supported.
- **Native GPT chats and Multi AI members.** Streaming answers, thinking, tool calls, follow-up messages, Stop, saved history and native thread resume use the same chat interface. Codex tools go through Model Loom's permissions and role checks.
- **ChatGPT usage displays.** Account usage windows, reset times and available usage-limit resets are shown when the account reports them. Eligible accounts can apply a reset from the interface.
- **Native image generation for GPT.** Generated images are saved into the project and displayed in the chat.
- **Multi AI roles and controls.** Code planning can supply implementation plans and answer coder questions. Testing & debugging (no screenshots) supports text-based checks. Each member can override the chat's thinking level. Rules can target roles with a `roles` front matter field.
- **Diff panel actions.** Attach files as context, copy relative/full paths or a diff, open files and mark changes as viewed.

## Changed

- **Change the model inside the same chat**, including GPT/Codex ↔ Claude-based engines. On the next send, Model Loom transfers the active history to the selected engine. If it is too large, the shared compressor summarizes the older part and preserves the latest turns. The original history is retained.
- **Viewing history is local.** Opening saved chats and switching their selected model no longer starts context preparation, compression or a Codex context-window probe. Preparation is deferred until Send or an explicit `/compact`.
- **Automatic warm-up removed.** The new-chat screen no longer sends a system prompt and tool catalog to a model in the background. The warm-up setting has been removed.
- **Unified context compression.** Manual Compress for AI, `/compact`, history transfer and preparation before a user turn share the compression algorithm. Large text and tool output are split into parts for summarization instead of silently cutting out the middle; the latest turns remain verbatim.
- **Clearer chat labels.** System note, Pasted text, Command output and Command error identify auxiliary blocks. Error, Note, Stopped and interruption labels distinguish their causes. Updated translations cover the new account, usage and team controls.
- **Role ownership in teams.** Browser/testing access and code-related rules follow the responsible members, reducing unrelated instructions and tools in the lead's context.

## Fixed

- GPT question cards support image previews above the options. Answers entered in Other are retained and displayed correctly, including after reopening a chat.
- Local Markdown file links open the Files panel with the target selected. Their context menu offers installed editors such as VS Code and Cursor, copying paths or text, saving a copy and revealing the file in Finder or File Explorer.
- File menu actions and related messages are translated into all nine supported interface languages.
- Windows packaging now checks for the matching Windows Claude and Codex executables before building and again inside the packaged application, preventing incomplete cross-builds.
- Opening an oversized old chat or choosing a model with a smaller context window could immediately spend tokens on multiple summarization requests. These actions now wait for an explicit send.
- GPT and Claude histories can be carried across engines without silently truncating long message text or tool inputs.
- Context preparation failures and cancellation preserve the original chat history.

## Downloads

- **macOS Apple Silicon:** `Model-Loom-0.1.9-mac-arm64.zip`. Extract and copy Model Loom.app to Applications.
- **Windows x64:** `Model-Loom-Setup-0.1.9.exe`. Run the installer.
- **Checksums:** `SHA256SUMS.txt`.

Fully quit Model Loom before replacing or updating it.

## Validation

- Syntax checks passed; 142 tests passed and one Windows-only test was skipped on macOS.
- Electron checks verified Other submission, JSON answer replay, file-link navigation, selection, context menus, rapid file switching and menu translations across all nine languages.
- Electron/IPC regression check verified that opening a large saved chat and switching engines make zero model requests; explicit compression still summarizes the old history and preserves the latest turns.
- Both application archives contain version 0.1.9 and the deferred-context fix. macOS signature verification and ZIP integrity checks passed.
- Windows x64 installer built with bundled Windows Claude and Codex executables. Windows execution was not tested on this macOS host.
- Codex retains its own overflow safeguards during long turns; disabling background warm-up does not disable those safeguards.
