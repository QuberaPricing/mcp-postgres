FROM oven/bun:1-alpine
WORKDIR /app
COPY package.json bun.lock* bun.lockb* ./
RUN bun install --production --frozen-lockfile
COPY . .
EXPOSE 3000
# ВАЖНО: флаги только в формате --flag=value (строгий parseArgs),
# отдельный "--port 3000" даст ERR_PARSE_ARGS_UNKNOWN_OPTION.
ENTRYPOINT ["bun", "run", "index.ts", "--"]
CMD ["--transport=http"]
