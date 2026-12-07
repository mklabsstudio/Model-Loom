import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

// A role's tools are capabilities, not permission grants. PreToolUse and canUseTool still decide access.
export function roleTools(member, { lead = false, delegatedCode = false, agents = false } = {}) {
  const roles = member?.roles || ['code', 'research'];
  const custom = !!member?.custom?.trim();
  const tools = new Set(['Read', 'Glob', 'Grep', 'Skill']);
  if (lead) tools.add('AskUserQuestion');
  if (custom || roles.some(r => ['leader', 'code', 'design', 'model3d', 'testing', 'testing-noshot', 'split'].includes(r))) {
    for (const name of ['Write', 'Edit', 'Bash']) tools.add(name);
  } else if (roles.some(r => ['text', 'docs'].includes(r)) && !delegatedCode) {
    for (const name of ['Write', 'Edit']) tools.add(name);
  }
  if (custom || roles.includes('research') || roles.includes('weave') || roles.includes('leader')) for (const name of ['WebSearch', 'WebFetch']) tools.add(name);
  if (agents && !member) tools.add('Agent');
  return [...tools];
}

const MATCH = {
  computer: /computer[ -]?use|@computer|desktop app|accessibility|керу(?:й|вати|вання).*програм|відкрий.*(?:калькулятор|textedit)|управл.*программ|настільн.*застосунк/i,
  images: /image|logo|png|illustrat|зображ|логотип|лого|картин|намал|изображ|рисунок/i,
  // A change to a picture that exists: edit, inpaint, outpaint, upscale, reference.
  image_edit: /\bedit|redraw|brighter|darker|remove (?:the )?background|upscale|inpaint|outpaint|змін|прибер|замін|яскрав|світліш|темніш|збільш|розшир|редаг|перемал|измен|убер|замен|ярче|светлее|темнее|увелич|перерис/i,
  // A task that names a page file or screenshots gets page_check without an extra round trip.
  browser: /browser|localhost|https?:\/\/|screenshot|скріншот|скриншот|\.html?\b|canvas|page_check|браузер|відкрий.*(?:сайт|сторін)|открой.*(?:сайт|страниц)/i,
  video: /video|відео|видео|\.mp4\b/i,
  speech: /speech|voice|озвуч|голос|\.mp3\b/i,
  transcription: /transcri|розшифр|расшифр|субтитр/i,
  audio: /music|sound effect|аудіо|аудио|музик|музык|звуков/i,
  remote: /windows|remote|віддален|удален|bridge|powershell/i,
};

const IMAGE_PATH = /\.(?:png|jpe?g|webp|gif|bmp|avif|heic)$/i;

// Every group is lazy. The control tool stays callable even when the current prompt doesn't match a keyword.
export class ToolAccess {
  constructor({ groups = {}, servers = {} } = {}) {
    this.groups = groups;
    this.enabled = new Set();
    this.updates = Promise.resolve();
    this.servers = { ...servers, tools: createSdkMcpServer({ name: 'tools', version: '1.0.0', alwaysLoad: true,
      tools: [tool('enable_tools', 'Load additional tools for this task. Call once for a needed group, then use the returned tool names. Already enabled groups are reused.', {
        group: z.enum(Object.keys(groups).length ? Object.keys(groups) : ['none']),
      }, async ({ group }) => {
        try {
          const fresh = !this.enabled.has(group);
          const text = await this.enable(group);
          if (fresh) {
            this.refreshPending = true;
            this.pendingNames = [...(this.pendingNames || []), ...this.names[group]];
          }
          return { content: [{ type: 'text', text: fresh ? 'Additional tools configured. End this response now without further tool calls. Model Loom will continue the same task automatically with the updated schemas.' : text }] };
        }
        catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
      })],
    }) };
  }

  attach(query) { this.query = query; }

  // The SDK registers loaded tools at once, so the AI often goes on in the same response and uses them. Then the
  // task is done or still running, and a "continue" message would only make it answer again (an image shown twice).
  observe(message) {
    if (!this.refreshPending || message?.type !== 'assistant' || message.parent_tool_use_id) return;
    const loaded = (name) => this.pendingNames.some((pattern) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
    if ((message.message?.content || []).some((block) => block.type === 'tool_use' && loaded(block.name))) {
      this.refreshPending = false;
      this.pendingNames = [];
    }
  }

  continuation() {
    if (!this.refreshPending) return null;
    this.refreshPending = false;
    this.pendingNames = [];
    return '<system-reminder>Additional tools are now loaded with their schemas. Continue the original user task from the current project state. Reuse existing files and completed work.</system-reminder>';
  }

  enable(group) {
    const run = this.updates.then(async () => {
      if (!this.groups[group]) throw new Error(`Tool group ${group} is unavailable for this role.`);
      if (!this.enabled.has(group)) {
        const { servers, names, commit } = await this.groups[group]();
        const next = { ...this.servers, ...servers };
        if (!this.query) throw new Error('The session is not ready yet.');
        // The SDK keeps an already registered server and ignores a new instance under its name, so a server a group
        // rebuilds with more tools (images: edit_image, then generate_image) goes away first and comes back with them.
        const rebuilt = Object.keys(servers).filter(name => this.servers[name] && this.servers[name] !== servers[name]);
        if (rebuilt.length) await this.query.setMcpServers(Object.fromEntries(Object.entries(this.servers).filter(([name]) => !rebuilt.includes(name))));
        const result = await this.query.setMcpServers(next);
        if (Object.keys(result.errors || {}).length) {
          if (rebuilt.length) await this.query.setMcpServers(this.servers);
          throw new Error(`Could not load ${group}: ${JSON.stringify(result.errors)}`);
        }
        commit?.();
        this.servers = next;
        this.enabled.add(group);
        this.names ||= {};
        this.names[group] = names;
      }
      return `Tools ready: ${this.names[group].join(', ')}. Call them directly; no ToolSearch is needed.`;
    });
    this.updates = run.catch(() => {});
    return run;
  }

  async prepare(text, attachments = []) {
    const skills = attachments.filter(a => a.kind === 'skill').map(a => a.id || '').join(' ');
    // An attached picture is usually something to change.
    const picture = attachments.some(a => a.kind === 'image' || IMAGE_PATH.test(a.path || ''));
    for (const group of Object.keys(this.groups)) {
      if (MATCH[group]?.test(`${text}\n${skills}`) || (group === 'image_edit' && picture)) await this.enable(group);
    }
  }

  prompt() {
    return '# Additional tools\nOnly the tools for your role are loaded. For ' + Object.keys(this.groups).join(', ')
      + ', call mcp__tools__enable_tools with group first, then call the returned tools directly. Reuse successful results.';
  }
}
