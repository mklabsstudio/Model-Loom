# Model Loom changelog

## 0.4.2

### Added

- The window works from the keyboard: arrows move to the nearest control in dialogs, Settings, the sidebar and cards, open and close menus, and Enter presses what is focused. A ring shows where the keyboard is; Escape in the message box lets the arrows scroll the chat.
- Settings → Storage → Browse: sort the chats by name, date or size with a click on the column title; a second click turns the order around. The choice is remembered.

### Changed

- Skills and Rules lists: Delete is a button with its name instead of a trash can icon, and the column titles stay over their columns in every language.
- The chats browser and the chat preview are a little taller.

### Fixed

- Shortcuts (⌘K, ⌘B, ⌘N and others, also in the terminal) work with a non-Latin keyboard layout, such as Ukrainian or Korean.

## 0.4.1

### Added

- Multi AI notes: Add notes in a team's editor keeps your own description of the team. A (?) after the team's name in the AI menu shows it. The notes stay in the app; the AIs do not get them.

### Changed

- Sidebar: "Folders" now folds as a whole by its name, as Claude Code does. The gap between folders is the same in every section.
- The AI menu opens as the app's own menu on macOS too, as it did on Windows, and lists names only.
- The mark of a new version in the sidebar is red.

### Fixed

- Less memory: closing or deleting a chat frees the project images it had loaded.
- The Multi AI editor could come up empty when it was opened again right after closing.

## 0.4.0

### Added

- Multi AI Advisor: when the Advisor and the AI it advises are both Claude models on the same account, Claude's own advisor tool is used.
- Update check: once a day Model Loom asks GitHub for the newest release and shows a small window at its name in the sidebar, with Download and Skip. Settings → About shows the version, when it was installed, and Check for updates with Open GitHub, or Update when a newer version is out. Nothing is installed by itself.
- Right click on a web link in a chat: Copy link.

### Changed

- Claude and GPT chats are compacted by their own engines after an answer, in the same session and without a progress bar; the message you send no longer waits for Model Loom's compression. A reopened chat still shows its whole history. Other servers and `/compact` work as before.
- While an AI works, all its thoughts and tools in a row show as one "Thinking…" line with the number of steps; a click opens them one by one. Before, tools running at the same time split them into many "2 steps" lines.
- Multi AI Advisor for all other pairs: it now also gets the AI's instructions, the newest pictures and the earlier tasks of the same chat, and the lead's question carries the chat. Small changes no longer need a call, and the strict final check runs only on risky work.
- Multi AI Advisor: the final check of risky work is now made by Model Loom itself, so an AI cannot skip it. The Advisor gets the changed files and a fresh run of the tests; a failed Advisor is asked again, then another AI of the team checks. The report says when the check did not pass or was not made, and the lead can mark a task as risky.
- Multi AI Planner and lead: a request goes to the coder as one task instead of stages, plans are shorter, and a follow-up task reuses the earlier plan.
- Less memory: a page in the side panel's browser is unloaded after 5 minutes out of sight and comes back with its history when opened; messages off screen are not drawn; opening a long chat no longer reads its file into memory a second time; the Codex account process ends after 3 minutes without use.

### Fixed

- "Use the last model instead of the default": the AI is now remembered as soon as it is picked in the AI menu, not only after a message is sent.
- An open picture or file no longer covers another chat: it stays with its own chat, hides when you switch and comes back when you return.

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
