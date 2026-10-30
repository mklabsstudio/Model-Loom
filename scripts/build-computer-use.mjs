// Compile the local desktop helper, or copy a verified native prebuild when cross-packaging.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export function buildComputerUse({ outDir, arch = process.arch, platform = process.platform } = {}) {
  if (!['darwin', 'win32'].includes(platform)) return null;
  if (!(platform === 'darwin' ? ['arm64', 'x64'] : ['x64']).includes(arch)) throw new Error(`Unsupported Computer Use architecture: ${platform}-${arch}`);
  const source = path.join(root, 'src', 'native', platform === 'win32' ? 'computer-use-windows.cs' : 'computer-use.swift');
  const manifest = path.join(root, 'src', 'native', 'computer-use-windows.manifest');
  const digest = crypto.createHash('sha256').update(fs.readFileSync(source)).update(platform === 'win32' ? fs.readFileSync(manifest) : '').update(`${platform}-${arch}-v1`).digest('hex');
  const directory = path.join(root, 'build', 'computer-use', `${platform}-${arch}`);
  const binary = path.join(directory, platform === 'win32' ? 'computer-use.exe' : 'computer-use');
  const marker = `${binary}.sha256`;
  const current = fs.existsSync(binary) && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === digest;
  if (!current) {
    if (platform !== process.platform) throw new Error(`A current ${platform}-${arch} Computer Use prebuild is required. Run npm run build:computer on ${platform === 'win32' ? 'Windows x64' : 'macOS'} and copy the binary and .sha256 into ${directory}.`);
    fs.mkdirSync(directory, { recursive: true });
    if (platform === 'win32') {
      const framework = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
      const compiler = path.join(framework, 'csc.exe');
      if (!fs.existsSync(compiler)) throw new Error('Computer Use requires the Windows .NET Framework 4.8 compiler.');
      execFileSync(compiler, ['/nologo', '/optimize+', '/platform:x64', '/target:exe', `/out:${binary}`, `/win32manifest:${manifest}`,
        '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
        ...['UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll'].map(name => `/reference:${path.join(framework, 'WPF', name)}`), source], { stdio: 'inherit', windowsHide: true });
    } else {
      execFileSync('xcrun', ['swiftc', '-parse-as-library', '-O', '-target', `${arch === 'x64' ? 'x86_64' : arch}-apple-macosx14.0`, '-module-cache-path', path.join(root, 'build', 'computer-use', '.swift-cache'), source, '-o', binary], { stdio: 'inherit' });
      execFileSync('codesign', ['--force', '--sign', '-', binary], { stdio: 'inherit' });
    }
    fs.writeFileSync(marker, digest);
  }
  if (!outDir || path.resolve(outDir) === directory) return binary;
  fs.mkdirSync(outDir, { recursive: true });
  const destination = path.join(outDir, path.basename(binary));
  fs.copyFileSync(binary, destination); fs.copyFileSync(marker, `${destination}.sha256`);
  return destination;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildComputerUse();
