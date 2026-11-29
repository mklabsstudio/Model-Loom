// One-off probes of the project's own code. A Jeep coder ran 95 `node -e` probes in its first 40 minutes, each one
// typing the same ~500 characters of setup (load the modules, build the track, make the car, step it, print) to look
// at one value of one seed. The runs took 47 s in all; the cost was a model step for each look. At the 4th probe that
// loads the project's modules, and once more at the 15th, the member is told to put the setup in one script with
// arguments and to make each run answer several questions. Probes load slightly different module sets, so all
// count together.

const AT = new Set([4, 15]);

// The modules a `node -e` probe loads, as one key ('' for a command that is not such a probe).
export function probeKey(command) {
  const text = String(command || '');
  if (!/(^|&&|;|\|)\s*node\s+(?:--[\w-]+(?:=\S+)?\s+)*-(?:e|p|-eval|-print)\b/.test(text)) return '';
  const modules = [...text.matchAll(/(?:require\(\s*|import\(\s*|from\s+)['"`]([^'"`]+)['"`]/g)]
    .map((m) => m[1]).filter((name) => /^[./]/.test(name));
  return [...new Set(modules)].sort().join(' ');
}

export const probeHint = (count, modules) => `This is your ${count}th one-off \`node -e\` probe of the project's code (this one loads ${modules}). `
  + 'Put that setup in ONE script with arguments (for example tools/trace.js --seed 3 --seconds 20 --every 0.5 --fields x,vx,angle) and call it instead of retyping it. '
  + 'Make each run answer several questions at once: several seeds or cases and every value you suspect, so one look replaces several; change the code only after reading all of it.';

export class ProbeHints {
  constructor() {
    this.count = 0;
  }

  // A finished tool call → the hint to add to its result, or null.
  check({ tool_name: name, tool_input: input = {} }) {
    if (name !== 'Bash') return null;
    const key = probeKey(input.command);
    if (!key) return null;
    this.count++;
    return AT.has(this.count) ? probeHint(this.count, key) : null;
  }
}
