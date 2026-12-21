# T3 Gate

Запускайте задачи в T3 Code по HTTP или общайтесь с агентом через Telegram. Можно открыть отдельный тред для личного чата или подключить существующий тред к закрытой группе. В Telegram попадают ответы и файлы, которые агент явно публикует. История треда автоматически не пересылается.

- [Gate](gate/docs/architecture.md) проверяет права клиента, связывается с T3 по RPC и сохраняет состояние в SQLite.
- [Telegram-адаптер](adapters/telegram/README.md) принимает сообщения, файлы и альбомы через long polling. Для голосовых и кружков можно включить [распознавание речи](adapters/telegram/README.md#распознавание-речи).
- [t3-tg](adapters/telegram/sharing.md) подключает группы к тредам. Участники могут давать агенту задачи с правами выбранного треда. Приглашайте только доверенных людей.

Это самостоятельный проект для T3 Code. Для работы нужен запущенный T3 Server с настроенным провайдером и зарегистрированным проектом. Пример рассчитан на Linux и один компьютер. Открывать порты в интернет не требуется.

## Структура репозитория

- [gate/](gate/) содержит сервер, SDK, документацию и тесты протокола.
- [adapters/telegram/](adapters/telegram/) содержит бота и CLI для управления группами. Каждый адаптер устанавливается и запускается отдельно. Во время работы он обращается к Gate через API.
- В `local/` хранятся настройки запуска, ключи и состояние. Git игнорирует этот каталог.

## Сборка

Нужны Node.js 24.18.1+, npm, pnpm для зависимостей T3 и исходники совместимой версии [T3 Code](https://github.com/pingdotgg/t3code) с установленными зависимостями. Gate использует пакеты contracts, shared и Effect из этого дерева. Проверено с ревизией `fad28598f2ed3a3c0dad091119294a22e7928e31`. При смене версии T3 пересоберите Gate и проверьте совместимость.

Команды выполняются из корня этого репозитория. Если рядом уже есть подготовленный каталог `../t3code`, пропустите первые три команды. Для другого расположения задайте `T3_CLIENT_SOURCE` с абсолютным путём к исходникам T3.

```bash
git clone https://github.com/pingdotgg/t3code.git ../t3code
git -C ../t3code checkout fad28598f2ed3a3c0dad091119294a22e7928e31
(cd ../t3code && pnpm install --frozen-lockfile)

npm --prefix gate ci
npm --prefix gate run build
```

Сборка создаёт автономный файл `gate/dist/gate.mjs`. Для запуска обоих процессов достаточно Node.js. Если нужен только HTTP API, начните с [контракта запуска](gate/docs/spawn-api.md) или [сессий](gate/docs/session-api.md).

## Первый запуск

1. Создайте бота через [BotFather](https://t.me/BotFather). Используйте бота без webhook и других потребителей getUpdates. Подготовьте закрытые каталоги и ключ доступа адаптера.

   ```bash
   umask 077
   mkdir -p local/gate local/telegram
   cp adapters/telegram/gate.example.yaml local/gate/config.yaml
   cp adapters/telegram/config.example.json local/telegram/config.json
   node gate/dist/gate.mjs keygen local/gate/telegram-grant.key
   cp local/gate/telegram-grant.key local/telegram/grant.key
   ```

2. В `local/gate/config.yaml` задайте адрес T3 в `t3.origin` и абсолютный путь к зарегистрированному проекту в `profiles.telegram.workspace`. В `local/telegram/config.json` замените оба числа в `routes` своим Telegram ID. Сохраните токен бота в `local/telegram/bot.key` с правами 0600. Пути в конфигурациях считаются от каталога соответствующего файла.

3. В том же окружении, где работает сервер T3, выпустите сессию с правами чтения и управления. Пример использует CLI `t3`. Через 24 часа обновите файл сессии.

   ```bash
   umask 077
   t3 auth session issue --token-only --ttl 24h \
     --scope orchestration:read --scope orchestration:operate > local/gate/session.key
   ```

4. В настройках MCP в T3 добавьте stdio-сервер `gate` и оставьте его выключенным по умолчанию. Gate включает его для нужного треда. Провайдер должен передавать `T3CODE_THREAD_ID`. Заполните поля в таком порядке.

   | Поле | Значение |
   | --- | --- |
   | Команда | Абсолютный путь из `command -v node` |
   | Аргумент 1 | Абсолютный путь к `gate/dist/gate.mjs` |
   | Аргумент 2 | `mcp` |
   | Аргумент 3 | Абсолютный путь к `local/gate/state/gate-agent.sock` |

5. Проверьте настройки и запустите Gate.

   ```bash
   node gate/dist/gate.mjs check local/gate/config.yaml
   node gate/dist/gate.mjs doctor local/gate/config.yaml
   node gate/dist/gate.mjs serve local/gate/config.yaml
   ```

6. Во втором терминале из корня репозитория запустите адаптер и отправьте боту сообщение. В T3 появится тред. Проверить состояние можно командой `/status` в чате.

   ```bash
   node adapters/telegram/main.mjs local/telegram/config.json
   ```

Для [подключения существующего треда](adapters/telegram/sharing.md) дополнительно зарегистрируйте сервер `telegram` и укажите `ownerId`. Личный аккаунт через Telethon нужен только для автоматического создания группы и проверки этого аккаунта.

## Проверки

Тесты используют временные базы и обходятся без токена настоящего бота. Для Gate нужны OpenSSL и Python 3. Для проверки обработки речи установите ffmpeg и ffprobe.

```bash
npm --prefix gate test
TEST_GATE=1 npm --prefix adapters/telegram test
npm --prefix gate run test:integration
```

Последняя команда поднимает изолированный T3 Server с Replay. Исходники для этого сервера можно указать через `T3_SOURCE`.
