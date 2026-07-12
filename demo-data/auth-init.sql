-- Роль для аутентификации приложения b-pn-agent.
-- Выполнить ОДИН раз (пароль заменить!):
--   docker exec -i mcp-postgres-db psql -U postgres -d appdb < demo-data/auth-init.sql
--
-- Схему и таблицы auth.users / auth.sessions приложение создаст само при старте.
-- mcp_reader доступа к схеме auth не имеет — агент не увидит хэши паролей.

CREATE ROLE app_auth LOGIN PASSWORD 'CHANGE_ME_APP_AUTH';
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION app_auth;
GRANT CONNECT ON DATABASE appdb TO app_auth;
