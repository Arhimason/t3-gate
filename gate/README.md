# T3 Gate

[Сборка и запуск](../README.md#build) · [Архитектура](docs/architecture.md)

- [Spawn API](docs/spawn-api.md) запускает отдельную задачу.
- [Session API](docs/session-api.md) поддерживает обмен сообщениями с агентом, [вложения](docs/session-artifacts.md) и [WebSocket](docs/session-wss.md).
- [Адаптеры](docs/adapters.md) могут подключать существующие треды и передавать метаданные отправителя.
- [Уведомления владельца](docs/owner-notifications.md) позволяют отправить личный отчёт из треда или разовой задачи.
- [Веб-публикации](docs/web-publications.md) открывают временный сайт или файл по ссылке. Для просмотра в мессенджере настройте [Telegram Mini App](../adapters/telegram/README.md#telegram-mini-app-для-артефактов) или [VK Mini Apps](../adapters/vk/README.md#артефакты-в-vk-mini-apps).
- [Приглашения](docs/invitations.md) ограничивают доступ клиентов.

Из этого каталога запустите `npm test` для проверки сервера, `npm run test:standalone` для автономной сборки и `npm run test:integration` для проверки на изолированном T3.
