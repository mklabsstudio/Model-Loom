// A small Markdown renderer for chat messages. Text is HTML-escaped first, so model output can never
// inject markup; only the constructs below are turned back into tags.
(() => {
  const escape = (text) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // An image with a path in the project (![alt](assets/img/hero.png)) becomes a placeholder <img> that the
  // chat fills from the session folder. The page shows only data: images, so one on the web becomes a link.
  // Audio and video the same way (![intro](assets/video/intro.mp4)): a player filled from the folder.
  const MEDIA = /\.(mp4|webm|mov|m4v|mp3|wav|flac|ogg|opus|m4a|aac)$/i;
  const image = (match, alt, src) => {
    if (/^https?:\/\//i.test(src)) return `<a href="${src}" target="_blank" rel="noreferrer">${alt || src}</a>`;
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src)) return match;
    if (MEDIA.test(src)) return `<span class="md-media" data-src="${src}" title="${alt}"></span>`;
    return `<img class="md-image" data-src="${src}" alt="${alt}">`;
  };

  // A code span that is a file path (`dist/mac-arm64/Model Loom.app`, `src/main.js:12`, `README.md`) also opens
  // the file, as models write paths in backticks. A space is allowed only after a slash, so `node scripts/a.mjs`
  // stays a command; a bare name needs a known file extension, so `session.close` stays code.
  const FILE_EXT = /\.(?:[cm]?[jt]sx?|json|md|txt|log|css|s[ac]ss|html?|xml|ya?ml|toml|ini|env|lock|csv|py|rb|go|rs|swift|java|kt|c|cc|cpp|h|hpp|mm?|sh|zsh|ps1|bat|plist|png|jpe?g|gif|svg|webp|ico|icns|mp[34]|mov|wav|pdf|zip|dmg|exe|msi|app|asar|blockmap|sha256)$/i;
  function pathOf(code) {
    if (!/^(?:~?\/|\.{1,2}[\\/]|[a-z]:[\\/])?[\w@.+~-][\w@.+~ -]*(?:[\\/][\w@.+~ -]*)*(?::\d+(?::\d+)?)?$/i.test(code)) return null;
    const file = code.replace(/:\d+(?::\d+)?$/, '');
    const separators = (file.match(/[\\/]/g) || []).length;
    if (/ /.test(file) && !/^[^ ]*[\\/]/.test(file)) return null;
    if (!separators) return / /.test(file) || !FILE_EXT.test(file) ? null : code;
    return FILE_EXT.test(file) || separators > 1 || /^(?:~?\/|\.{1,2}[\\/]|[a-z]:[\\/])|[\\/]$/i.test(file) ? code : null;
  }

  // Code spans are left as they are, so a path or link written as code stays code. They are swapped out for
  // placeholders first so bold/italic written around a code span (like **`branch`**) still wraps it.
  function inline(text) {
    const codes = [];
    const hidden = text.replace(/`[^`]+`/g, (m) => {
      codes.push(m.slice(1, -1));
      return `\u0000${codes.length - 1}\u0000`;
    });
    const fragments = [];
    const keep = html => { fragments.push(html); return `\u0001${fragments.length - 1}\u0001`; };
    return hidden
      .replace(/!\[([^\]]*)\]\(([^\s)]+)\)/g, (...args) => keep(image(...args)))
      .replace(/(?<!!)\[([^\]]+)\]\((&lt;[^\n]*?&gt;|[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g, (match, label, target) => {
        const path = target.startsWith('&lt;') ? target.slice(4, -4) : target;
        // Code in the label stays plain code: a path there must not become a link inside this link.
        label = label.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[+i]}</code>`);
        if (/^https?:\/\//i.test(path)) return keep(`<a href="${path}" target="_blank" rel="noreferrer">${label}</a>`);
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return match;
        return keep(`<a class="md-file-link" href="#" data-path="${path}">${label}</a>`);
      })
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/\u0001(\d+)\u0001/g, (_, i) => fragments[+i])
      .replace(/\u0000(\d+)\u0000/g, (_, i) => {
        const path = pathOf(codes[+i]);
        return path ? `<a class="md-file-link" href="#" data-path="${path}"><code>${codes[+i]}</code></a>` : `<code>${codes[+i]}</code>`;
      });
  }

  // Tables: a row is "| a | b |" (the outer bars optional when there are inner ones), the rule under the header
  // is made of dashes with optional colons for the alignment. A \| inside a cell is a bar, not a border.
  const TABLE_ROW = /^\s*\|.*\|\s*$|^[^|]+\|[^|]/;
  const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const cells = (text) => text.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

  // A tool call some models write as text instead of calling the tool (Qwen's <tool_call><function=name>
  // <parameter=key>value</parameter>…, or <tool_call>{"name": …, "arguments": {…}}): nothing ran, and the
  // agent is sent back to call it for real (guardStop in sessions.js). Shown as one line with the tool and
  // its arguments, not as the raw tags. One being streamed has no closing tag yet. Code blocks are left alone.
  const TEXT_CALL = /^[ \t]*(?:<tool_call>\s*(?=<function=|\{)[\s\S]*?(?:<\/tool_call>|$(?![\s\S]))|<function=[\w.-]+>[\s\S]*?(?:<\/function>\s*(?:<\/tool_call>)?|$(?![\s\S])))/gm;
  function textCall(raw) {
    let name = /<function=([\w.-]+)>/.exec(raw)?.[1] || '';
    let args = [...raw.matchAll(/<parameter=([\w.-]+)>\s*([\s\S]*?)\s*(?:<\/parameter>|$)/g)].map(([, key, value]) => [key, value]);
    if (!name) {
      try {
        const call = JSON.parse(raw.replace(/<\/?tool_call>/g, '').trim());
        name = call.name || '';
        const input = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments || call.parameters || {};
        args = Object.entries(input).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]);
      } catch { /* still streaming, or not JSON */ }
    }
    const short = name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
    const note = window.i18n?.t?.('Written as text, not run') || 'Written as text, not run';
    const shown = args.map(([key, value]) => `<span class="text-call-arg"><b>${escape(key)}</b> ${escape(value.replace(/\s+/g, ' ').slice(0, 300))}</span>`).join('');
    return `<div class="text-call" title="${escape(name ? `${name}\n${note}` : note)}"><span class="text-call-name">${escape(short || 'tool call')}</span>${shown}<small>${escape(note)}</small></div>`;
  }

  function render(source) {
    // Tool calls written as text (outside code blocks) become a placeholder line, filled in at the end.
    const calls = [];
    source = (source || '').split(/(```[\s\S]*?(?:```|$))/).map((part, i) => (i % 2 ? part
      : part.replace(TEXT_CALL, (raw) => `\n\u0002${calls.push(textCall(raw)) - 1}\u0002\n`))).join('');
    if (calls.length) return renderLines(source).replace(/<p>\u0002(\d+)\u0002<\/p>/g, (_, i) => calls[+i]);
    return renderLines(source);
  }

  function renderLines(source) {
    const out = [];
    const lines = escape(source || '').split('\n');
    let list = null;
    const closeList = () => {
      if (list) out.push(`</${list}>`);
      list = null;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = /^```(\S*)/.exec(line);
      if (fence) {
        closeList();
        const body = [];
        while (++i < lines.length && !/^```/.test(lines[i])) body.push(lines[i]);
        // A block that is one slash command (a skill the agent asks the user to start) gets a Run button.
        const run = body.length === 1 && /^\/[A-Za-z0-9][\w:.-]*(?:\s|$)/.test(body[0]) ? '<button type="button" class="run">Run</button>' : '';
        // A shell block gets Run (here, in the chat's folder, output folded below) and Run in terminal.
        const shell = !run && body.some((l) => l.trim()) && /^(bash|sh|zsh|shell|console|terminal)$/i.test(fence[1])
          ? '<button type="button" class="run-shell" title="Run in the chat folder">▶ Run</button><button type="button" class="to-terminal" title="Run in terminal">&gt;_</button>' : '';
        out.push(`<div class="code${shell ? ' shell' : ''}"><div class="code-bar"><span>${fence[1]}</span><span class="code-actions">${run}${shell}<button type="button" class="copy">Copy</button></span></div><pre><code>${body.join('\n')}</code></pre></div>`);
        continue;
      }
      // A table: a header row, a |---|:--:| row, then the rows. Models sometimes leave a blank line between the
      // rows; the table goes on over them while the next line is a row again.
      const next = (from) => {
        let j = from;
        while (j < lines.length && !lines[j].trim()) j++;
        return j;
      };
      if (TABLE_ROW.test(line) && next(i + 1) < lines.length && TABLE_RULE.test(lines[next(i + 1)])) {
        closeList();
        const rule = next(i + 1);
        const align = cells(lines[rule]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
        const row = (text, tag) => `<tr>${cells(text).map((c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${tag}>`).join('')}</tr>`;
        const body = [];
        i = rule;
        while (next(i + 1) < lines.length && TABLE_ROW.test(lines[next(i + 1)]) && !TABLE_RULE.test(lines[next(i + 1)])) {
          i = next(i + 1);
          body.push(row(lines[i], 'td'));
        }
        out.push(`<div class="md-table"><table><thead>${row(line, 'th')}</thead><tbody>${body.join('')}</tbody></table></div>`);
        continue;
      }
      // A quote: the lines that start with "> " (Reply and Attach selection as context write them too).
      if (/^\s*&gt;/.test(line)) {
        closeList();
        const quoted = [];
        for (; i < lines.length && /^\s*&gt;/.test(lines[i]); i++) quoted.push(lines[i].replace(/^\s*&gt; ?/, ''));
        i--;
        out.push(`<blockquote>${render(quoted.join('\n').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'))}</blockquote>`);
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (heading) {
        closeList();
        out.push(`<h${heading[1].length + 2}>${inline(heading[2])}</h${heading[1].length + 2}>`);
      } else if (bullet || numbered) {
        const kind = bullet ? 'ul' : 'ol';
        if (list !== kind) {
          closeList();
          out.push(`<${kind}>`);
          list = kind;
        }
        out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
      } else if (!line.trim()) {
        closeList();
      } else {
        closeList();
        out.push(`<p>${inline(line)}</p>`);
      }
    }
    closeList();
    return out.join('');
  }

  window.renderMarkdown = render;
  window.escapeHtml = escape;
})();
