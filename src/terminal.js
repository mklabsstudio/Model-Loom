// Panel terminals: the user's login shell on a real pseudo-terminal (node-pty), sized to the panel.
import { createRequire } from 'node:module';

const pty = createRequire(import.meta.url)('node-pty');
const terminals = new Map();

export function openTerminal({ id, cwd, cols, rows, env, onData, onExit }) {
  closeTerminal(id);
  // Windows: PowerShell through ConPTY; elsewhere the login shell.
  const [shell, args] = process.platform === 'win32' ? ['powershell.exe', ['-NoLogo']] : [process.env.SHELL || '/bin/zsh', ['-il']];
  const term = pty.spawn(shell, args, {
    name: 'xterm-256color',
    cols: Math.max(20, cols | 0),
    rows: Math.max(5, rows | 0),
    cwd,
    env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  });
  term.onData(onData);
  term.onExit(({ exitCode }) => {
    if (terminals.get(id) === term) terminals.delete(id);
    onExit(exitCode);
  });
  terminals.set(id, term);
}

export function writeTerminal(id, data) {
  terminals.get(id)?.write(data);
}

export function resizeTerminal(id, cols, rows) {
  terminals.get(id)?.resize(Math.max(20, cols | 0), Math.max(5, rows | 0));
}

export function closeTerminal(id) {
  const term = terminals.get(id);
  if (!term) return;
  terminals.delete(id);
  term.kill();
}

export function closeAllTerminals() {
  for (const id of [...terminals.keys()]) closeTerminal(id);
}
