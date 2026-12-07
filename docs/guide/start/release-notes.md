---
title: "Заметки выпуска"
description: "Что войдёт в первый выпуск бандлов Cyborg Plugins, что в него не входит и что учесть тем, кто переходит с ai-cyborg."
---

## v0.1.0 - не выпущен

Это черновик заметок по коду `master` на 2026-12-07. Тега и релиза GitHub ещё нет.

Первый выпуск плагинов, перенесённых из [ai-cyborg](https://github.com/dex-it/ai-cyborg) на ядро [Cyborg Harness](https://github.com/dex-it/cyborg-harness). Это поставки для приложения на ядре, а не готовое приложение: само приложение **пишется** ([#40](https://github.com/dex-it/cyborg-plugins/issues/40)).

### Бандлы

| Архив | Плагины |
|---|---|
| `agent-sessions-1.0.0.tgz` | `projects`, `agent-claude-code`, `sessions`, `session-isolation`, `session-notifications` |
| `code-workspace-1.0.0.tgz` | всё из `agent-sessions` и `files`, `viewer`, `git`, `search` |
| `task-trackers-1.0.0.tgz` | всё из `code-workspace` и `trackers` |

Что дают бандлы:

- проекты как наборы репозиториев;
- сессии `claude` во вкладках, история проекта, дочерние сессии по MCP, уход параллельных сессий в worktree, уведомления о ждущих;
- дерево файлов с отметками git, просмотр и сравнение с HEAD, правка Markdown, запуск файла, смена ветки, поиск;
- задачи GitHub и GitLab, MR и PR, Jira и карточка «Статус» через `gh`, `glab` и `jira-cli`.

Все плагины имеют статус `experimental`, `session-isolation` - `beta`.

### Чего в этих архивах нет

- `remote-sessions` (сессии по SSH и голос) есть в `master`, но не входит ни в один из трёх бандлов.
- `command-buttons`, `next-actions`, `claude-extensions` **пишутся** ([#31](https://github.com/dex-it/cyborg-plugins/issues/31) - [#34](https://github.com/dex-it/cyborg-plugins/issues/34)).
- Бандла `ai-cyborg`, повторяющего приложение целиком, ещё нет ([#35](https://github.com/dex-it/cyborg-plugins/issues/35)).

### Что нужно

- macOS или Linux;
- приложение на ядре с API плагинов 1; пакеты ядра не опубликованы, поэтому сборка берёт клон ядра ([быстрый старт](/start/));
- программы на машине: `claude`, `git`, для трекеров - `gh`, `glab`, `jira-cli`.

Как приложение подключает поставку - [«Подключить к приложению»](/start/use/).

### Переход с ai-cyborg

**Данные не переносятся**: проекты, кнопки и настройки окна заводятся заново, история Claude Code в `~/.claude` остаётся. Порядок действий, отличия и таблица «функция - плагин» - [«Переход с ai-cyborg»](/start/migration/).

### Известные ограничения

- В настоящем окне приложения плагины не проверялись целиком; паритет с ai-cyborg не подтверждён.
- Тесты идут на подставных `claude`, `gh`, `glab`, `jira` и `ssh`.
- Сборки приложения без подписи macOS ([решение 8](/development/decisions/#8-лицензия-и-подпись)).
- Лицензия не выбрана.
