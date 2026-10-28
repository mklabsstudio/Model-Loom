# Model Loom 0.1.7

Claude Code's skills are now managed in **Settings → Skills**, next to Model Loom's own, and new skills can be made once for both apps. Background-task messages read cleanly, and a chat compression can be cancelled from the chat itself.

## New

- **Settings → Skills** lists your Claude Code skills (`~/.claude/skills`) and the open folder's (`.claude/skills`) in their own groups below Model Loom's skills, with the same **On**, **Prefer**, **Edit** and **Trash** controls. Turning a skill off moves it to the sibling `skills-disabled` folder, so it is off in Claude Code as well; nothing is deleted.
- **Create new skills in Claude Code** (Settings → Skills, off by default): **New skill** writes to `~/.claude/skills`, so Claude Code and Model Loom share it. **Open folder** opens the same place.
- **Prefer** works for Claude Code skills too: the session is reminded to consider them in each task.
- **Cancel** in the compression progress row stops a **Compress for AI** run. The unfinished copy goes to the Trash, its tab closes and the chat it was made from opens again. **Stop compressing** in the chat menu does the same.

## Changed

- Claude Code's background-task notifications (`<task-notification>`) show as one status line per task (completed, failed, stopped) with the details folded, instead of a message full of raw tags.
- **Settings → Plugins** shows only plugins and the project's options; the project's and your own skills moved to Settings → Skills.

## Downloads

- **macOS Apple Silicon:** `Model-Loom-0.1.7-mac-arm64.zip`. Extract and copy Model Loom.app to Applications.
- **Windows x64:** `Model-Loom-Setup-0.1.7.exe`. Run the installer.
- **Checksums:** `SHA256SUMS.txt`.

Fully quit Model Loom before replacing or updating it.

## Validation

- Syntax checks passed; 64 tests passed and one Windows-only test was skipped on macOS, including new tests for listing, turning off and creating Claude Code skills.
- In the app run from source with a separate profile and Claude Code folder: Settings → Skills showed Model Loom's and Claude Code's groups; with **Create new skills in Claude Code** on, New skill wrote to the Claude Code folder only and opened the editor.
- A compression against a server that never answered was cancelled within a second: the unfinished copy was removed, its tab and list entry were gone, and the cancellation notice showed.
- Task notifications were rendered with the app's styles from a real `<task-notification>` message.
- Both packaged applications contain version 0.1.7 and the new skills module.
- macOS signature verification, packaged interface smoke check and ZIP integrity check passed.
- Windows x64 installer built successfully; Windows execution was not tested on this macOS host.
