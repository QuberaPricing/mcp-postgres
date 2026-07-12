#!/bin/sh
# Создание read-only пользователя mcp_reader при первой инициализации БД.
# Скрипт запускается официальным entrypoint'ом postgres под суперпользователем.
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<EOSQL
CREATE USER mcp_reader WITH PASSWORD '${PG_MCP_PASSWORD}';

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM mcp_reader;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM mcp_reader;
GRANT CONNECT ON DATABASE "${POSTGRES_DB}" TO mcp_reader;
GRANT USAGE ON SCHEMA public TO mcp_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO mcp_reader;
-- обязательно: иначе таблицы, созданные ПОЗЖЕ, будут недоступны на чтение
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO mcp_reader;
EOSQL
