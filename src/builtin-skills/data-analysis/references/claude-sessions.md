# Claude Code session files (.jsonl)

Where: `~/.claude/projects/<cwd with every non-alphanumeric character replaced by ->/<session id>.jsonl`. Model Loom chats with a separate store keep the same layout under that store's `projects/`. Find a session by a phrase of its first message: `grep -l "phrase" -- */*.jsonl`, then list matches with `date -r <file>` and size.

One JSON object per line. Fields that matter:

| Field | Meaning |
|---|---|
| `type` | `user`, `assistant`, plus bookkeeping types (summary, api-request-blob, …) - skip those for content counts |
| `isSidechain` | true for sub-agent lines; exclude them when measuring the main thread |
| `timestamp` | ISO time of the line |
| `message.id` | one API response; it is written as **several lines** (one per content block) sharing the same `usage` - count usage once per id |
| `message.usage` | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` = context size of that call; `output_tokens` = what the model produced (thinking + text + tool calls) |
| `message.content[]` | blocks: `text`, `thinking` (often only a signature - its size is in `output_tokens`, not in the text), `tool_use` (`name`, `input`, `id`), `tool_result` (`tool_use_id`, `content` with text or `image` parts) |

Traps:
- `type: user` lines are not only the user: tool results, hook output ("SessionStart hook additional context"), and `<system-reminder>`/command wrappers arrive as user lines too.
- MCP tools are named `mcp__<server>__<tool>` (a Multi AI delegation is `mcp__multi__delegate`). Search for the full name or a regex, not the short one.
- Images in tool results cost about 1-1.6k tokens each regardless of their base64 length.
- Tool schemas loaded by `ToolSearch`, the system prompt and reminders take context but do not appear as content; a jump that the visible content does not explain is usually one of these.
- Thinking from earlier turns is usually dropped from context; inside one turn (a chain of tool calls) it stays.
