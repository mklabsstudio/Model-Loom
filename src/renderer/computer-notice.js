// The frame shows on every display; the notice only where the query carries its text.
const query = new URLSearchParams(location.search);
const notice = document.getElementById('notice');
if (query.get('message')) {
  document.documentElement.lang = query.get('language') || 'en';
  document.getElementById('message').textContent = query.get('message');
  document.getElementById('stop').textContent = query.get('stop') || '';
  notice.style.top = `${(Number(query.get('top')) || 0) + 10}px`;
  notice.hidden = false;
}
