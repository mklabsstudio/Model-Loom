# Model Loom changelog

## 0.3.8

### Fixed

- A chat on a Claude plan no longer shows the context instead of the usage limits when Anthropic refuses to send the limits. The limits are now also taken from each answer in a chat, and the last known ones stay after a restart.

## 0.3.7

### Fixed

- After a chat was compacted or trimmed and reopened, your messages no longer show the "Historical excerpts" text added for the model. It is also left out of chat search.

## 0.3.6

### Fixed

- After you use a Codex usage limit reset, the usage shown refreshes until the new numbers arrive instead of staying at the old percentage.
- On Windows, the Computer Use frame and notice stay on top of other apps.

## 0.3.5

### Added

- Claude Opus 5.6 and Claude Sonnet 5.6 in the Claude model list (the `opus` and `sonnet` aliases now use them).

### Changed

- Updated Claude Agent SDK to 0.3.355.

### Fixed

- An AI added as Opus, Sonnet, Fable or Haiku takes the new version's name when Claude Code moves it to a newer model. Names you wrote yourself stay.
- A chat at work stays visible under its folded folder. When it finishes while another chat is open, it gets a Done label and stays in view until you open it.

## 0.3.4

### Added

- Session search now finds matches in user messages and AI replies and shows a snippet around each result.
- GPT‑6.3 Astra offers 258K and 828K context windows and a Persistent thinking level. The extended option warns when long requests may use more of your ChatGPT plan allowance.
- General settings let you turn off the context safeguard or set thresholds for reading without edits and for extended thinking.
- The Computer Use notice has a Stop button. Claude sign-in settings let you copy the login command for the Model Loom terminal.

### Changed

- Model Loom remembers the thinking level for each AI. New chats can start with the last AI you used.
- Updated Codex CLI to 0.177.4.

### Fixed

- Compacting history keeps a single chat entry and preserves its selected AI, pin, and unread status.
- Chats for a Git worktree appear in its own folder when that folder is in the sidebar.
