import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

let show;
mock.module('electron', { namedExports: { BrowserWindow: class {} } });
const { requestComputerPermission } = await import('../src/computer-permissions.js');
const target = { name: 'Calculator', bundleId: 'com.apple.calculator', path: '/System/Applications/Calculator.app' };
const options = controller => ({ parent: {}, target, signal: controller.signal, language: 'en', stopLabel: 'Cmd+Shift+Esc', show: (...args) => show(...args) });

for (const [language, buttons] of [
  ['en', ['Deny', 'Allow Once', 'Allow in this chat']],
  ['uk', ['Відхилити', 'Дозволити один раз', 'Дозволити в цьому чаті']],
]) for (const [index, scope] of [[0, 'deny'], [1, 'once'], [2, 'chat']]) {
  test(`${language} permission choice ${buttons[index]} produces only ${scope} access`, async () => {
    const controller = new AbortController();
    show = async (parent, prompt) => {
      assert.ok(parent);
      assert.deepEqual(prompt.buttons, buttons);
      assert.equal(prompt.defaultId, 0);
      assert.equal(prompt.cancelId, 0);
      assert.equal(prompt.signal, controller.signal);
      assert.ok(prompt.detail.includes(target.path));
      return { response: index };
    };
    assert.equal(await requestComputerPermission({ ...options(controller), language }), scope);
  });
}

test('Stop before or during a permission dialog cannot grant access', async () => {
  const controller = new AbortController();
  show = async () => { controller.abort(); return { response: 2 }; };
  assert.equal(await requestComputerPermission(options(controller)), 'deny');
  show = async () => { assert.fail('must not show a dialog after Stop'); };
  assert.equal(await requestComputerPermission(options(controller)), 'deny');
});

test('unexpected dialog responses never grant access', async () => {
  for (const response of [undefined, -1, 99, '2', '__proto__']) {
    show = async () => ({ response });
    assert.equal(await requestComputerPermission(options(new AbortController())), 'deny');
  }
});

test('every app language has its own Computer Use texts', async () => {
  const { COMPUTER_LANGUAGES, computerTexts } = await import('../src/computer-texts.js');
  const fs = await import('node:fs');
  const locales = fs.readdirSync(new URL('../src/renderer/locales/', import.meta.url)).map(file => file.replace(/\.js$/, ''));
  assert.deepEqual([...COMPUTER_LANGUAGES].sort(), ['en', ...locales].sort());
  const english = computerTexts('en');
  for (const language of COMPUTER_LANGUAGES) {
    const text = computerTexts(language);
    assert.equal(text.language, language);
    assert.equal(text.buttons.length, 3);
    assert.ok(text.allow('Calculator').includes('Calculator'));
    assert.ok(text.detail('⌘⇧Esc').includes('⌘⇧Esc'));
    if (language !== 'en') for (const key of ['notice', 'stop', 'tray']) assert.notEqual(text[key], english[key], `${language}.${key}`);
  }
  assert.equal(computerTexts('xx').language, 'en');
});
