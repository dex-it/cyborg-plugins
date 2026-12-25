# @cyborg-plugins/contracts

Типы контрактов `cyborg.session-bar`, `cyborg.prompts`, `cyborg.pr-lookup`, `cyborg.project-badge`, `cyborg.terminal`, `cyborg.tree-actions`, `cyborg.launch-buttons`, `cyborg.env`, `cyborg.prelaunch` и расширения `cyborg.agent` (`AgentExtended`), `cyborg.sessions` 1.2 (`SessionsV12`), `cyborg.git` 1.1 (`GitV11`) и `cyborg.git` 1.2 (`GitV12`). Только типы: `declare module '@cyborg-harness/contracts'` дополняет карту `Contracts`, кода в пакете нет.

## Типы временные

Этих контрактов в типах `@cyborg-harness/contracts` пока нет, и плагины берут объявления отсюда (решение 11 в [решениях по переносу](https://dex-it.github.io/cyborg-plugins/development/decisions/)). По мере появления в ядре типы **переезжают в его пакет**, а этот пакет удаляется вместе с флагом `--declarations-package` в скриптах репозитория.

`cyborg.projects`, `cyborg.project-settings` и `cyborg.editor` ядро объявляет с кандидата rc.17 ([cyborg-harness#256](https://github.com/dex-it/cyborg-harness/issues/256)): их типы отсюда только переэкспортируются, а `ProjectsV11` и `ProjectSettingsV11` - те же интерфейсы с обязательными членами версии 1.1.

Члены `cyborg.sessions` и `cyborg.git` ниже ядро с rc.17 тоже объявляет (необязательными, [#257](https://github.com/dex-it/cyborg-harness/issues/257) и [#258](https://github.com/dex-it/cyborg-harness/issues/258)); свои интерфейсы с обязательными членами здесь пока остаются.

## Члены только для плагинов поставки

Члены, действующие в сессии агента или с данными человека, поставщики помечают `provides.<контракт>.bundledOnly`: плагину не из поставки ядро отвечает `PermissionDenied`. Помечены `create`, `send`, `paste`, `setLabels`, `adoptRemote`, `setBuiltin` у `cyborg.sessions`; `press`, `draft`, `shown` у `cyborg.session-bar`; `run` у `cyborg.tree-actions`; `call` у всех поставщиков `cyborg.agent-tool`; всё, кроме `facts`, у `cyborg.agent` поставщиков `agent-claude-code` (включая члены `AgentExtended`) и `remote-sessions`; `save` у `cyborg.project-settings` поставщиков `trackers` и `remote-sessions`; все члены `cyborg.remote-sessions`; `writeProjectFile` у `cyborg.projects`; `snapshot` у `cyborg.env`; `set` у `sessions.font-size`. Перечень сверяет `scripts/test/bundled-only.test.ts`.

## Как подключать

Плагин берёт типы только через `import type`:

```ts
import type { SessionBar } from '@cyborg-plugins/contracts';
```

`cyborg-plugin check`, `build` и `delivery` скрипты репозитория запускают с `--declarations-package @cyborg-plugins/contracts`: значения из этого пакета в код плагина не пускаются.

## Что внутри

| Контракт | Кратность | Объявляет и опрашивает | Поставщики | Члены |
|---|---|---|---|---|
| `cyborg.projects` 1.1 | one | `projects` | `projects` | `list`, `selected`, `hasSelected`, `roots`, `onChange` и `mainRepo`, `markedRepo`, `projectFile`, `writeProjectFile` (`ProjectsV11`) |
| `cyborg.project-settings` 1.1 | many | `projects` | `trackers`, `remote-sessions` и другие | `section`, `load`, `validate`, `save`, `onChange` и необязательный `fileFields` (`ProjectSettingsV11`) |
| `cyborg.editor` 1 | one | `viewer` | `viewer` | `open`, `openWithValidation` |
| `cyborg.session-bar` 1.2 | many | `sessions` | `command-buttons` | `state`, `press`, `shown`, `onChange` и необязательные `seen`, `expand`, `draft`; у кнопки `menu` и `fresh`, у сообщения `actions` |
| `cyborg.prompts` 1 | one | `command-buttons` | `command-buttons` | `template` |
| `cyborg.pr-lookup` 1 | many | `command-buttons` | `trackers` | `find` |
| `cyborg.project-badge` 1 | many | `projects` | `project-passport` | `badge`, `open`, `onChange` |
| `cyborg.terminal` 1 | one | `viewer` | `viewer` | `unavailable`, `run`, `runnable`, `runFile` |
| `cyborg.tree-actions` 1 | one | `files` | `command-buttons` | `items`, `reasons`, `run`, `onChange` |
| `cyborg.launch-buttons` 1 | one | `trackers` | `command-buttons` | `state`, `template`, `onChange` |
| `cyborg.env` 1 | one | `managed-env` | `managed-env` | `snapshot`, `stamp`, `stale`, `onChange` (значения секретны; тип объявляется здесь по [cyborg-harness#290](https://github.com/dex-it/cyborg-harness/issues/290)) |
| `cyborg.prelaunch` 1 | one | `sessions` | `managed-env` | `ready`, `command` (команда проекта перед запуском Claude; подтверждения в контракте нет) |
| `cyborg.sessions` 1.2 | one | `sessions` | `sessions` | `onChange`, `reveal` (типы ядра) и `create`, `send`, `paste`, `labels`, `setLabels`, `find`, `uses` (`SessionsV12`) |
| `cyborg.agent` 1.2 | many | `sessions` | `agent-claude-code` | типы ядра и необязательные `deleteHistory`, `namedHistory`, `historyFacts`, `setBuiltin` (`AgentExtended`): удаление и сведения прошлых сессий, переключатель встроенного мода |
| `cyborg.git` 1.2 | one | `git` | `git` | `status`, `onChange` (типы ядра), `root`, `branch`, `headContent`, `branches`, `switch`, `remotes`, `files` (`GitV11`) и `grep`, `changes` (`GitV12`, поиск) |
| `cyborg.remote-sessions` 1 | one | `sessions`, `files`, `viewer`, `search`, `command-buttons` | `remote-sessions` | `hosts`, `links`, `prepare`, `createTask`, `report`, `close`, `sleep`, `outcome`, `fs`, `search` (все только плагинам поставки) |
| `sessions.font-size` 1 | one | `files`, `viewer` | `sessions` | `get`, `set` (только плагинам поставки), `onChange`: общий размер шрифта (FR-10001) |

Отличия от проектной модели `plugins/planned-contracts.json` и от каталога контрактов ядра:

- `cyborg.projects`: добавлен `hasSelected` (булев член для `enabled` пункта меню) и корни дерева названы `roots(request)`, как `treeRoots` в ai-cyborg; `get`, `active`, `ownerOf` из каталога ядра не взяты, потому что `selected` и `list` покрывают то, что нужно потребителям из переноса.
- `cyborg.project-settings`: к `section`, `validate`, `onChange` добавлены `load` и `save`: в ai-cyborg проект сохраняется вместе с источниками, а после переноса секцию хранит поставщик.
- `cyborg.editor`: проверка передаётся схемой, а не функцией, потому что функция границу плагинов не пересекает.

### cyborg.projects 1.1 и файл проекта

Общее для команды лежит в `<главный репозиторий>/.cyborg/project.json` (`{ version: 1, name, description, trackers, jira, commands, actions }`). Читает и пишет его только `projects`; остальные берут разделы контрактом:

- `projectFile(projectId)` отдаёт разделы `trackers`, `jira`, `commands`, `actions` и причину, по которой файл не взят (`problem`);
- `writeProjectFile(projectId, { commands?, actions? })` пишет разделы их владельца (`command-buttons`); `null` убирает раздел. Звать только по действию человека;
- `mainRepo(projectId)` - главный репозиторий (отметка, иначе первый), `markedRepo(projectId)` - только отметка; меняет её команда `projects.set-main`;
- поставщик секции, чьи значения общие (`trackers`), даёт `fileFields(values)`, а в `load` отдаёт значения файла поверх своих: `projects` пишет их в файл вместе с именем и описанием и только при изменении.

### cyborg.sessions 1.2

В ядре есть `Sessions` с `onChange` и `reveal` (1.0 и 1.1); остальные члены каталога ([cyborg-harness#257](https://github.com/dex-it/cyborg-harness/issues/257)) объявляет здесь интерфейс `SessionsV12 extends Sessions`: карта `Contracts` ядра не меняется (запись `cyborg.sessions` там уже есть, дополнить её другим типом нельзя), поставщик `sessions` отдаёт контракт версии `1.2`, а потребитель берёт его как `Remote<SessionsV12>` и проверяет, что нужный член есть:

```ts
const sessions = ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;
if (typeof sessions?.uses === 'function') await sessions.uses(root);
```

Потребитель с `requires: { "cyborg.sessions": "^1.2" }` активируется только при поставщике 1.2.

- `labels`, `setLabels`, `find`: привязка сессии к задаче и MR трекера (`SessionBinding`); только в памяти поставщика (FR-1015, FR-2014), в `state` и на диск не пишется. Членов `setLabels` и `find` не было в проектной модели (там только `labels`): одного чтения мало, чтобы трекер поставил привязку и нашёл сессию задачи; модель дополнена.
- `send` пишет в сессию как с клавиатуры, `paste` вставляет текст в строку ввода (bracketed paste), `submit` отправляет Enter отдельной записью.
- `uses(root)`: живая сессия запущена с этим каталогом (рабочим или из `--add-dir`); текущий каталог после перехода в worktree не считается.
- `create` проверяет каталоги по репозиториям проектов (`cyborg.projects`) и возвращает `{ sessionId, title }`.

### cyborg.git 1.1

В ядре есть `Git` только с `status` и `onChange` (1.0, черновик PL-04); остальные семь членов каталога ([cyborg-harness#258](https://github.com/dex-it/cyborg-harness/issues/258)) объявляет здесь интерфейс `GitV11 extends Git`: карта `Contracts` ядра не меняется (запись `cyborg.git` там уже есть), поставщик `git` отдаёт контракт версии `1.1`, а потребитель берёт его как `Remote<GitV11>` и проверяет, что нужный член есть:

```ts
const git = ctx.contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;
if (typeof git?.headContent === 'function') await git.headContent(file);
```

Потребитель с `requires: { "cyborg.git": "^1.1" }` активируется только при поставщике 1.1.

- `root`, `branch`, `headContent`, `remotes`, `files`: читающие запросы `src/main/git.ts` ai-cyborg; ошибка git даёт пустой ответ (`null`, пустой список), как там.
- `branches(root)` и `switch(root, branch)`: только репозитории проектов (`cyborg.projects`); `switch` отказывает `{ error }` при работающей сессии (`cyborg.sessions.uses`), при `filter.*`, partial clone и отказе самого git. Имя ветки берётся только из списка веток.
- Все члены с путём объявлены с `guard` `fs.read` на первый аргумент.
- Результат смены - `GitSwitchResult` (`{}` или `{ error }`), а не исключение: так отдавал канал `git:switch` в ai-cyborg.
- `status` отвечает `null` вне репозитория (в ai-cyborg пустой объект) и отказом, если защита от фильтров репозитория не смогла собрать их ключи.
