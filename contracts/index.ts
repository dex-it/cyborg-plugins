// Типы контрактов, которых ещё нет в @cyborg-harness/contracts: cyborg.projects, cyborg.project-settings, cyborg.editor, а также расширения cyborg.sessions 1.2 (SessionsV12) и cyborg.git 1.1 (GitV11).
// Только типы и дополнение карты Contracts, кода здесь нет: потребитель берёт файл через `import type`, а `cyborg-plugin check`
// с `--declarations-package @cyborg-plugins/contracts` не пускает отсюда значения в код плагина.
// Типы временные: после cyborg-harness#256 переезжают в пакет ядра, а этот пакет исчезает (README рядом).

import type { Git, Sessions, Subscription } from '@cyborg-harness/contracts';

declare module '@cyborg-harness/contracts' {
  interface Contracts {
    'cyborg.projects': { 1: Projects };
    'cyborg.project-settings': { 1: ProjectSettings };
    'cyborg.editor': { 1: Editor };
    'cyborg.session-bar': { 1: SessionBar };
    'cyborg.prompts': { 1: Prompts };
    'cyborg.pr-lookup': { 1: PrLookup };
    'cyborg.project-badge': { 1: ProjectBadges };
    'cyborg.terminal': { 1: Terminal };
    'cyborg.tree-actions': { 1: TreeActions };
    'cyborg.launch-buttons': { 1: LaunchButtons };
    'cyborg.env': { 1: ManagedEnvironment };
    'cyborg.prelaunch': { 1: ProjectPrelaunch };
  }
}

// ---------- cyborg.projects ----------

/** Проект: набор локальных репозиториев под одним именем. Только то, чем владеет `projects`; источники задач и хосты - секции `cyborg.project-settings`. */
export interface ProjectInfo {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Абсолютные физические пути (без символьных ссылок), без повторов, в порядке проекта. */
  readonly repos: readonly string[];
}

/** Что изменилось: проект добавлен, изменён, удалён или выбран другой (`projectId: null` - выбор снят). */
export interface ProjectsChange {
  readonly type: 'added' | 'updated' | 'removed' | 'selected';
  readonly projectId: string | null;
}

/** Корень дерева файлов сессии: путь, подпись и подсказка о том, откуда он взялся. */
export interface ProjectRoot {
  readonly path: string;
  readonly label: string;
  readonly hint: string;
}

/** Что нужно знать о сессии, чтобы построить корни её дерева. `repo` - где сессия стартовала, `root` - её текущий корень (тот же репозиторий, его worktree или другой репозиторий проекта). */
export interface RootsRequest {
  readonly repo: string;
  readonly root: string;
  /** Проект, чьи репозитории берутся; не назван - проект, которому принадлежит `repo`, иначе выбранный. */
  readonly projectId?: string;
}

/**
 * `cyborg.projects` 1, кратность one, поставщик `projects`.
 * Изменения идут не через контракт: записи меняет владелец своим диалогом, остальные вызывают команды `projects.new`, `projects.edit` и `projects.select`.
 */
export interface Projects {
  /** Все проекты воркспейса. */
  list(): Promise<ProjectInfo[]>;
  /** Выбранный проект окна; не выбран - `null`. */
  selected(): Promise<ProjectInfo | null>;
  /** Есть ли выбранный проект: источник `enabled` для пунктов меню (`contributes.menus`). */
  hasSelected(): Promise<boolean>;
  /** Корни дерева файлов сессии: свой корень первым, затем остальные репозитории проекта; путь не повторяется. */
  roots(request: RootsRequest): Promise<ProjectRoot[]>;
  /** События проектов; прошлое не повторяется. Слушатель, бросивший исключение, соседям не мешает. */
  onChange(listener: (change: ProjectsChange) => void): Subscription;
}

// ---------- cyborg.project-settings ----------

/** Поле секции. Значения: `boolean` - булево, `text` - строка, `list` - список строк (в форме строка через запятую). */
export type SettingsField =
  | { readonly id: string; readonly kind: 'boolean'; readonly label: string; readonly hint?: string }
  | { readonly id: string; readonly kind: 'text'; readonly label: string; readonly placeholder?: string; readonly hint?: string }
  | { readonly id: string; readonly kind: 'list'; readonly label: string; readonly placeholder?: string; readonly hint?: string };

/** Секция формы свойств проекта от плагина-поставщика: заголовок и поля; значения хранит поставщик в своём разделе. */
export interface SettingsSection {
  /** Идентификатор секции: `trackers`, `ssh`; уникален среди поставщиков. */
  readonly id: string;
  readonly title: string;
  /** Порядок в форме; по умолчанию 1000. */
  readonly order?: number;
  readonly fields: readonly SettingsField[];
}

/** Значения секции: ключи - `id` полей. Секретов в форме нет: хранится выбор и ссылка, а не значение. */
export type SettingsValues = Readonly<Record<string, unknown>>;

/**
 * `cyborg.project-settings` 1, кратность many: контракт объявляет и опрашивает `projects`, поставляют `trackers`, `remote-sessions` и другие.
 * Проект, которого ещё нет (форма «Новый проект»), - `projectId: null`: поставщик отдаёт значения по умолчанию.
 */
export interface ProjectSettings {
  /** Описание секции: заголовок и поля. */
  section(): Promise<SettingsSection>;
  /** Значения секции для проекта; проекта нет или значений нет - значения по умолчанию. */
  load(projectId: string | null): Promise<SettingsValues>;
  /** Ошибки значений, по строке на ошибку; пустой список - значения годны. `projects` не сохраняет проект, пока хоть один поставщик отвечает ошибкой. */
  validate(projectId: string | null, values: SettingsValues): Promise<string[]>;
  /** Сохраняет значения после того, как проект сохранён (у нового проекта `projectId` уже есть). Секция, чьи значения не изменились, получает тот же вызов: сравнивает поставщик. */
  save(projectId: string, values: SettingsValues): Promise<void>;
  /** Значения секции у проекта изменились по причине вне формы; слушатель получает `projectId`. */
  onChange(listener: (projectId: string) => void): Subscription;
}

// ---------- cyborg.projects 1.1 и cyborg.project-settings 1.1: файл проекта ----------

/**
 * Что лежит в `<главный репозиторий>/.cyborg/project.json`. Владелец файла - `projects`: только он читает и пишет его.
 * Формат разделов `commands` и `actions` - дело их плагина, `trackers` и `jira` - поставщика секции; `projects` их не разбирает.
 */
export interface ProjectFile {
  /** Путь файла проекта главного репозитория (самого файла может не быть); у проекта нет репозитория - `null`. */
  readonly file: string | null;
  /** Главный репозиторий делят несколько проектов: `trackers` и `jira` из файла не берутся и в него не пишутся. */
  readonly shared: boolean;
  readonly trackers?: unknown;
  readonly jira?: unknown;
  readonly commands?: unknown;
  readonly actions?: unknown;
  /** Файл есть, но негоден или это символьная ссылка: разделов нет, запись откажет. */
  readonly problem?: string;
}

/** Что записать в файл проекта: названный раздел заменяется (`null` убирает его), не названный остаётся. */
export interface ProjectFilePatch {
  readonly commands?: unknown;
  readonly actions?: unknown;
}

/** `cyborg.projects` 1.1: главный репозиторий и файл проекта. Потребитель берёт поставщика как `Remote<ProjectsV11>` и проверяет, что член есть. */
export interface ProjectsV11 extends Projects {
  /** Главный репозиторий проекта: отметка человека, иначе первый; репозиториев или проекта нет - `null`. Отметку меняет команда `projects.set-main`. */
  mainRepo(projectId: string): Promise<string | null>;
  /** Только отметка человека, без запасного «первого»: нет отметки или она вне репозиториев - `null`. Паспорт проекта из нескольких репозиториев без отметки главным никого не считает. */
  markedRepo(projectId: string): Promise<string | null>;
  /** Разделы файла проекта; читается с диска при каждом вызове. */
  projectFile(projectId: string): Promise<ProjectFile>;
  /**
   * Пишет разделы `commands` и `actions`; звать только по действию человека (это файл репозитория, коммитит его человек). Файла не было - в него идут и общие поля проекта.
   * Отказ - исключение с причиной: репозитория нет, файл негоден или символьная ссылка.
   */
  writeProjectFile(projectId: string, patch: ProjectFilePatch): Promise<void>;
}

/** `cyborg.project-settings` 1.1: поставщик называет, что из значений его секции общее для команды и живёт в файле проекта. */
export interface ProjectSettingsV11 extends ProjectSettings {
  /** Значения секции в ключах файла проекта (`trackers`, `jira`); `null` - ключ из файла убрать. `load` такого поставщика отдаёт значения файла проекта поверх своих. */
  fileFields(values: SettingsValues): Promise<Readonly<Record<string, unknown>>>;
}

// ---------- cyborg.project-badge ----------

/** Значок проекта: короткий текст (точка паспорта - число пробелов, «✓», «–», «…»), пояснение и тон. */
export interface ProjectBadge {
  readonly text: string;
  /** Что значок означает: подсказка и подпись для вспомогательных средств. */
  readonly title: string;
  readonly tone?: 'ok' | 'warn' | 'busy' | 'muted';
}

/**
 * `cyborg.project-badge` 1, кратность many: поставщик (`project-passport`) отдаёт значок проекта, `projects` рисует его у выбранного проекта.
 * Поставщиков нет - список проектов прежний.
 */
export interface ProjectBadges {
  /** Значок проекта сейчас; нечего показать - `null`. Долгий расчёт отвечает «идёт» и сообщает итог через `onChange`. */
  badge(projectId: string): Promise<ProjectBadge | null>;
  /** Человек нажал значок: поставщик открывает своё окно и не ждёт его закрытия. */
  open(projectId: string): Promise<void>;
  /** Значок проекта изменился; слушатель получает `projectId`. */
  onChange(listener: (projectId: string) => void): Subscription;
}

// ---------- cyborg.editor ----------

/** Что открыть в редакторе. */
export interface EditRequest {
  readonly title: string;
  readonly text: string;
  /** Подсветка и разбор; по умолчанию `text`. */
  readonly language?: 'json' | 'markdown' | 'text';
}

/** Что человек сделал с текстом: сохранил (и что получилось) или закрыл без сохранения. */
export type EditResult = { readonly saved: true; readonly text: string } | { readonly saved: false };

/** `cyborg.editor` 1, кратность one, поставщик `viewer`: редактор документов; плагину, которому он нужен, не надо встраивать свой. */
export interface Editor {
  /** Открывает текст; кнопка «Сохранить» возвращает правленый текст без проверки. */
  open(request: EditRequest): Promise<EditResult>;
  /**
   * Открывает текст с проверкой по схеме (подмножество JSON Schema ядра): текст, не прошедший её, остаётся в редакторе с замечаниями, а не возвращается.
   * Функция проверки через границу плагинов не проходит, поэтому проверка - данные, а не обратный вызов.
   */
  openWithValidation(request: EditRequest & { readonly schema: Readonly<Record<string, unknown>> }): Promise<EditResult>;
}

// ---------- cyborg.session-bar ----------

/** Кнопка полосы под терминалом сессии. */
export interface SessionBarItem {
  readonly id: string;
  readonly label: string;
  /** Подсказка кнопки, строки через `\n`. */
  readonly title: string;
  /** false - текст вставляется без Enter: полоса отмечает такую кнопку. */
  readonly submit: boolean;
  /** Перед кнопкой разделитель: дальше кнопки другого набора. */
  readonly separated?: boolean;
  /** Кнопка не пишет в сессию и доступна и после её завершения (настройка набора). */
  readonly always?: boolean;
  /** 1.1: меню по правой кнопке мыши; выбранный пункт приходит в `press` своим `id`. */
  readonly menu?: readonly SessionBarChoice[];
  /** 1.1: пометка «новая»; навели на кнопку - `seen`. */
  readonly fresh?: boolean;
}

/** Пункт меню кнопки или кнопка сообщения: нажатие - `press` с этим `id`. */
export interface SessionBarChoice {
  readonly id: string;
  readonly label: string;
}

/** 1.2: кнопка, которую человек просит сохранить в свой набор (из предложенной моделью). */
export interface SessionBarDraft {
  readonly label: string;
  readonly text: string;
  readonly submit: boolean;
  readonly description?: string;
}

/** 1.2: текст с раскрытыми подстановками либо причина отказа для человека. */
export type SessionBarExpanded = { readonly text: string } | { readonly reason: string };

export interface SessionBarState {
  readonly items: readonly SessionBarItem[];
  /** Сообщение у полосы: ход подстановки, отказ или замечания к настройкам; 1.1: `actions` - кнопки при сообщении. */
  readonly notice?: { readonly text: string; readonly title?: string; readonly warn?: boolean; readonly actions?: readonly SessionBarChoice[] };
}

/** `cyborg.session-bar` 1, кратность many, опрашивает `sessions`: кнопки под терминалом активной сессии. Рисует `sessions`, поставляет другой плагин. */
export interface SessionBar {
  state(sessionId: string): Promise<SessionBarState>;
  press(sessionId: string, itemId: string): Promise<void>;
  /** Какая сессия сейчас на экране; `null` - ни одной (вид скрыт или вкладок нет). Сочетания клавиш кнопок действуют только при сессии на экране. */
  shown(sessionId: string | null): Promise<void>;
  /** Полоса изменилась: вид перечитает `state`. */
  onChange(listener: () => void): Subscription;
  /** 1.1: человек навёл на кнопку с пометкой «новая». Потребитель проверяет, что член есть. */
  seen?(itemId: string): Promise<void>;
  /** 1.2: подстановки `{branch}`, `{pr}`, `{task}` в тексте, которого нет в наборе поставщика (кнопка модели на той же полосе). Потребитель проверяет, что член есть. */
  expand?(sessionId: string, text: string): Promise<SessionBarExpanded>;
  /** 1.2: поставщик открывает окно с формой новой кнопки; записывает её только человек. Потребитель проверяет, что член есть. */
  draft?(button: SessionBarDraft): Promise<void>;
}

// ---------- cyborg.prompts ----------

export type PromptId = 'mr.review' | 'mr.rework' | 'mr.ci' | 'task.start' | 'jira.start';

/** `cyborg.prompts` 1, кратность one, поставщик `command-buttons`: первое сообщение сессий, начатых кнопками трекеров. */
export interface Prompts {
  /** Действующий шаблон; негодная запись или нечитаемый файл - отказ с причиной, а не молчаливая замена встроенным. */
  template(id: PromptId): Promise<string>;
}

// ---------- cyborg.pr-lookup ----------

export type PrLookupResult = { readonly url: string } | { readonly reason: string };

/** `cyborg.pr-lookup` 1, кратность many, поставщик `trackers`: открытый PR/MR ветки для подстановки `{pr}`. */
export interface PrLookup {
  /** `repo` - каталог, в котором начата сессия. */
  find(request: { readonly repo: string; readonly branch: string }): Promise<PrLookupResult>;
}

// ---------- cyborg.sessions 1.2 ----------

/** Привязка сессии к задаче или MR трекера. Живёт только в памяти плагина `sessions` (FR-1015, FR-2014): после перезапуска приложения её нет. */
export interface SessionBinding {
  /** Ключ объекта в трекере: номер задачи или MR, ключ Jira; трекер сам делает его уникальным в разрезе проекта (общий remote у двух проектов их сессий не смешивает). Вместе с видом (`task` или `mr`) называет объект: одна сессия на объект. */
  readonly key: string;
  /** Название для заголовка вкладки. */
  readonly title: string;
  /** Статус для заголовка («открыта», «закрыта», метки); обновляет трекер по мере обновления панели. */
  readonly status?: string;
  /** Ссылка на объект в трекере. */
  readonly url?: string;
}

/** Виды привязки: задача и MR. */
export type SessionBindingKind = 'task' | 'mr';

/** Метки сессии: сегодня это привязка к задаче и к MR; новое поле меток - минорная версия. */
export interface SessionLabels {
  readonly task?: SessionBinding;
  readonly mr?: SessionBinding;
}

/** Правка меток: поле со значением ставит привязку, `null` снимает её, не названное - не трогает. */
export type SessionLabelsPatch = { readonly [K in SessionBindingKind]?: SessionBinding | null };

/** Что нужно, чтобы открыть сессию. Каталоги проверяет `sessions` по репозиториям проектов (`cyborg.projects`). */
export interface SessionCreateRequest {
  /** Рабочий каталог: репозиторий одного из проектов. */
  readonly cwd: string;
  /** Дополнительные каталоги (`--add-dir`): тоже репозитории проектов. */
  readonly addDirs?: readonly string[];
  /** Первый запрос человека; пустой - сессия ждёт ввода. */
  readonly prompt?: string;
  /** Плагин-агент (`id` поставщика `cyborg.agent`); не назван - первый найденный по порядку id. */
  readonly agent?: string;
  /** Продолжить прошлую сессию агента (`id` из `history`). */
  readonly resumeId?: string;
  /** Привязка к задаче или MR с самого начала: вкладка получает заголовок без гонки с `setLabels`. */
  readonly labels?: SessionLabels;
}

/** Открытая сессия. */
export interface SessionHandle {
  /** Устойчивый id сессии у `sessions`, тот же, что `SessionEvent.sessionId`. */
  readonly sessionId: string;
  /** Подпись для человека (заголовок вкладки). */
  readonly title: string;
}

/** Параметры вставки. */
export interface PasteOptions {
  /** После вставки отправить Enter отдельной записью (через паузу: пакет «текст и Enter» TUI вправе принять за вставку). */
  readonly submit?: boolean;
}

/**
 * `cyborg.sessions` 1.2, кратность one, поставщик `sessions`: расширение интерфейса ядра (`Sessions`: `onChange`, `reveal`) членами каталога контрактов,
 * которых в типах ядра ещё нет ([cyborg-harness#257](https://github.com/dex-it/cyborg-harness/issues/257)). Типы временные и переедут в пакет ядра.
 * Потребитель берёт поставщика как `Remote<SessionsV12>` и проверяет, что нужный член есть: поставщик 1.0 и 1.1 их не даёт.
 */
export interface SessionsV12 extends Sessions {
  /** У поставщика 1.2 `reveal` есть всегда (в типе ядра он необязателен ради 1.0). */
  reveal(sessionId: string): Promise<void>;
  /** Открывает сессию агента. Каталог вне репозиториев проектов, агент, которого нет или который не найден, и негодный `resumeId` - отказ с понятным текстом. */
  create(request: SessionCreateRequest): Promise<SessionHandle>;
  /** Ввод в сессию как с клавиатуры: текст идёт в pty без обёртки, перевод строки в нём - нажатие Enter. Не больше 1 МиБ; сессии нет или она вышла - отказ. */
  send(sessionId: string, text: string): Promise<void>;
  /** Вставка текста в строку ввода агента (bracketed paste) без Enter, если не просили `submit`. Управляющие символы из текста убираются: ESC закрыл бы вставку. */
  paste(sessionId: string, text: string, options?: PasteOptions): Promise<void>;
  /** Метки сессии; сессии нет (не этого запуска) - `null`. */
  labels(sessionId: string): Promise<SessionLabels | null>;
  /** Меняет метки (только в памяти) и возвращает итог. Привязку к тому же объекту, которую держала другая сессия, эта забирает себе: объект трекера - у одной сессии. Сессии нет - отказ. */
  setLabels(sessionId: string, patch: SessionLabelsPatch): Promise<SessionLabels>;
  /** Живая сессия, привязанная к объекту трекера; нет такой или она вышла - `null`: привязка выходом снимается. */
  find(kind: SessionBindingKind, key: string): Promise<string | null>;
  /** Идёт ли живая сессия, запущенная с каталогом `root` (рабочим или из `--add-dir`): git не меняет ветку под работающей сессией. Текущий каталог после перехода в worktree не считается. */
  uses(root: string): Promise<boolean>;
}

/** Удалённая сессия на SSH-хосте, привязанная к вкладке `sessions` (её ведёт `remote-sessions`). */
export interface RemoteSessionBinding {
  /** Алиас хоста из `~/.ssh/config`. */
  readonly host: string;
  /** Идентификатор сессии на хосте (UUID демона). */
  readonly sid: string;
  /** Токен MCP, который демон хоста записал в конфиг сессии: сервер `sessions` принимает его вместо выданного. 43 знака base64url. */
  readonly token: string;
  /** С 1.4: каталоги клонов на хосте (абсолютные, рабочий первым): `sessions` отдаёт их потребителям в `SessionInfo.remote.roots`. */
  readonly roots?: readonly string[];
}

/**
 * `cyborg.sessions` 1.3: `SessionsV12` и `adoptRemote` - привязка удалённой сессии к вкладке (M-05, решение 13). Токен удалённой сессии выбирает демон на хосте,
 * поэтому `sessions` принимает его вместо выданного и помечает вкладку удалённой: ей отдаётся набор инструментов удалённой сессии (список, сообщение, итог), а не локальной.
 */
export interface SessionsV13 extends SessionsV12 {
  /**
   * Вызывается из `launch` поставщика `cyborg.agent` для сессии `sessionId` (id запуска), которой уже выдан токен. Негодный токен или сессия без выданного токена - отказ.
   * Привязка живёт, пока жива сессия: выход процесса и закрытие вкладки отзывают токен.
   */
  adoptRemote(sessionId: string, remote: RemoteSessionBinding): Promise<void>;
}

// ---------- cyborg.git 1.1 ----------

/** Ветки репозитория: текущая, локальные (свежие первыми) и ветки remote без локальной копии (без имени remote). */
export interface GitBranches {
  /** Текущая ветка; голова отсоединена или репозитория нет - `null`. */
  readonly current: string | null;
  readonly local: readonly string[];
  /** `git switch` по такому имени заведёт локальную ветку с отслеживанием. */
  readonly remote: readonly string[];
}

/** Итог смены ветки: отказ словами (причина git, закрытая защитой или работающая сессия) или пустой объект, когда ветка сменилась. */
export interface GitSwitchResult {
  readonly error?: string;
}

/**
 * `cyborg.git` 1.1, кратность one, поставщик `git`: расширение интерфейса ядра (`Git`: `status`, `onChange`) членами каталога контрактов,
 * которых в типах ядра ещё нет ([cyborg-harness#258](https://github.com/dex-it/cyborg-harness/issues/258)): `root`, `branch`, `headContent`,
 * `branches`, `switch`, `remotes`, `files`. Типы временные и переедут в пакет ядра. Потребитель берёт поставщика как `Remote<GitV11>`
 * и проверяет, что нужный член есть: поставщик 1.0 их не даёт.
 * Все члены с путём объявлены с `guard` `fs.read` на первый аргумент: вызывающий без права читать каталог сведений о нём не получает.
 */
export interface GitV11 extends Git {
  /** Корень рабочего дерева, которому принадлежит каталог; не репозиторий - `null`. */
  root(dir: string): Promise<string | null>;
  /** Имя ветки; голова отсоединена - `HEAD` (как у `rev-parse --abbrev-ref`); репозитория или коммитов нет - `null`. */
  branch(root: string): Promise<string | null>;
  /** Текст файла в HEAD его репозитория; нет репозитория, файла в HEAD, файл двоичный или больше 5 МиБ - `null`. */
  headContent(file: string): Promise<string | null>;
  /** Ветки репозитория; `root` должен быть репозиторием проекта (`cyborg.projects`), иначе отказ. Не репозиторий - пустые списки. */
  branches(root: string): Promise<GitBranches>;
  /**
   * Меняет ветку командой `git switch` по имени из `branches` (чужое имя, начинающееся с «-», отказ). Отказ ведёт `error`: в конфиге репозитория есть `filter.*`,
   * докачка partial clone или команда из конфига, в репозитории работает сессия (`cyborg.sessions.uses`), git не смог (причина первой строкой). Незакоммиченные правки git переносит сам или отказывает.
   * `root` не репозиторий проекта или `branch` не строка - исключение.
   */
  switch(root: string, branch: string): Promise<GitSwitchResult>;
  /** Адреса всех fetch-remote репозитория; не репозиторий или нет remote - пусто. */
  remotes(root: string): Promise<string[]>;
  /** Файлы под `root` относительно него, без игнорируемых `.gitignore`; `root` не в git - `null`. */
  files(root: string): Promise<string[] | null>;
}

// ---------- cyborg.git 1.2 ----------

/** Запрос поиска по содержимому: подстрока (`-F`) или выражение PCRE (`-P`). */
export interface GitGrepRequest {
  readonly query: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
}

/** Совпавшая строка: файл относительно `root`, номер строки рабочего файла, текст (до 1000 знаков). */
export interface GitGrepHit {
  readonly rel: string;
  readonly line: number;
  readonly text: string;
}

export interface GitGrepReply {
  /** Не больше 500 совпадений. */
  readonly hits: readonly GitGrepHit[];
  /** Совпадений больше показанных или вывод git оборван пределом 16 МиБ. */
  readonly truncated: boolean;
  /** Причина, по которой поиска нет (негодное выражение, git без PCRE, срок 15 с). */
  readonly error?: string;
}

/** Строка `+` или `-` изменений: у `+` номер - строка рабочего файла, у `-` - место удаления в нём. */
export interface GitChangedLine {
  readonly rel: string;
  readonly line: number;
  readonly sign: '+' | '-';
  readonly text: string;
}

export interface GitChanges {
  readonly lines: readonly GitChangedLine[];
  /** Новые неигнорируемые файлы (первые 300): их строки читает потребитель, поиск считает их добавленными. */
  readonly untracked: readonly string[];
  /** Вывод `git diff` оборван пределом 16 МиБ. */
  readonly truncated: boolean;
  /** Причина, по которой изменений нет: `Не git-репозиторий`, `Нет коммита HEAD для сравнения`, срок. */
  readonly error?: string;
}

/**
 * `cyborg.git` 1.2: к `GitV11` добавлены члены поиска (решение M-12: `git grep` и `git diff` выполняет единственный владелец `process` на git, `search` права на программу не просит).
 * Последний аргумент - `AbortSignal`: отмена убивает процесс git. Члены с путём объявлены с `guard` `fs.read` на первый аргумент.
 */
export interface GitV12 extends GitV11 {
  /** Поиск по содержимому файлов корня: отслеживаемые и новые без игнорируемых, вне репозитория - каталог целиком. Срок 15 с, вывод до 16 МиБ. */
  grep(root: string, request: GitGrepRequest, signal?: AbortSignal): Promise<GitGrepReply>;
  /** Строки `+` и `-` рабочего дерева и индекса против HEAD (clean-фильтры, внешний diff и textconv репозитория не запускаются) и список новых файлов. */
  changes(root: string, signal?: AbortSignal): Promise<GitChanges>;
}

// ---------- cyborg.terminal ----------

/** Что выполнить в окне системного терминала: argv поэлементно, текстом команды слова не склеиваются. */
export interface TerminalCommand {
  /** Программа и её аргументы. */
  readonly argv: readonly string[];
  /** Абсолютный каталог запуска. */
  readonly cwd: string;
}

export type TerminalReply = { readonly ok: true } | { readonly error: string };

/**
 * `cyborg.terminal` 1, кратность one, поставщик `viewer`: команда в окне системного терминала с кодом выхода и «Нажмите Enter».
 * Перед каждым запуском поставщик сам спрашивает человека и показывает программу, аргументы, каталог и имена переменных: нет окна или отказ - `{ error }`.
 * Вопрос потребителя (одобрение действия) этого не заменяет и не отменяет. Отказы окружения потребитель узнаёт заранее через `unavailable`. Команда, не помещающаяся в окно (4000 знаков), не запускается.
 * `run` объявлен с `guard` `fs.read` на `cwd`.
 */
export interface Terminal {
  /** Почему окно терминала не открыть (платформа, логин-оболочка не семейства sh, нет эмулятора); `null` - открыть можно. */
  unavailable(): Promise<string | null>;
  run(command: TerminalCommand): Promise<TerminalReply>;
  /** Запускается ли файл (бит исполнения, shebang, расширение): пункт «Запустить в терминале» (фича 18). */
  runnable(file: string): Promise<boolean>;
  /** Запуск файла: тот же вопрос, что у `run`, каждый раз (запомненные одобрения кнопки не действуют) и окно «Файл не запущен» - у поставщика. */
  runFile(file: string): Promise<void>;
}

// ---------- cyborg.tree-actions ----------

export type TreeRowKind = 'file' | 'dir' | 'root';

/** Чьё дерево показано. */
export interface TreeScope {
  /** Сессия дерева; у дерева проекта нет. */
  readonly sessionId?: string;
  readonly projectId?: string;
  /** Дерево клонов удалённой сессии: пути строк - пути хоста. */
  readonly remote?: boolean;
}

/** Строка дерева: `root` - абсолютный корень, `rel` - путь от него (`.` у самого корня). */
export interface TreeRowRequest extends TreeScope {
  readonly root: string;
  readonly rel: string;
  readonly kind: TreeRowKind;
}

/** Действующая запись действия дерева после наложения слоёв. */
export interface TreeActionItem {
  readonly label: string;
  /** `builtin` исполняет `files` по подписи, остальные - поставщик (`run`). */
  readonly kind: 'agent' | 'console' | 'builtin';
  readonly applies: TreeRowKind | 'any';
  /** Шаблоны имени через запятую (`*`, `?`, регистр не важен); нет - любое имя. */
  readonly mask?: string;
  /** `middle`, `shift+left`, ... , `alt+right`; `ctrl` на macOS означает Cmd. */
  readonly gesture?: string;
  /** Сочетание, которым владеет эта запись дерева: занятое кнопкой полосы сюда не попадает. */
  readonly hotkey?: string;
}

/** Чем кончился запуск своей записи. */
export type TreeActionOutcome =
  /** Текст агенту: доставляет `files` (в сессию дерева либо новой сессией с этим первым сообщением); `note` - почему он вставлен без Enter, `files` показывает это человеку. */
  | { readonly agent: { readonly text: string; readonly submit: boolean; readonly note?: string } }
  /** Команда запущена или человек отменил вопрос. */
  | { readonly done: true }
  | { readonly refuse: string };

/**
 * `cyborg.tree-actions` 1, кратность one, поставщик `command-buttons`, потребитель `files`.
 * `reasons` и `run` объявляются с `guard` `fs.read` на `0.root`, `run` - ещё и `fs.write`: запущенная команда меняет файлы корня. Без поставщика у `files` остаётся встроенный набор.
 */
export interface TreeActions {
  /** Набор в порядке меню: встроенные и свои; выключенных записей в нём нет. */
  items(scope: TreeScope): Promise<TreeActionItem[]>;
  /** Подпись своей записи - причина, по которой её не выполнить для этой строки. Встроенные записи причин не получают. */
  reasons(row: TreeRowRequest): Promise<Readonly<Record<string, string>>>;
  /** Запускает свою запись (не `builtin`): одобрение и исполнение команды, сборка текста агенту - у поставщика. */
  run(row: TreeRowRequest, label: string): Promise<TreeActionOutcome>;
  onChange(listener: () => void): Subscription;
}

// ---------- cyborg.launch-buttons ----------

/** Вид карточки: MR/PR, задача GitHub или GitLab, задача Jira. */
export type LaunchPlace = 'mr' | 'task' | 'jira';

/** Своя кнопка запуска сессии на карточке. */
export interface LaunchButtonItem {
  readonly label: string;
  /** Подсказка: описание и промпт; у негодной - причина. */
  readonly title: string;
  /** Негодная кнопка видна, но не нажимается. */
  readonly bad?: boolean;
}

export interface LaunchState {
  /** Свои включённые кнопки по местам в порядке набора, негодные в конце. */
  readonly buttons: Readonly<Record<LaunchPlace, readonly LaunchButtonItem[]>>;
  /** Подсказки встроенных кнопок по id промпта (`mr.review`, `mr.rework`, `mr.ci`, `task.start`, `jira.start`). */
  readonly hints: Readonly<Record<string, string>>;
}

/**
 * `cyborg.launch-buttons` 1, кратность one, поставщик `command-buttons`, потребитель `trackers`.
 * Подстановки своего места (`{mr_url}`; `{task_url}`, `{status_command}`; `{jira_key}`) заполняет потребитель, как у встроенных промптов.
 */
export interface LaunchButtons {
  state(): Promise<LaunchState>;
  /** Шаблон первого сообщения своей кнопки; выключенная, негодная и исчезнувшая - отказ с причиной. */
  template(place: LaunchPlace, label: string): Promise<string>;
  onChange(listener: () => void): Subscription;
}

// ---------- cyborg.env ----------

/** Слой управляемого окружения: что процессам поставить и что снять. Значения секретны: потребитель держит их только в памяти и не пишет в журнал, config, state и аргументы. */
export interface EnvSnapshot {
  readonly set: Readonly<Record<string, string>>;
  readonly unset: readonly string[];
  /** Идёт вычисление выражений при старте: `set` ещё неполон, запуск стоит отложить до `false`. */
  readonly starting: boolean;
}

/** Отметка окружения сессии при запуске: свёртки значений, самих значений в ней нет. */
export interface EnvStampValue {
  readonly digests: Readonly<Record<string, string>>;
  /** Сессия на хосте: имена, которые ставит демон, не сравниваются. */
  readonly remote: boolean;
}

/** `cyborg.env` 1, кратность one, поставщик `managed-env`. */
export interface ManagedEnvironment {
  snapshot(): Promise<EnvSnapshot>;
  stamp(remote: boolean): Promise<EnvStampValue>;
  /** Имена, значение которых для процесса стало другим, чем при запуске сессии с этой отметкой. */
  stale(stamp: EnvStampValue): Promise<string[]>;
  onChange(listener: () => void): Subscription;
}

// ---------- cyborg.prelaunch ----------

/**
 * `cyborg.prelaunch` 1, кратность one, поставщик `managed-env`: команда проекта перед запуском Claude в локальных сессиях (FR-21018 ai-cyborg).
 * Команду отдают только там, где её подтвердил человек (проект, репозитории, текст, воркспейс); членов для самого подтверждения в контракте нет.
 */
export interface ProjectPrelaunch {
  /** Команда есть, а места не подтверждали - вопрос человеку; «Отмена» - исключение, и запускать нельзя. */
  ready(projectId: string): Promise<void>;
  /** Команда для запуска в `cwd`; пусто - запуск без неё; место не подтверждено - исключение. */
  command(projectId: string, cwd: string): Promise<string>;
}
