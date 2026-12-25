# FlightDeck for OpenCode

*Plan. Execute. Coordinate. Monitor.*

FlightDeck объединяет четыре плагина для **OpenCode Desktop** с русским интерфейсом. Составьте план задачи, распределите работу между агентами и следите за расходом токенов прямо в чате.

**[Последний опубликованный выпуск для Windows](https://github.com/Crazyivo/flightdeck/releases/latest)** · [Все выпуски](https://github.com/Crazyivo/flightdeck/releases) · [English quick start](#english-quick-start) · [Creators](#creators)

**[FlightDeck Vector](https://github.com/Crazyivo/flightdeck-vector)** — отдельный плагин для поиска по открытым источникам и чтения документации. Работает с OpenCode Desktop и клиентами MCP. [Скачать Vector отдельно](https://github.com/Crazyivo/flightdeck-vector/releases/latest).

![AutoPilot с бюджетом 2,5 млн токенов и карта исполнителей Swarm](docs/autopilot.png)

## Установка

Сборку можно свободно скачивать, устанавливать и использовать. Проверено на **Windows x64, OpenCode Desktop 2.6.7**. Плагины используют экспериментальный интерфейс Desktop 1.22. Для работы нужны OpenCode и настроенная модель с поддержкой инструментов. Node.js и npm нужны только для разработки.

1. Полностью распакуйте `flightdeck-0.1.2-windows.zip`. Сверьте номер версии, если скачиваете архив из [Releases](https://github.com/Crazyivo/flightdeck/releases/latest). В архиве GitHub **Source code** лежат исходники для разработки.
2. Дождитесь завершения текущих задач. Просмотрите [сценарий установки](windows/Plugins.ps1) и запустите `Install.bat` без прав администратора.
3. В OpenCode откройте **Настройки → Расширения → Плагины**. Проверьте разрешения и включите нужные плагины. Сохраните распакованную папку для удаления.

Установщик работает локально. Он не изменяет `opencode.json`, раскладку, модели и аккаунты. Если в профиле уже есть одноимённые папки с другим содержимым, установка остановится до копирования.

**Установка вручную.** Если Windows блокирует сценарий или нужен один плагин, скопируйте выбранные папки из `plugins` распакованного выпуска в `%USERPROFILE%\.config\opencode\plugins`. При заданном `XDG_CONFIG_HOME` путь — `%XDG_CONFIG_HOME%\opencode\plugins`. Проверьте, что в этом каталоге лежат сами папки `autopilot`, `swarm`, `mission-control`, `token-meter`, без дополнительного уровня `plugins`. Настройки безопасности Windows менять не нужно.

## Как пользоваться

### AutoPilot · 0.1.2

Выберите **Autopilot** в меню **Build / Plan**. Опишите цель и критерии приёмки. Например: «Найди причину сбоя теста корзины, исправь её и запусти тесты ещё раз». Над полем ввода появится строка с этапом работы и расходом. Нажмите на неё, чтобы увидеть план и изменить бюджет.

- **1 млн** токенов по умолчанию: до 60 шагов модели и 2 исправлений.
- **5 млн**: до 120 шагов и 3 исправлений.
- **Свой**: введите `2 500 000` или `2,5 млн` и нажмите **Сохранить**. При лимите до 100 тыс. доступны 20 шагов и 1 исправление, до 1 млн — 60 и 2, выше — 120 и 3.

Выбор сохраняется для проекта и действует со следующей задачи. Счётчик включает координатора, команду Swarm, рассуждения и кэш. Расход становится известен после ответа модели, поэтому итог может превысить лимит. Это ограничение работы агента, а не гарантия суммы счёта. Проверяйте результат и изменения в файлах перед их использованием.

### Swarm · 0.1.2

Включите переключатель **Swarm** в чате. Для независимых частей задачи координатор может привлечь до девяти исполнителей на модели текущего чата. На карте видны роли и связи, на доске — сообщения. Каждый исполнитель расходует дополнительные токены. Поручения и сообщения на доске видны команде.

На задачу зарезервировано до 9 первых запусков и 18 повторных, максимум 5 запусков на исполнителя. Каждый запуск может включать несколько шагов модели и длиться до 5 минут. На доску можно отправить до 80 сообщений. Бюджет AutoPilot действует отдельно и может закончиться раньше.

Объявления исполнителей `@all` появляются на доске без повторного запуска коллег. Для правки укажите конкретного исполнителя. Если повторные запуски закончились, запрос получает координатор. Уже полученные результаты сохраняются. Статус «Готово» относится к последнему выполненному поручению; передачу нового запроса видно на доске. При ошибке выполнения или тайм-ауте проверьте сессию и изменённые файлы.

### Mission Control · 0.1.2

Откройте **Mission Control** в боковой панели, чтобы найти активный чат или исполнителя, увидеть ожидание ответа и расход, перейти в сессию или остановить работу с подтверждением. Перед остановкой проверьте выбранный сервер и чат.

### Token Meter · 1.2.2

Нажмите на статистику вверху чата. Откроются скорость генерации, время до первого токена, кэш, таймер, история и сравнение моделей. Знак `≈` отмечает оценку. Значения на снимках получены в локальной тестовой среде.

![Сводка Token Meter с расходом чата и команды](docs/token-meter.png)

## Доступ и данные

- AutoPilot и Swarm используют серверные модули и `server-rpc`. AutoPilot наследует правила Build. Плагины могут инициировать работу модели и инструментов в пределах разрешений OpenCode.
- Mission Control запрашивает `server-write` для остановки сессии. Token Meter читает статистику и данные шагов через OpenCode.
- Подписки и ключи в комплект не входят. Запросы и контекст обрабатывает выбранный вами провайдер. Не передавайте агентам секреты и проверяйте запросы разрешений.

## Обновление и удаление

Исправления Swarm входят в 0.1.2. Если в версии 0.1.0 или 0.1.1 уже появился лимит повторных обращений, сохраните проект и попросите координатора проверить существующие файлы, закончить оставшиеся задачи и запустить тесты без новых исполнителей. Обновление само по себе не возобновляет прерванное задание.

Дождитесь завершения задач. Запустите `Uninstall.bat` из **той же версии** распакованного выпуска. Сценарий проверяет отметки установки и содержимое файлов. Если вы меняли файлы, проверьте их вручную. При ручной установке удалите только добавленные вами папки. Для обновления установите новый выпуск после удаления старого. Настройки OpenCode и история чатов сохраняются.

## Разработка

Для проверки исходников используйте Node.js 24+ и npm из корня репозитория:

```sh
npm ci --ignore-scripts
npm test
npm run build
```

Сборка ZIP и проверка установки в отдельном временном каталоге на Windows PowerShell 5.1:

```powershell
.\scripts\release.ps1
.\scripts\test-install.ps1
```

Архив и SHA-256 появятся в `dist`. В каталоге `windows` находятся исходники установщика, которые работают в составе готового выпуска. Исходники плагинов находятся в одноимённых каталогах. Для Mission Control в архив попадает содержимое `mission-control/gui`.

## English quick start

FlightDeck brings four community plugins to OpenCode Desktop: task planning and verification, parallel agents, session management and token usage. You may freely download, install and use FlightDeck. The plugin UI is in Russian. Tested with OpenCode Desktop 2.6.7 on Windows x64.

[FlightDeck Vector](https://github.com/Crazyivo/flightdeck-vector) is a separate download for searching public sources and reading documentation in OpenCode Desktop or an MCP client.

Download the **Windows ZIP** from [Releases](https://github.com/Crazyivo/flightdeck/releases/latest), extract it, let active tasks finish and run `Install.bat` as a regular user. Review permissions in **Settings → Extensions → Plugins**. If scripts are blocked, copy the desired directories from `plugins` into `%USERPROFILE%\.config\opencode\plugins` or `%XDG_CONFIG_HOME%\opencode\plugins`. Keep the extracted release for `Uninstall.bat`.

Choose **Autopilot** in the Build / Plan menu. Select a project budget (1M, 5M or custom) above the prompt. Swarm workers use your configured model and consume additional tokens. Usage arrives after each response, so the limit can be exceeded. Review changes and verify the results.

## Creators

- **[Crazyivo](https://github.com/Crazyivo)** — Founder & Project Lead
- **[ChatGPT](https://chatgpt.com/)** — AI assistance with development, testing and documentation

*Built by Crazyivo with ChatGPT.*
