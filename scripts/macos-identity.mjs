// macOS app identity shared by the development app (macos-dev-app.mjs) and the packaged build
// (macos-after-pack.mjs): an own LC_UUID for the main executable and the signing identity.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

// Local Network privacy tracks an app by its main executable's LC_UUID. The prebuilt Electron binary
// has the same UUID in every app built on that Electron version (the Claude desktop app included), so
// macOS mixes their Local Network grants up. Give this copy a UUID of its own (random unless `uuid`,
// 32 hex digits, is given); the marker file keeps a second run from patching again.
export function giveOwnUuid(executable, marker, uuid = crypto.randomUUID().replace(/-/g, '')) {
  const uuidText = /uuid ([0-9A-F-]{36})/.exec(execFileSync('otool', ['-l', executable], { encoding: 'utf8' }))?.[1];
  if (!uuidText || fs.existsSync(marker)) return;
  const binary = fs.readFileSync(executable);
  const current = Buffer.from(uuidText.replace(/-/g, ''), 'hex');
  const at = binary.indexOf(current);
  if (at < 0 || binary.indexOf(current, at + 1) >= 0) throw new Error('LC_UUID not found exactly once; not patching');
  const fresh = Buffer.from(uuid, 'hex');
  fresh.copy(binary, at);
  fs.writeFileSync(executable, binary);
  fs.writeFileSync(marker, `${uuidText} -> ${fresh.toString('hex')}\n`);
}

// macOS does not hold a Local Network grant for an ad-hoc signature, so use a real identity when there
// is one: AGENT_DESK_SIGN_IDENTITY, else the first "Apple Development" or "Developer ID Application"
// certificate in the keychain, else ad-hoc ('-').
export function signingIdentity() {
  if (process.env.AGENT_DESK_SIGN_IDENTITY) return process.env.AGENT_DESK_SIGN_IDENTITY;
  const list = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
  const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(?:Apple Development|Developer ID Application):/m.exec(list);
  return match ? match[1] : '-';
}

export const describeIdentity = (identity) =>
  identity === '-' ? 'ad-hoc: Local Network access may not stick' : 'with a developer certificate';
