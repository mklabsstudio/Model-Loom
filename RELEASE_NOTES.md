# Model Loom 0.1.6

Claude Code skills now work in Model Loom without any setup. The project's skills (`.claude/skills`), your own (`~/.claude/skills`, including synced Anthropic skills such as docx, pdf, xlsx and pptx) and the skills, agents and hooks of your enabled Claude Code plugins load in every new chat, next to Model Loom's own role skills.

## New

- **Settings → General → Standard Claude Code plugins and skills**, on by default. Sessions load skills, agents and hooks the way Claude Code does. Turn it off to return to the previous behavior: only Model Loom's skills and the items selected in Settings → Plugins.
- MCP servers of enabled Claude Code plugins are available as the `plugins` tool group, under the same tool names as in Claude Code, so a plugin's skills find their tools. The group loads when the agent asks for it.
- A skill added to `~/.claude/skills` becomes available without restarting Model Loom.

## Changed

- Multi AI: members get the same skills as the lead. A lead that hands code to a team member still does not see the code-building skills.
- Settings → Plugins notes when the standard mode is on; a selection there matters only for disabled plugins.
- The app package no longer picks up stray folders (an old app copy, build output, tests) from the project folder.

## Notes

- Skills from plugins disabled in Claude Code, and skills of other agents (`~/.cline/skills`, `~/.codex/skills`), are not loaded automatically.
- Every installed plugin's hooks now run in Model Loom chats too. If a plugin's hooks get in the way of a local model, turn the option off or disable that plugin in Claude Code.

## Downloads

- **macOS Apple Silicon:** `Model-Loom-0.1.6-mac-arm64.zip`. Extract and copy Model Loom.app to Applications.
- **Windows x64:** `Model-Loom-Setup-0.1.6.exe`. Run the installer.
- **Checksums:** `SHA256SUMS.txt`.

Fully quit Model Loom before replacing or updating it. Start a new chat to get the skills.

## Validation

- Syntax checks passed; 61 tests passed and one Windows-only test was skipped on macOS, including new tests for plugin MCP servers and Multi AI skill filtering.
- In a Model Loom chat, Model Loom's role skills, a user skill, a synced Anthropic skill and a plugin skill loaded through the Skill tool; a skill added to `~/.claude/skills` became available in the running chat.
- Confirmed with the Claude Agent SDK that a new session lists project, user, plugin and Model Loom skills without making a model request.
- Verified that both packaged applications contain version 0.1.6 with the option on by default.
- macOS signature verification, packaged interface smoke check and ZIP integrity check passed.
- Windows x64 installer built successfully; Windows execution was not tested on this macOS host.
