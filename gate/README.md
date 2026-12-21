# T3 Gate

[Сборка и запуск](../README.md#build) · [Архитектура](docs/architecture.md)

- [Spawn API](docs/spawn-api.md) запускает отдельную задачу.
- [Session API](docs/session-api.md) поддерживает обмен сообщениями с агентом, [вложения](docs/session-artifacts.md) и [WebSocket](docs/session-wss.md).
- [Адаптеры](docs/adapters.md) могут подключать существующие треды и передавать метаданные отправителя.
- [Приглашения](docs/invitations.md) ограничивают доступ клиентов.

Из этого каталога запустите `npm test` для проверки сервера, `npm run test:standalone` для автономной сборки и `npm run test:integration` для проверки на изолированном T3.
