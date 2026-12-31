# syntax=docker/dockerfile:1.7
FROM oven/bun:1-alpine AS web-build
WORKDIR /src
COPY sdk/typescript/package.json sdk/typescript/
COPY sdk/typescript/src sdk/typescript/src
COPY web/package.json web/bun.lock web/
RUN cd web && bun install --frozen-lockfile
COPY web/ web/
RUN cd web && bun run build

FROM golang:1.27-alpine AS go-build
WORKDIR /src
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ .
COPY version.txt ./version.txt
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath \
    -ldflags="-s -w -X github.com/czllo/event-center/server/internal/buildinfo.Version=$(tr -d '[:space:]' < version.txt)" \
    -o /out/event-center ./cmd/event-center

FROM alpine:3.23
RUN apk add --no-cache ca-certificates tzdata wget && addgroup -S eventcenter && adduser -S -G eventcenter -h /home/eventcenter eventcenter
COPY --from=go-build /out/event-center /usr/local/bin/event-center
COPY --from=web-build /src/web/dist /usr/share/event-center/web
USER eventcenter
EXPOSE 8080
ENV EVENT_CENTER_HTTP_ADDR=:8080
ENV EVENT_CENTER_WEB_DIR=/usr/share/event-center/web
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 CMD wget -qO- http://127.0.0.1:8080/readyz >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/event-center"]
