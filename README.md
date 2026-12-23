<p align="center">
  <img src="assets/icon.svg" alt="Cyborg Plugins" width="128" height="128">
</p>

<h1 align="center">Cyborg Plugins</h1>

<p align="center">
  <b>Плагины для приложений на ядре Cyborg Harness</b>
  <br />
  Каталог по назначению, бандлы для установки пачкой, правила и инструменты для тех, кто пишет свои.
  <br />
  Ядро ничего не знает о предметной области, а всё предметное лежит здесь.
  <br />
  <br />
  <a href="https://github.com/dex-it/cyborg-plugins/actions/workflows/ci.yml"><img src="https://github.com/dex-it/cyborg-plugins/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-lightgrey" alt="macOS и Linux">
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/статус-ранняя%20версия-orange" alt="Статус: ранняя версия">
  <br />
  <br />
  <a href="#зачем">Зачем</a>
  ·
  <a href="#возможности">Возможности</a>
  ·
  <a href="#каталог">Каталог</a>
  ·
  <a href="#бандлы">Бандлы</a>
  ·
  <a href="#быстрый-старт">Быстрый старт</a>
  ·
  <a href="#плагин-за-пять-минут">Свой плагин</a>
  ·
  <a href="#клавиши">Клавиши</a>
  ·
  <a href="https://dex-it.github.io/cyborg-plugins/">Документация</a>
  ·
  <a href="#разработка">Разработка</a>
</p>

## Зачем

[Cyborg Harness](https://github.com/dex-it/cyborg-harness) - микроядро: загружает плагины, строит граф контрактов, изолирует сбои и выдаёт права. Предметной области в нём нет ни строчки: ни агента, ни файлов, ни проектов, ни трекеров.

Этот репозиторий - всё остальное. Приложение собирается из ядра и набора плагинов, поэтому каким оно будет, решает набор.

<table align="center">
  <tr>
    <td align="center" width="260"><img src="https://raw.githubusercontent.com/dex-it/cyborg-harness/master/assets/icon.svg" alt="Cyborg Harness" width="96" height="96"><br><b>Cyborg Harness</b><br>ядро: один глаз, плагины по краям</td>
    <td align="center" width="40">+</td>
    <td align="center" width="260"><img src="assets/icon.svg" alt="Cyborg Plugins" width="96" height="96"><br><b>Cyborg Plugins</b><br>плагины: модули вокруг маленького ядра</td>
  </tr>
</table>

- **Каталог по назначению**: агенты, сессии, код, трекеры, расширения агента, рабочее место. Плагин лежит в `plugins/<категория>/<id>/`, идентификатор один на весь репозиторий.
- **Бандлы**: именованный набор плагинов ставится пачкой. Сборка проверяет полноту: у каждого `requires` должен быть поставщик в самом бандле.
- **Открыто для своих**: правила одни для всех, плагин сообщества попадает в каталог pull request'ом.
- **Первый тест схемы**: функции приложения [ai-cyborg](https://github.com/dex-it/ai-cyborg) переезжают сюда плагинами. Если из ядра и этих плагинов собирается такое же приложение, схема работает.

> [!NOTE]
> Репозиторий не фреймворк и не менеджер пакетов. Он хранит плагины, проверяет их общими правилами и собирает из них поставки для приложений на ядре.

## Возможности

Приложение - [`harness-app`](https://github.com/dex-it/ai-cyborg/tree/master/harness-app) репозитория ai-cyborg: ядро Cyborg Harness и бандл [`ai-cyborg`](bundles/ai-cyborg.json) отсюда. Подробности и ограничения - на странице каждого плагина.

| | |
|---|---|
| [**Сессии**](https://dex-it.github.io/cyborg-plugins/catalog/sessions/sessions/) | Несколько сессий Claude Code во вкладках, перезапуск и восстановление вкладок прошлого запуска. Прошлые сессии репозиториев проекта можно найти, отметить избранными, продолжить или удалить. |
| [**Вопрос по выделенному**](https://dex-it.github.io/cyborg-plugins/catalog/sessions/sessions/) | Выделите текст в терминале и нажмите `Shift`: поверх терминала откроется окно с ответом по этому фрагменту в контексте сессии. |
| [**Делегирование**](https://dex-it.github.io/cyborg-plugins/catalog/sessions/sessions/) | Сессия открывает дочерние сессии своими инструментами, пишет им и получает итог. Дочерняя вкладка встаёт рядом с открывшей. |
| [**Удалённые сессии**](https://dex-it.github.io/cyborg-plugins/catalog/sessions/remote-sessions/) | `claude` работает на хосте Linux по SSH, окно, дерево и просмотр остаются у вас; обрыв связи сессию не завершает. |
| [**Изоляция и уведомления**](https://dex-it.github.io/cyborg-plugins/catalog/sessions/session-isolation/) | Параллельные сессии одного репозитория получают указание уйти в свой worktree до первой правки. Когда сессия ждёт человека, а вы смотрите не на неё, приходит [системное уведомление](https://dex-it.github.io/cyborg-plugins/catalog/sessions/session-notifications/). |
| [**Дерево файлов**](https://dex-it.github.io/cyborg-plugins/catalog/code/files/) | Дерево выбранной вкладки с веткой и статусами git, само идёт за сессией в worktree. Действия строки: копировать путь, вставить в сессию, открыть, запустить, убрать в корзину. Смена ветки из строки корня. |
| [**Просмотр и запуск файла**](https://dex-it.github.io/cyborg-plugins/catalog/code/viewer/) | Monaco с подсветкой и сравнением с HEAD, Markdown документом с правкой по кнопке, запуск скрипта в терминале системы после согласия. |
| [**Поиск**](https://dex-it.github.io/cyborg-plugins/catalog/code/search/) | Файл по имени, строка в содержимом файлов и среди изменений: подстрока, слово или регулярное выражение. |
| [**Задачи и MR**](https://dex-it.github.io/cyborg-plugins/catalog/trackers/trackers/) | GitHub и GitLab по remote репозиториев проекта: метки, фильтры, пайплайны, апрувы; сессия по задаче, ревью или доработка MR («Ревью» требует плагина `dex-auto` из ai-kit). Задачи Jira читаются через `jira-cli`. |
| [**Статус**](https://dex-it.github.io/cyborg-plugins/catalog/trackers/trackers/) | Карточка проекта: задачи Jira на вас, ваши MR с причиной внимания и MR на вашем ревью. |
| [**Кнопки и действия**](https://dex-it.github.io/cyborg-plugins/catalog/workbench/command-buttons/) | Свои фразы и консольные команды в полосе под терминалом и в меню строки дерева, общие и проекта; сочетания и жесты мыши. |
| [**Следующие шаги**](https://dex-it.github.io/cyborg-plugins/catalog/sessions/next-actions/) | Модель сама предлагает до двух кнопок продолжения под терминалом. |
| [**Расширения Claude Code**](https://dex-it.github.io/cyborg-plugins/catalog/extensions/claude-extensions/) | Магазины плагинов, установленные плагины и скиллы, серверы MCP по областям «Сессия», «Проект», «Везде»; установка, удаление, хабы, статистика вызовов. |
| [**Окружение**](https://dex-it.github.io/cyborg-plugins/catalog/workbench/managed-env/) | Переменные окружения для всего, что запускает приложение: значение или команда. У проекта - команда перед запуском Claude. |
| [**Паспорт проекта**](https://dex-it.github.io/cyborg-plugins/catalog/code/project-passport/) | Число пробелов у выбранного проекта, проверка агентом и сессия на исправление. |
| [**Проекты и воркспейсы**](https://dex-it.github.io/cyborg-plugins/catalog/code/projects/) | Проект - набор локальных репозиториев под одним именем; общие настройки лежат в `.cyborg/project.json`. Воркспейс - файл `.cyws`, другой открывается отдельным окном. |

## Каталог

Страницы по каждому плагину строятся из карточек в README плагинов: [каталог на сайте](https://dex-it.github.io/cyborg-plugins/catalog/). Сейчас готовые плагины заводятся, а перенос ai-cyborg идёт по [карте](docs/guide/development/roadmap.md).

| Категория | Что в ней | Запланировано |
|---|---|---|
| [`agents`](plugins/) | Движки агентов: чем запускается сессия, как читается её история | `agent-claude-code`, `agent-shell` |
| [`sessions`](plugins/) | Вкладки, терминал, делегирование, изоляция, уведомления | `sessions`, `remote-sessions`, `session-isolation`, `session-notifications`, `next-actions` |
| [`code`](plugins/) | Проекты, дерево файлов, просмотр, git, поиск | `projects`, `files`, `viewer`, `git`, `search` |
| [`trackers`](plugins/) | Задачи, MR и статус из GitHub, GitLab, Jira | `trackers`, `trackers-http` |
| [`extensions`](plugins/) | Магазины плагинов Claude Code, скиллы, серверы MCP | `claude-extensions` |
| [`workbench`](plugins/) | Кнопки-команды, замок окна | `command-buttons`, `pin-lock` |

Список категорий и запланированных плагинов - `plugins/categories.json`: из него строится и эта таблица на сайте.

## Бандлы

Бандл - файл `bundles/<id>.json` со списком плагинов. Из него собирается поставка для приложения и фрагмент настроек `plugins.enabled`:

```json
{
  "format": 1,
  "id": "code-workspace",
  "version": "1.0.0",
  "title": "Работа с кодом",
  "description": "Проекты, дерево файлов, просмотр, git и поиск рядом с сессией.",
  "plugins": ["projects", "files", "viewer", "git", "search"]
}
```

```bash
npm run bundle -- code-workspace --pack
```

Получится `dist/bundles/code-workspace/` с `delivery/` (результат `cyborg-plugin delivery`, его указывают как `builtinDir`), `bundle.json` (состав и версии) и `config.json` (`plugins.enabled`), а рядом архив `code-workspace-1.0.0.tgz`.

Бандлы расширяют друг друга (`extends`), поэтому прикладные наборы строятся на базовых. Готовы `agent-sessions` (проекты и сессии Claude Code с делегированием, изоляцией и уведомлениями), `code-workspace` (к ним дерево файлов с отметками git, просмотр, git и поиск), `task-trackers` (к ним задачи и MR из GitHub, GitLab и Jira и карточка «Статус») и `ai-cyborg` (всё вместе: ещё сессии на удалённых хостах, паспорт проекта, следующие шаги, расширения Claude Code и кнопки-команды). Формат и правила - [«Бандлы»](docs/guide/bundles/index.md).

## Быстрый старт

Нужны:

- macOS или Linux (на Windows не проверялось);
- Node.js 24 и npm;
- клон [cyborg-harness](https://github.com/dex-it/cyborg-harness) рядом: пакеты ядра ещё не в реестре.

```bash
git clone https://github.com/dex-it/cyborg-harness.git
(cd cyborg-harness && npm ci --ignore-scripts && npm run build:packages)

git clone https://github.com/dex-it/cyborg-plugins.git
cd cyborg-plugins
npm install
npm run harness:link     # ссылки на ../cyborg-harness в node_modules
npm run check            # раскладка, карточки, бандлы
npm test                 # тесты скриптов и плагинов
```

> [!NOTE]
> Пакеты `@cyborg-harness/*` и команда `cyborg-plugin` публикуются [задачей P-10 ядра](https://github.com/dex-it/cyborg-harness/issues/11). До выпуска ядро берётся из клона (`harness:link`), после - из npm, остальное не изменится.

## Плагин за пять минут

```bash
npm run new -- code my-plugin "Мой плагин"
npm run check && npm run check:plugins && npm run typecheck && npm test
```

`npm run new` копирует шаблон в `plugins/code/my-plugin/`: манифест, главная часть, контракт, вид, тест на тест-ките ядра и карточка `README.md`. Он сразу проходит все проверки, поэтому от него удобно отталкиваться. Дальше - pull request в `master`; подробно в [руководстве автору](docs/guide/authors/index.md).

Карточка плагина - шапка его `README.md`:

```markdown
---
title: Дерево файлов
summary: Дерево файлов сессии с отметками git
status: beta
tags: [файлы, git]
needs: [git]
---
```

Манифест ядра не принимает чужих полей, поэтому всё, что нужно людям и каталогу, живёт в карточке, а категория определяется путём.

## Клавиши

Сочетания приложения на бандле `ai-cyborg`.

| Действие | Linux | macOS |
|---|---|---|
| Новая сессия | `Ctrl+Shift+N` | `Cmd+Shift+N` |
| Найти файл | `Ctrl+P` | `Cmd+P` |
| Найти в файлах | `Ctrl+Shift+F` | `Cmd+Shift+F` |
| Найти в изменениях | `Ctrl+Shift+D` | `Cmd+Shift+D` |
| Расширения Claude Code: магазины | `Ctrl+Shift+X` | `Cmd+Shift+X` |
| Окружение | `Ctrl+Shift+E` | `Cmd+Shift+E` |
| Размер шрифта терминала | `Ctrl+колесо`, сброс `Ctrl+0` | `Cmd+колесо`, сброс `Cmd+0` |
| Копировать и вставить в терминале | `Ctrl+Shift+C`, `Ctrl+Shift+V` | `Cmd+C`, `Cmd+V` |
| Новая строка в запросе | `Shift+Enter` | `Shift+Enter` |
| Вопрос по выделенному в терминале | `Shift` | `Shift` |
| Меню строки дерева | правый клик, `Shift+F10` | правый клик, `Shift+F10` |
| Копировать путь строки дерева | `Shift+правый клик` | `Shift+правый клик` |

Поиск и расширения доступны, когда выбран проект. На Linux `Ctrl+P` занят поиском файла и до терминала не доходит; переназначается записью `plugins.keybindings`. Свои сочетания кнопок задаются в окне «Кнопки».

## Как это устроено

```mermaid
flowchart LR
  P["<b>Плагины</b><br/>plugins/категория/id<br/>манифест, код, вид, тесты"] -->|"cyborg-plugin check, build"| B["<b>Бандл</b><br/>bundles/id.json<br/>состав и версия"]
  B -->|"cyborg-plugin delivery"| D["<b>Поставка</b><br/>delivery/, bundle.json,<br/>config.json, tgz"]
  D --> A["<b>Приложение на ядре</b><br/>builtinDir, plugins.enabled"]
  C["<b>Карточки README</b><br/>и манифесты"] -->|"npm run docs:catalog"| S["<b>Каталог на сайте</b><br/>docs/guide/catalog"]
  P --> C
```

Плагины - обычные плагины ядра: каждому свой `manifest.json`, они говорят друг с другом только контрактами. Репозиторий добавляет к ним место в каталоге, карточку, проверку полноты бандлов и сборку поставки. Сборка и проверки используют `cyborg-plugin` из ядра, поэтому плагин здесь собирается тем же способом, что и у любого автора вне репозитория.

## Границы

- **Не заменяет ядро**: манифест, права, контракты, версии и загрузка - забота Cyborg Harness. Здесь только плагины и их сборка в наборы.
- **Не подписывает поставки**: подпись и повторное согласие человека - второй этап изоляции ядра. Контрольные суммы `delivery.json` ядро сверяет при старте.
- **Не ставит плагины в приложение**: репозиторий отдаёт поставку и фрагмент `plugins.enabled`. «Включить бандл» в окне приложения - предложение ядру ([что нужно от ядра](docs/guide/development/harness.md)).
- **Плагины с контрактами `cyborg.*` бывают только встроенными**: сторонний плагин такие контракты отдавать не может, это правило ядра ([пространства имён](docs/guide/authors/namespaces.md)).

## Статус

Ранняя версия. Плагины ai-cyborg перенесены в каталог по [карте](docs/guide/development/roadmap.md); приёмка приложения и остаток переноса идут в [эпике #5](https://github.com/dex-it/cyborg-plugins/issues/5) и [матрице паритета](parity/matrix.json). Проверено на macOS (Apple Silicon) и Linux; каждый PR проходит CI на обеих системах. Лицензия не выбрана.

## Документация

Сайт: <https://dex-it.github.io/cyborg-plugins/> - быстрый старт, каталог, бандлы, руководство автору, разработка. Страницы лежат в [`docs/guide/`](docs/guide/index.mdx), сайт собирается из них (`site/`); страницы каталога генерируются.

## Разработка

```bash
npm run check              # раскладка, карточки, бандлы и их полнота
npm run check:plugins      # cyborg-plugin check для каждого плагина
npm run build              # cyborg-plugin build для каждого плагина (dist/plugins)
npm run typecheck          # типы скриптов и плагинов
npm test                   # тесты скриптов и плагинов
npm run bundle -- --all    # собрать все бандлы (dist/bundles)
npm run new -- <категория> <id>   # новый плагин из шаблона
npm run docs:catalog       # построить страницы каталога для сайта (сборка сайта делает это сама)
npm run sync-labels        # метки GitHub по .github/labels.json
```

Код: `plugins/` - плагины по категориям, `bundles/` - бандлы, `templates/plugin/` - шаблон, `scripts/` - проверки и сборка (TypeScript на Node 24 без сборки), `docs/guide/` - страницы сайта, `site/` - сборка сайта (Astro и Starlight).

Каждый PR и пуш в `master` проверяет GitHub Actions на macOS и Linux ([`ci.yml`](.github/workflows/ci.yml)): сборка ядра, проверки, типы, тесты, сверка страниц каталога и сборка бандлов. Сайт собирается и публикуется отдельным workflow ([`docs-site.yml`](.github/workflows/docs-site.yml)), бандлы выходят релизом по тегу `v<версия>` ([`release.yml`](.github/workflows/release.yml)). Задачи, ключи и метки ведутся как в ядре: [«Задачи, метки и ключи»](docs/guide/development/labels.md), правила для ИИ-агентов - в [`CLAUDE.md`](CLAUDE.md).
