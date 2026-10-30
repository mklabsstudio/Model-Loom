const cursor = document.getElementById('cursor');
const actions = new Set(['click', 'press', 'scroll', 'type', 'key']);
window.cursorOverlay = Object.freeze({
  update({ action, phase }) {
    cursor.dataset.action = actions.has(action) ? action : 'click';
    cursor.dataset.phase = 'pending';
    // Restart a repeated click pulse without retaining any page/model text.
    void cursor.offsetWidth;
    cursor.dataset.phase = phase === 'completed' ? 'completed' : 'pending';
  },
});
