// The frame shows on every display; the notice only where the query carries its text.
const query = new URLSearchParams(location.search);
const notice = document.getElementById('notice');
if (query.get('message')) {
  document.documentElement.lang = query.get('language') || 'en';
  document.getElementById('message').textContent = query.get('message');
  const stop = document.getElementById('stop');
  document.getElementById('stop-label').textContent = query.get('stop') || '';
  document.getElementById('shortcut').textContent = query.get('shortcut') ? `(${query.get('shortcut')})` : '';
  // The window is click-through; over the button it takes the mouse so the click stops the task.
  stop.addEventListener('mouseenter', () => window.computerNotice?.hover(true));
  stop.addEventListener('mouseleave', () => window.computerNotice?.hover(false));
  stop.addEventListener('click', () => window.computerNotice?.stop());
  notice.style.top = `${(Number(query.get('top')) || 0) + 10}px`;
  notice.hidden = false;
}
