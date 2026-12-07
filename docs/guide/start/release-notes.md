---
title: "Заметки выпуска"
description: "Что войдёт в первый выпуск бандлов Cyborg Plugins, что в него не входит и что учесть тем, кто переходит с ai-cyborg."
---

## v0.1.0 - не выпущен

Это текст заметок по коду `master` на 2026-12-07. Тега и релиза GitHub ещё нет: их ставит владелец репозитория ([порядок выпуска](/development/ci/#порядок-выпуска)).

Первый выпуск плагинов, перенесённых из [ai-cyborg](https://github.com/dex-it/ai-cyborg) на ядро [Cyborg Harness](https://github.com/dex-it/cyborg-harness). Это поставки для приложения на ядре. Само приложение лежит в [`harness-app/`](https://github.com/dex-it/ai-cyborg/tree/master/harness-app) репозитория ai-cyborg и в этот выпуск не входит: у него пока только неподписанные пробные сборки ([как установить](/start/migration/#что-установить)).

### Бандлы

| Архив | Плагины |
|---|---|
| `agent-sessions-1.0.0.tgz` | `projects`, `agent-claude-code`, `sessions`, `session-isolation`, `session-notifications` |
| `code-workspace-1.0.0.tgz` | всё из `agent-sessions` и `files`, `viewer`, `git`, `search` |
| `task-trackers-1.0.0.tgz` | всё из `code-workspace` и `trackers` |
| `ai-cyborg-1.0.0.tgz` | всё из `task-trackers` и `remote-sessions`, `project-passport`, `next-actions`, `claude-extensions`, `command-buttons` |

Что дают бандлы:

- проекты как наборы репозиториев;
- сессии `claude` во вкладках, история проекта, дочерние сессии по MCP, уход параллельных сессий в worktree, уведомления о ждущих;
- дерево файлов с отметками git, просмотр и сравнение с HEAD, правка Markdown, запуск файла, смена ветки, поиск;
- задачи GitHub и GitLab, MR и PR, Jira и карточка «Статус» через `gh`, `glab` и `jira-cli`;
- в `ai-cyborg` сверх того: сессии по SSH и голос, паспорт проекта, кнопки следующих шагов от модели, расширения Claude Code и кнопки-команды.

Все плагины имеют статус `experimental`, `session-isolation` - `beta`.

### Чего в этих архивах нет

- Управляемого окружения: плагин `managed-env` ждёт ядро и добавится в `ai-cyborg` позже.
- Плагинов стенда ядра `agent-shell`, `pin-lock`, `trackers-http`: они вне переноса.

### Что нужно

- macOS или Linux;
- приложение на ядре с API плагинов 1; пакеты ядра не опубликованы, поэтому сборка берёт клон ядра ([быстрый старт](/start/));
- программы на машине: `claude`, `git`, для трекеров - `gh`, `glab`, `jira-cli`.

Как приложение подключает поставку - [«Подключить к приложению»](/start/use/).

### Переход с ai-cyborg

**Данные не переносятся**: проекты, кнопки и настройки окна заводятся заново, история Claude Code в `~/.claude` остаётся. Порядок действий, отличия и таблица «функция - плагин» - [«Переход с ai-cyborg»](/start/migration/).

### Известные ограничения

- В настоящем окне CI проверяет, что все плагины бандла `ai-cyborg` активны и отрисованы; действия руками не пройдены, паритет с ai-cyborg подтверждён не весь.
- Бюджеты производительности против ai-cyborg [не приняты](/development/performance/).
- Тесты идут на подставных `claude`, `gh`, `glab`, `jira` и `ssh`.
- Сборки приложения без подписи macOS ([решение 8](/development/decisions/#8-лицензия-и-подпись)).
- Лицензия не выбрана.
