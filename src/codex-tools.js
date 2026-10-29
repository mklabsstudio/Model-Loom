// Use the public MCP client protocol for SDK-hosted servers, rather than SDK internals.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { skillMeta } from './plugins.js';

const object = properties => ({ type: 'object', properties, additionalProperties: false });
const string = { type: 'string' };
export const builtinSchemas = {
  Read: { ...object({ file_path: string, offset: { type: 'integer' }, limit: { type: 'integer' } }), required: ['file_path'] },
  Write: { ...object({ file_path: string, content: string }), required: ['file_path', 'content'] },
  Edit: { ...object({ file_path: string, old_string: string, new_string: string, replace_all: { type: 'boolean' } }), required: ['file_path', 'old_string', 'new_string'] },
  Bash: { ...object({ command: string, timeout: { type: 'integer' } }), required: ['command'] },
  Glob: { ...object({ pattern: string, path: string }), required: ['pattern'] },
  Grep: { ...object({ pattern: string, path: string, glob: string }), required: ['pattern'] },
  Skill: { ...object({ skill: string }), required: ['skill'] },
  AskUserQuestion: { type: 'object', properties: { questions: { type: 'array', items: { type: 'object', properties: { question: string, header: string, multiSelect: { type: 'boolean' }, options: { type: 'array', items: { type: 'object', properties: { label: string, description: string, preview: { type: 'string', description: 'Optional image, video or audio preview shown in a gallery above the question card. Use Markdown with project-relative paths, e.g. ![Variant 1](assets/img/variant-1.png). Put media here, not in description; do not repeat these previews in the final answer.' } } } } }, required: ['question', 'options'] } } }, required: ['questions'] },
};
// Every skill a Codex chat may load with Skill, as Claude Code would list them: the runtime plugins' skills
// (Model Loom's own and the selected external ones, "<plugin>:<name>") and the sources Claude Code loads itself
// (project, user, enabled plugins; already shaped by listPlugins). Skills only the user may start are left out.
export function skillCatalog(plugins = [], sources = []) {
  const skills = new Map();
  const add = (slash, file, meta) => { if (!meta.userOnly && !skills.has(slash)) skills.set(slash, { slash, file, description: meta.description || '' }); };
  for (const plugin of plugins) {
    const dir = path.join(plugin.path, 'skills');
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const meta = skillMeta(fs.readFileSync(file, 'utf8'));
      add(`${path.basename(plugin.path)}:${meta.name || entry.name}`, file, meta);
    }
  }
  for (const source of sources) for (const skill of source.skills || []) add(skill.slash, skill.file, skill);
  return [...skills.values()];
}

export const textResult = text => ({ content: [{ type: 'text', text: String(text) }] });

export class CodexTools {
  constructor(options) { this.options = options; this.clients = new Map(); this.tools = new Map(); }
  async setServers(servers = {}) {
    const errors = {};
    for (const [name, server] of Object.entries(servers)) {
      if (this.clients.get(name)?.server === server) continue;
      let client;
      try {
        let transport;
        if (server.type === 'sdk') {
          const pair = InMemoryTransport.createLinkedPair();
          await server.instance.connect(pair[0]);
          transport = pair[1];
        } else if (server.type === 'http' || server.type === 'sse') {
          const Type = server.type === 'sse' ? SSEClientTransport : StreamableHTTPClientTransport;
          transport = new Type(new URL(server.url), { requestInit: { headers: server.headers || {} } });
        } else if (server.command) {
          transport = new StdioClientTransport({ command: server.command, args: server.args || [], env: { ...process.env, ...server.env }, stderr: 'pipe' });
        } else throw new Error('Unsupported MCP server transport');
        client = new Client({ name: 'model_loom', version: '0.1.5' });
        await client.connect(transport);
        let cursor;
        do {
          const page = await client.listTools(cursor ? { cursor } : {});
          for (const tool of page.tools) this.tools.set(`mcp__${name}__${tool.name}`, { ...tool, client, server: name });
          cursor = page.nextCursor;
        } while (cursor);
        await this.clients.get(name)?.client.close();
        this.clients.set(name, { server, client });
      } catch (error) { await client?.close().catch(() => {}); errors[name] = error.message; }
    }
    return { errors };
  }
  schemas() {
    const allowed = this.options.tools;
    return [
      ...Object.entries(builtinSchemas).filter(([name]) => !allowed || allowed.includes(name)).map(([name, inputSchema]) => ({ type: 'function', name, description: name === 'Skill' ? this.skillDescription() : `Model Loom ${name} tool. Use this app tool for project work.`, inputSchema })),
      ...[...this.tools].filter(([name]) => !this.options.disallowedTools?.includes(name)).map(([name, tool]) => ({ type: 'function', name, description: tool.description || name, inputSchema: tool.inputSchema })),
    ];
  }
  // The Skill tool lists the chat's skills like Claude Code's: load one when the task matches its description.
  skillDescription() {
    const skills = this.options.skillCatalog || [];
    return ['Load a skill: its instructions for the task. When a task matches a skill below, call Skill with its name first, then follow the instructions it returns.',
      ...(skills.length ? ['', 'Available skills:', ...skills.map(skill => `- ${skill.slash}: ${skill.description.replace(/\s+/g, ' ').slice(0, 250)}`)] : [])].join('\n');
  }
  async call(name, input, signal) {
    const tool = this.tools.get(name);
    if (tool) return tool.client.callTool({ name: tool.name, arguments: input }, undefined, { timeout: 2 * 60 * 60_000, signal });
    if (!builtinSchemas[name] || (this.options.tools && !this.options.tools.includes(name))) throw new Error(`Tool ${name} is unavailable for this role.`);
    const cwd = this.options.cwd;
    const file = path.resolve(cwd, input.file_path || input.path || '.');
    if (name === 'Read') {
      const stat = fs.statSync(file);
      if (stat.size > 20 * 1024 * 1024) throw new Error('File is too large; read a smaller file.');
      if (/\.(png|jpe?g|gif|webp)$/i.test(file)) return { content: [{ type: 'image', data: fs.readFileSync(file).toString('base64'), mimeType: /\.jpe?g$/i.test(file) ? 'image/jpeg' : `image/${path.extname(file).slice(1).toLowerCase()}` }] };
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      return textResult(lines.slice(Math.max(0, (input.offset || 1) - 1), Math.max(0, (input.offset || 1) - 1) + Math.min(input.limit || 2000, 4000)).join('\n'));
    }
    if (name === 'Write') { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, input.content); return textResult(`Saved ${file}`); }
    if (name === 'Edit') {
      const before = fs.readFileSync(file, 'utf8');
      if (!input.old_string || !before.includes(input.old_string)) throw new Error('old_string was not found. Read the file again.');
      if (!input.replace_all && before.indexOf(input.old_string) !== before.lastIndexOf(input.old_string)) throw new Error('old_string is ambiguous; supply more context.');
      fs.writeFileSync(file, input.replace_all ? before.replaceAll(input.old_string, input.new_string) : before.replace(input.old_string, input.new_string));
      return textResult(`Edited ${file}`);
    }
    const safePattern = pattern => {
      if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) throw new Error('Use the path field to search outside the current directory.');
      return pattern;
    };
    if (name === 'Glob') return textResult(fs.globSync(safePattern(input.pattern), { cwd: file, exclude: ['**/node_modules/**', '**/.git/**'] }).slice(0, 1000).join('\n'));
    if (name === 'Grep') {
      const regex = new RegExp(input.pattern, 'i');
      const directFile = fs.statSync(file).isFile();
      const files = directFile ? [file] : fs.globSync(safePattern(input.glob || '**/*'), { cwd: file, exclude: ['**/node_modules/**', '**/.git/**'] }).slice(0, 2000).map(f => path.join(file, f));
      const matches = [];
      for (const target of files) {
        if (!directFile) {
          const relative = path.relative(fs.realpathSync(file), fs.realpathSync(target));
          if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
        }
        if (!fs.statSync(target).isFile() || fs.statSync(target).size > 1024 * 1024) continue;
        const content = fs.readFileSync(target, 'utf8');
        if (content.includes('\0')) continue;
        content.split('\n').forEach((line, index) => { if (matches.length < 500 && regex.test(line)) matches.push(`${target}:${index + 1}:${line.slice(0, 500)}`); });
      }
      return textResult(matches.join('\n') || 'No matches.');
    }
    if (name === 'Bash') return new Promise(resolve => {
      const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh';
      let child;
      const stopTree = () => {
        if (!child?.pid) return;
        if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
        else { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already exited */ } }
      };
      child = execFile(shell, process.platform === 'win32' ? ['/d', '/s', '/c', input.command] : ['-lc', input.command], { cwd, env: this.options.env, signal, detached: process.platform !== 'win32', timeout: Math.min(input.timeout || 120_000, 600_000), maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (error?.killed || signal?.aborted) stopTree();
        signal?.removeEventListener('abort', stopTree);
        resolve({ ...textResult(`${stdout || ''}${stderr || ''}${error ? `\nExit: ${error.code || error.message}` : ''}`), isError: !!error });
      });
      signal?.addEventListener('abort', stopTree, { once: true });
    });
    if (name === 'Skill') {
      const asked = String(input.skill || '').replace(/^\//, '');
      const wanted = asked.split(':').pop();
      const listed = (this.options.skillCatalog || []);
      const known = listed.find(skill => skill.slash === asked) || listed.find(skill => skill.slash.split(':').pop() === wanted);
      if (known && fs.existsSync(known.file)) return textResult(`Base directory for this skill: ${path.dirname(known.file)}\n\n${fs.readFileSync(known.file, 'utf8')}`);
      if (!/^[\w-]+$/.test(wanted)) throw new Error('Invalid skill name');
      for (const plugin of this.options.plugins || []) {
        const target = path.join(plugin.path, 'skills', wanted, 'SKILL.md');
        if (fs.existsSync(target)) return textResult(fs.readFileSync(target, 'utf8'));
      }
      throw new Error('Skill unavailable. Read the relevant project instructions and continue.');
    }
    throw new Error(`Tool ${name} is unavailable.`);
  }
  async close() { await Promise.allSettled([...this.clients.values()].map(c => c.client.close())); this.clients.clear(); }
}
