// Collects the licenses of the packages Model Loom ships (the production dependencies in package-lock.json that
// are installed) into src/licenses.json, which Settings → Licenses shows, and THIRD_PARTY_NOTICES.md for the
// repository. Runs before every build (npm run dist), so the list follows the dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

// Anthropic's packages are not open source: "© Anthropic PBC. All rights reserved", under Anthropic's terms.
const PROPRIETARY = /^@anthropic-ai\/claude-agent-sdk/;
const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.|-|$)/i;

const repoUrl = (repository) => {
  const url = typeof repository === 'string' ? repository : repository?.url;
  return url ? url.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/\.git$/, '').replace(/^github:/, 'https://github.com/') : '';
};

const packages = [];
for (const [where, entry] of Object.entries(lock.packages)) {
  if (!where || entry.dev || !where.startsWith('node_modules/')) continue;
  const dir = path.join(root, where);
  if (!fs.existsSync(path.join(dir, 'package.json'))) continue;          // an optional package for another platform
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const name = meta.name || where.slice(where.lastIndexOf('node_modules/') + 13);
  if (packages.some((p) => p.name === name && p.version === meta.version)) continue;
  const files = fs.readdirSync(dir).filter((f) => LICENSE_FILE.test(f)).sort();
  const text = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim()).join('\n\n');
  const license = typeof meta.license === 'string' ? meta.license : meta.license?.type || (meta.licenses || []).map((l) => l.type || l).join(' OR ');
  packages.push({
    name,
    version: meta.version,
    license: PROPRIETARY.test(name) ? 'Proprietary (Anthropic)' : license || 'see text',
    proprietary: PROPRIETARY.test(name),
    homepage: meta.homepage || repoUrl(meta.repository),
    author: typeof meta.author === 'string' ? meta.author : meta.author?.name || '',
    text,
  });
}
packages.sort((a, b) => Number(b.proprietary) - Number(a.proprietary) || a.name.localeCompare(b.name));

const electron = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/electron/package.json'), 'utf8'));
const out = {
  generated: new Date().toISOString().slice(0, 10),
  app: { name: pkg.productName || pkg.name, version: pkg.version, license: pkg.license || 'UNLICENSED' },
  electron: { version: electron.version, license: electron.license },
  packages,
};
fs.writeFileSync(path.join(root, 'src', 'licenses.json'), `${JSON.stringify(out, null, 1)}\n`);

const counts = packages.filter((p) => !p.proprietary).reduce((c, p) => ({ ...c, [p.license]: (c[p.license] || 0) + 1 }), {});
const md = [
  '# Third-party notices',
  '',
  `${out.app.name} ${out.app.version} is licensed under the ${out.app.license} License (see LICENSE). It ships with the software below. Each part keeps its own license; the license of ${out.app.name}'s own code does not cover it.`,
  '',
  '## Claude Agent SDK and Claude Code (Anthropic)',
  '',
  'Not open source. © Anthropic PBC. All rights reserved. Use is subject to Anthropic\'s Commercial Terms of Service and the legal agreements at https://code.claude.com/docs/en/legal-and-compliance. Model Loom installs these packages from npm as they are published and does not modify them. Model Loom is not made, endorsed or supported by Anthropic.',
  '',
  ...packages.filter((p) => p.proprietary).map((p) => `- ${p.name} ${p.version}`),
  '',
  '## Codex CLI (OpenAI)',
  '',
  'The official Codex CLI is licensed under Apache-2.0. Model Loom bundles the pinned npm package and runs its native app-server without modifying the CLI executable. Its license is separate from Model Loom’s MIT license. Source and license: https://github.com/openai/codex. Model Loom is not made, endorsed or supported by OpenAI. Access to GPT models through a ChatGPT account depends on the account plan and OpenAI’s service terms.',
  '',
  ...packages.filter((p) => p.name === '@openai/codex' || p.name.startsWith('@openai/codex-')).map((p) => `- ${p.name} ${p.version} (${p.license})`),
  '',
  '## Electron and Chromium',
  '',
  `Electron ${out.electron.version} (${out.electron.license}), which includes Chromium and other open-source software. Their full license texts are in the app: Model Loom.app/Contents/Resources/LICENSE.electron.txt and LICENSES.chromium.html.`,
  '',
  '## Open-source packages',
  '',
  `${packages.filter((p) => !p.proprietary).length} packages: ${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')}.`,
  '',
  ...packages.filter((p) => !p.proprietary).flatMap((p) => [
    `### ${p.name} ${p.version}`,
    '',
    `License: ${p.license}${p.homepage ? ` · ${p.homepage}` : ''}`,
    '',
    ...(p.text ? ['```', p.text, '```', ''] : []),
  ]),
].join('\n');
fs.writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), md);
console.log(`licenses: ${packages.length} packages (${packages.filter((p) => p.proprietary).length} Anthropic), src/licenses.json, THIRD_PARTY_NOTICES.md`);
