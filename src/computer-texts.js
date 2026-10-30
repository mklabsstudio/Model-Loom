// Computer Use texts shown by the main process: the session notice, the tray item and the permission window.
// Every app language has an entry; an unknown language falls back to English.
const TEXTS = {
  en: {
    notice: 'AI is controlling your computer', stop: 'Stop', tray: 'Stop Computer Use',
    allow: name => `Allow control of “${name}”?`,
    detail: stop => `The agent can view windows, click controls and type text. Allow Once applies only to this task. Allow in this chat remembers this app for this chat, also after a restart, until access is released or the chat is deleted. Controls use the foreground. Stop with ${stop} or Stop in the chat.`,
    buttons: ['Deny', 'Allow Once', 'Allow in this chat'],
  },
  uk: {
    notice: 'AI керує вашим комп’ютером', stop: 'Зупинити', tray: 'Зупинити Computer Use',
    allow: name => `Дозволити керування «${name}»?`,
    detail: stop => `Агент зможе переглядати вікна, натискати кнопки й вводити текст. «Дозволити один раз» — лише для поточної задачі. «Дозволити в цьому чаті» — запам’ятати дозвіл для цього застосунку в цьому чаті, також після перезапуску (поки доступ не відкликано або чат не видалено). Керування використовує активне вікно. Зупинка: ${stop} або Stop у чаті.`,
    buttons: ['Відхилити', 'Дозволити один раз', 'Дозволити в цьому чаті'],
  },
  de: {
    notice: 'KI steuert Ihren Computer', stop: 'Stoppen', tray: 'Computer Use stoppen',
    allow: name => `Steuerung von „${name}“ erlauben?`,
    detail: stop => `Der Agent kann Fenster ansehen, Bedienelemente anklicken und Text eingeben. „Einmal erlauben“ gilt nur für diese Aufgabe. „In diesem Chat erlauben“ merkt sich diese App für diesen Chat, auch nach einem Neustart, bis der Zugriff freigegeben oder der Chat gelöscht wird. Die Steuerung nutzt das Fenster im Vordergrund. Stoppen mit ${stop} oder Stop im Chat.`,
    buttons: ['Ablehnen', 'Einmal erlauben', 'In diesem Chat erlauben'],
  },
  es: {
    notice: 'La IA está controlando tu ordenador', stop: 'Detener', tray: 'Detener Computer Use',
    allow: name => `¿Permitir el control de «${name}»?`,
    detail: stop => `El agente puede ver ventanas, pulsar controles y escribir texto. «Permitir una vez» se aplica solo a esta tarea. «Permitir en este chat» recuerda esta app para este chat, también tras reiniciar, hasta que se retire el acceso o se elimine el chat. El control usa la ventana en primer plano. Detén con ${stop} o con Stop en el chat.`,
    buttons: ['Denegar', 'Permitir una vez', 'Permitir en este chat'],
  },
  fr: {
    notice: 'L’IA contrôle votre ordinateur', stop: 'Arrêter', tray: 'Arrêter Computer Use',
    allow: name => `Autoriser le contrôle de « ${name} » ?`,
    detail: stop => `L’agent peut voir les fenêtres, cliquer sur les commandes et saisir du texte. « Autoriser une fois » ne vaut que pour cette tâche. « Autoriser dans ce chat » mémorise cette app pour ce chat, même après un redémarrage, jusqu’à ce que l’accès soit retiré ou le chat supprimé. Le contrôle utilise la fenêtre au premier plan. Arrêtez avec ${stop} ou Stop dans le chat.`,
    buttons: ['Refuser', 'Autoriser une fois', 'Autoriser dans ce chat'],
  },
  it: {
    notice: 'L’IA sta controllando il tuo computer', stop: 'Interrompi', tray: 'Interrompi Computer Use',
    allow: name => `Consentire il controllo di «${name}»?`,
    detail: stop => `L’agente può vedere le finestre, fare clic sui controlli e digitare testo. «Consenti una volta» vale solo per questa attività. «Consenti in questa chat» ricorda questa app per questa chat, anche dopo un riavvio, finché l’accesso non viene revocato o la chat eliminata. Il controllo usa la finestra in primo piano. Interrompi con ${stop} o Stop nella chat.`,
    buttons: ['Nega', 'Consenti una volta', 'Consenti in questa chat'],
  },
  pl: {
    notice: 'AI steruje Twoim komputerem', stop: 'Zatrzymaj', tray: 'Zatrzymaj Computer Use',
    allow: name => `Zezwolić na sterowanie „${name}”?`,
    detail: stop => `Agent może przeglądać okna, klikać elementy i wpisywać tekst. „Zezwól raz” dotyczy tylko tego zadania. „Zezwól w tym czacie” zapamiętuje tę aplikację dla tego czatu, także po ponownym uruchomieniu, dopóki dostęp nie zostanie cofnięty lub czat usunięty. Sterowanie używa okna na pierwszym planie. Zatrzymaj skrótem ${stop} lub przyciskiem Stop w czacie.`,
    buttons: ['Odmów', 'Zezwól raz', 'Zezwól w tym czacie'],
  },
  pt: {
    notice: 'A IA está a controlar o seu computador', stop: 'Parar', tray: 'Parar Computer Use',
    allow: name => `Permitir o controlo de «${name}»?`,
    detail: stop => `O agente pode ver janelas, clicar em controlos e escrever texto. «Permitir uma vez» aplica-se apenas a esta tarefa. «Permitir neste chat» memoriza esta app para este chat, também após reiniciar, até o acesso ser retirado ou o chat ser eliminado. O controlo usa a janela em primeiro plano. Pare com ${stop} ou Stop no chat.`,
    buttons: ['Recusar', 'Permitir uma vez', 'Permitir neste chat'],
  },
  ko: {
    notice: 'AI가 컴퓨터를 제어하고 있습니다', stop: '중지', tray: 'Computer Use 중지',
    allow: name => `“${name}” 제어를 허용할까요?`,
    detail: stop => `에이전트가 창을 보고, 컨트롤을 클릭하고, 텍스트를 입력할 수 있습니다. "한 번 허용"은 이 작업에만 적용됩니다. "이 채팅에서 허용"은 접근을 해제하거나 채팅을 삭제할 때까지 재시작 후에도 이 채팅에서 이 앱을 기억합니다. 제어는 맨 앞 창을 사용합니다. ${stop} 또는 채팅의 Stop으로 중지하세요.`,
    buttons: ['거부', '한 번 허용', '이 채팅에서 허용'],
  },
  tr: {
    notice: 'Yapay zekâ bilgisayarınızı kontrol ediyor', stop: 'Durdur', tray: 'Computer Use’u durdur',
    allow: name => `“${name}” uygulamasının kontrolüne izin verilsin mi?`,
    detail: stop => `Ajan pencereleri görebilir, denetimlere tıklayabilir ve metin yazabilir. “Bir kez izin ver” yalnızca bu görev için geçerlidir. “Bu sohbette izin ver”, erişim kaldırılana veya sohbet silinene kadar, yeniden başlatmadan sonra da bu uygulamayı bu sohbet için hatırlar. Kontrol öndeki pencereyi kullanır. ${stop} ile veya sohbetteki Stop ile durdurun.`,
    buttons: ['Reddet', 'Bir kez izin ver', 'Bu sohbette izin ver'],
  },
};

export const COMPUTER_LANGUAGES = Object.keys(TEXTS);

export function computerTexts(language) {
  return TEXTS[language] ? { language, ...TEXTS[language] } : { language: 'en', ...TEXTS.en };
}
