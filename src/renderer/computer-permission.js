// Fills the permission prompt from the query string; all text goes in as textContent.
const prompt = JSON.parse(new URLSearchParams(location.search).get('prompt') || '{}');
const buttons = Array.isArray(prompt.buttons) ? prompt.buttons : [];
document.documentElement.lang = prompt.language === 'uk' ? 'uk' : 'en';
document.title = prompt.title || '';
document.getElementById('message').textContent = prompt.message || '';
document.getElementById('detail').textContent = prompt.detail || '';

// Buttons arrive as [deny, once, chat]; they are shown chat / once / deny, deny last.
const kinds = ['deny', 'once', 'chat'];
const list = document.getElementById('buttons');
for (const index of [2, 1, 0]) {
  if (!buttons[index]) continue;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = kinds[index];
  button.textContent = buttons[index];
  button.addEventListener('click', () => window.permission.choose(index));
  list.append(button);
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') window.permission.choose(0);
});
window.permission.size(document.querySelector('main').getBoundingClientRect().height);
