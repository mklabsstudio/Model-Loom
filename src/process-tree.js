import { execFile } from 'node:child_process';

// Stops a shell command with everything it started. On macOS and Linux the child must be spawned with detached: true
// (its own process group); on Windows taskkill /T walks the tree. onError gets a failure other than "already gone".
export function killProcessTree(child, { signal = 'SIGTERM', onError } = {}) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => { if (error) onError?.(error); });
    return;
  }
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') onError?.(error); }
}
