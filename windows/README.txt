OpenCode Plugin Pack для Windows
https://github.com/Crazyivo/opencode-plugin-pack

Проверено в OpenCode Desktop 2.6.7 для Windows. Интерфейс плагинов на русском.
Нужны установленный OpenCode и настроенная модель. Архив не содержит ключей
или подписки. Запросы оплачиваются по условиям вашего провайдера.

Установка
1. Полностью распакуйте ZIP. Дождитесь завершения активных задач в OpenCode.
2. Запустите Install.bat от обычного пользователя. Подтвердите в OpenCode
   только те плагины, с разрешениями которых вы согласны.
3. Откройте Настройки → Расширения → Плагины и проверьте переключатели.
   Сохраните распакованную папку для последующего удаления.

Вручную: если Windows блокирует сценарий или нужен только один плагин,
скопируйте нужные папки из plugins в %USERPROFILE%\.config\opencode\plugins.
Если задан XDG_CONFIG_HOME, используйте %XDG_CONFIG_HOME%\opencode\plugins.
Не заменяйте одноимённые папки без проверки. Разрешения Windows менять не нужно.

Начало работы
• Выберите Autopilot рядом с Build и Plan. Нажмите строку над полем ввода,
  выберите 1 млн, 5 млн или «Свой» и сохраните точный лимит, например 2,5 млн.
  Бюджет действует со следующей задачи. Возможен перерасход за последний ответ.
• Swarm включает команду в текущем чате. Исполнители расходуют токены.
• Mission Control показывает активность. Остановка требует подтверждения.
• Нажмите на статистику Token Meter вверху чата, чтобы открыть графики.

Удаление и обновление
Завершите активные задачи. Запустите Uninstall.bat из той же версии архива.
Установщик не заменяет чужие плагины, а удаление прекращается при обнаружении
изменений. При ручной установке удалите только папки, которые добавили сами.
Для обновления удалите старую версию и установите новый выпуск.

Windows quick start
Extract the entire ZIP and run Install.bat as a regular user. Review the plugin
permissions in OpenCode Desktop. Keep this folder for Uninstall.bat. If scripts
are blocked, copy the desired folders from plugins into the OpenCode plugins
directory shown above. Each worker uses your model and may incur extra costs.
