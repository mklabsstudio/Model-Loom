#!/usr/bin/env python3
"""Where a Claude Code session's context went.

Usage: python3 -I session_context.py <session.jsonl> [--timeline] [--min-jump N]

Prints, for the main thread (sub-agents excluded):
  - the context size of the first and last API call and the largest jumps between calls, with what caused them;
  - the characters each kind of content added: user text, injected text (hooks), the model's text, thinking,
    tool calls by tool, tool results by tool, and the number of images;
  - with --timeline, every API call (context size, output tokens) and every user message.
Context size of a call = input_tokens + cache_read_input_tokens + cache_creation_input_tokens. One API response
is written as several lines (one per content block) that share message.id and usage; each id is counted once.
"""
import collections
import json
import sys


def text_of(content):
    if isinstance(content, str):
        return content
    return ''.join(b.get('text', '') for b in content or [] if isinstance(b, dict) and b.get('type') == 'text')


def is_output(kind):
    return kind in ('model text', 'thinking') or kind.startswith('call ')


def main(path, timeline, min_jump):
    tool_names = {}                     # tool_use id -> tool name
    chars = collections.Counter()       # kind of content -> characters
    images = collections.Counter()      # tool name -> images in its results
    calls = []                          # (time, context, output tokens, what came since the previous call)
    since = collections.Counter()       # characters added since the last API call, by kind
    seen = set()
    events = []

    def add(kind, n):
        chars[kind] += n
        since[kind] += n

    with open(path, encoding='utf-8') as f:
        for line in f:
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if entry.get('isSidechain'):
                continue
            kind, message = entry.get('type'), entry.get('message') or {}
            time = (entry.get('timestamp') or '')[11:19]
            content = message.get('content')
            if kind == 'user':
                text = text_of(content)
                # Hook output and command wrappers arrive as user messages too; they are not the user's words.
                injected = text.lstrip().startswith('<') or 'hook additional context' in text
                who = 'injected text' if injected else 'user text'
                if text:
                    add(who, len(text))
                    if not injected:
                        events.append((time, 'USER', len(text), text[:80].replace('\n', ' ')))
                for block in content if isinstance(content, list) else []:
                    if not isinstance(block, dict) or block.get('type') != 'tool_result':
                        continue
                    name = tool_names.get(block.get('tool_use_id'), '?')
                    parts = block.get('content')
                    parts = parts if isinstance(parts, list) else [{'type': 'text', 'text': str(parts or '')}]
                    for part in parts:
                        if part.get('type') == 'image':
                            images[name] += 1
                            since[f'image {name}'] += 1
                        else:
                            add(f'result {name}', len(part.get('text', '')))
            elif kind == 'assistant':
                for block in content or []:
                    if not isinstance(block, dict):
                        continue
                    t = block.get('type')
                    if t == 'text':
                        add('model text', len(block.get('text', '')))
                    elif t == 'thinking':
                        add('thinking', len(block.get('thinking', '')))
                    elif t == 'tool_use':
                        tool_names[block.get('id')] = block.get('name')
                        add(f'call {block.get("name")}', len(json.dumps(block.get('input'), ensure_ascii=False)))
                usage, mid = message.get('usage'), message.get('id')
                if usage and mid not in seen:
                    seen.add(mid)
                    context = sum(usage.get(k, 0) for k in ('input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'))
                    # Rough tokens the log explains: what came back to the model (4 characters per token, 1.3k per
                    # image); the model's own output is added below from the previous call's output_tokens, as the
                    # log keeps thinking only as a signature.
                    came_back = sum(n * 1300 if k.startswith('image') else n / 4 for k, n in since.items() if not is_output(k))
                    calls.append((time, context, usage.get('output_tokens', 0), since.most_common(3), came_back))
                    events.append((time, 'API', context, f'out={usage.get("output_tokens", 0)}'))
                    since = collections.Counter()

    if not calls:
        print('No API calls with usage found: is this a Claude Code session file?')
        return 1
    print(f'API calls: {len(calls)}   context first: {calls[0][1]}   last: {calls[-1][1]}   output tokens total: {sum(c[2] for c in calls)}')
    print(f'\nJumps of at least {min_jump} tokens between calls (what was added before the call, in characters or images):')
    for prev, cur in zip(calls, calls[1:]):
        if cur[1] - prev[1] >= min_jump:
            # Text the log does not show also takes context: tool schemas loaded by ToolSearch, system reminders.
            hidden = '  <- mostly not in the log (tool schemas, reminders)' if prev[2] + cur[4] < (cur[1] - prev[1]) / 2 else ''
            print(f'  {cur[0]}  {prev[1]:>7} -> {cur[1]:>7}  (+{cur[1] - prev[1]})  previous output {prev[2]} tokens, then {cur[3]}{hidden}')
    print('\nCharacters added to the main thread, by kind (about 4 characters per token for English and code):')
    for kind, n in chars.most_common():
        print(f'  {n:>9}  {kind}')
    for name, n in images.most_common():
        print(f'  {n:>9}  images from {name} (each about 1-1.6k tokens at screen size)')
    if timeline:
        print('\nTimeline:')
        for event in events:
            print('  ', *event)
    return 0


if __name__ == '__main__':
    argv = sys.argv[1:]
    jump = 5000
    if '--min-jump' in argv:
        i = argv.index('--min-jump')
        jump = int(argv[i + 1])
        del argv[i:i + 2]
    files = [a for a in argv if not a.startswith('--')]
    if len(files) != 1:
        print(__doc__)
        sys.exit(2)
    sys.exit(main(files[0], '--timeline' in argv, jump))
