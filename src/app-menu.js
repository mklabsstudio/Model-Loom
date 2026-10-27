// Native submenus behind the header's hamburger button. Renderer actions are explicit commands.
export function appMenuTemplate({ language = 'en', onAction, sidebarOpen = true, canGoBack = false, canGoForward = false }) {
  const uk = language === 'uk';
  const label = (en, translated) => uk ? translated : en;
  const action = (name) => () => onAction(name);
  return [
    { label: label('File', 'Файл'), submenu: [
      { label: label('New session', 'Нова сесія'), accelerator: 'CmdOrCtrl+N', click: action('new-session') },
      { label: label('Search', 'Пошук'), accelerator: 'CmdOrCtrl+K', click: action('search') },
      { type: 'separator' },
      { label: label('Settings', 'Налаштування'), accelerator: 'CmdOrCtrl+,', click: action('settings') },
      { type: 'separator' },
      { role: 'close', label: label('Close window', 'Закрити вікно') },
      { label: label('Quit Model Loom', 'Вийти з Model Loom'), click: action('quit') },
    ] },
    { label: label('Edit', 'Редагування'), submenu: [
      { role: 'undo', label: label('Undo', 'Скасувати') },
      { role: 'redo', label: label('Redo', 'Повторити') },
      { type: 'separator' },
      { role: 'cut', label: label('Cut', 'Вирізати') },
      { role: 'copy', label: label('Copy', 'Копіювати') },
      { role: 'paste', label: label('Paste', 'Вставити') },
      { role: 'selectAll', label: label('Select all', 'Вибрати все') },
    ] },
    { label: label('View', 'Вигляд'), submenu: [
      { label: label('Sidebar', 'Бічна панель'), type: 'checkbox', checked: sidebarOpen, accelerator: 'CmdOrCtrl+B', click: action('sidebar') },
      { type: 'separator' },
      ...[['overview', 'Overview', 'Огляд'], ['terminal', 'Terminal', 'Термінал'], ['changes', 'Changes', 'Зміни'], ['browser', 'Browser', 'Браузер'], ['files', 'Files', 'Файли']]
        .map(([pane, en, translated]) => ({ label: label(en, translated), click: action(`pane:${pane}`) })),
      { type: 'separator' },
      { role: 'resetZoom', label: label('Actual size', 'Фактичний розмір') },
      { role: 'zoomIn', label: label('Zoom in', 'Збільшити') },
      { role: 'zoomOut', label: label('Zoom out', 'Зменшити') },
      { role: 'togglefullscreen', label: label('Full screen', 'Повний екран') },
    ] },
    { label: label('Go', 'Перехід'), submenu: [
      { label: label('Back', 'Назад'), enabled: canGoBack, accelerator: 'Alt+Left', click: action('back') },
      { label: label('Forward', 'Вперед'), enabled: canGoForward, accelerator: 'Alt+Right', click: action('forward') },
    ] },
    { label: label('Help', 'Довідка'), submenu: [
      { label: label('About Model Loom', 'Про Model Loom'), click: action('about') },
    ] },
  ];
}
