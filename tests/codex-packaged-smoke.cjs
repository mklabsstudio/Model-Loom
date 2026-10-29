// Verify executable resolution, enforced storage and OAuth start/cancel from an
// actual packaged asar. No browser is opened and no user account is signed in.
const { app } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-packaged-auth-'));
app.setPath('userData', path.join(home, 'electron'));
app.whenReady().then(async () => {
  let account;
  try {
    const archive = process.argv[2];
    assert.ok(archive, 'Pass the packaged app.asar path');
    const { CodexAccount, codexExecutable } = await import(pathToFileURL(path.join(archive, 'src/codex-account.js')).href);
    const executable = codexExecutable();
    assert.match(executable, /app\.asar\.unpacked/);
    assert.ok(fs.existsSync(executable), 'Bundled native Codex executable is missing');
    let authHost;
    account = new CodexAccount({ home: path.join(home, 'codex'), openExternal: async url => { authHost = new URL(url).hostname; } });
    const before = await account.status();
    assert.equal(before.loggedIn, false);
    assert.equal(before.storage, 'keyring');
    const login = await account.login();
    assert.equal(login.pending, true);
    assert.equal((await account.status()).pending, true);
    assert.equal(authHost, 'auth.openai.com');
    await account.cancel();
    assert.equal((await account.status()).pending, false);
    assert.equal(fs.existsSync(path.join(home, 'codex/auth.json')), false);
    console.log(JSON.stringify({ ok: true, packagedBinary: true, keyringEnforced: true, officialOAuth: true, cancellation: true, plaintextAuthFile: false }));
    account.close();
    app.quit();
  } catch(error) { console.error(error.stack); account?.close(); app.exit(1); }
});
app.on('quit',()=>fs.rmSync(home,{recursive:true,force:true}));
