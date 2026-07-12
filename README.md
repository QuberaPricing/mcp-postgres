# MCP-сервер PostgreSQL (self-hosted PG в той же VM)

Адаптация мануала «Развёртывание кастомного MCP-сервера для PostgreSQL в Yandex Cloud»
под собственный PostgreSQL в docker-сети VM (вместо Managed PostgreSQL).

Отличия от мануала: TLS до БД, CA.pem, NODE_EXTRA_CA_CERTS и порт 6432 (Odyssey)
не нужны — БД и MCP-сервер живут в одной docker-сети и наружу не публикуются.
Пользователь mcp_reader создаётся обычным SQL при первом старте контейнера.
Патч бага stateless-транспорта (п. 5.2 мануала) уже применён в pg-mcp-server/src.

## Структура

- `pg-mcp-server/` — патченный форк ericzakariasson/pg-mcp-server + Dockerfile
- `deploy/` — docker-compose (postgres + mcp + caddy), Caddyfile, init-скрипт, .env.example

## Развёртывание на VM

```bash
# 1. Получить код на VM (клоном этого репозитория)
git clone <url этого репо> ~/mcp-postgres && cd ~/mcp-postgres

# 2. Собрать образ MCP-сервера
docker build -t pg-mcp-server:local ./pg-mcp-server

# 3. Подготовить конфиг
cd deploy
cp .env.example .env
# заполнить: пароли openssl rand -hex 24, токен openssl rand -hex 32
nano .env

# 4. Запуск
docker compose up -d
docker compose logs -f postgres-mcp auth-proxy
# ожидаем: Database connection established / listening on :3000/mcp
```

## Проверка

```bash
# без токена -> 401
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8000/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1.0"}}}'

# с токеном (БЕЗ префикса Bearer) -> 200, и повторить ДВАЖДЫ:
# оба должны быть 200 (проверка патча stateless-бага)
export BEARER_TOKEN=$(grep BEARER_TOKEN .env | cut -d= -f2)
for i in 1 2; do curl -s -o /dev/null -w "$i: %{http_code}\n" http://localhost:8000/mcp \
  -H "Authorization: ${BEARER_TOKEN}" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":'$i',"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1.0"}}}'; done
```

## Security Group

Добавить входящее правило: TCP **8000** от 0.0.0.0/0 (или диапазона AI Studio).
Порты 5432 и 3000 наружу не публикуются вовсе — правила для них не нужны.

## Регистрация в Yandex AI Studio MCP Hub

- Транспорт: Streamable HTTP
- URL: `http://<публичный IP VM>:8000/mcp`
- Тип авторизации: access token, значение — BEARER_TOKEN из .env
  (Hub шлёт заголовок `Authorization: <токен>` без префикса Bearer — Caddyfile это учитывает)

## Загрузка данных

```bash
docker exec -it mcp-postgres-db psql -U postgres -d appdb
# CREATE TABLE ..., \copy ... — таблицы, созданные позже, читаемы mcp_reader
# автоматически (ALTER DEFAULT PRIVILEGES в init-скрипте)
```

## TODO (из мануала, актуально и здесь)

- HTTPS: токен ходит по открытому HTTP — нужен домен + Let's Encrypt в Caddy
- Ротация BEARER_TOKEN и паролей
- Мониторинг docker compose logs (500-ки, обрывы соединения с БД)
