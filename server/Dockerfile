# syntax=docker/dockerfile:1.7
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/event-center ./cmd/event-center

FROM alpine:3.23
RUN apk add --no-cache ca-certificates tzdata wget && addgroup -S eventcenter && adduser -S -G eventcenter -h /home/eventcenter eventcenter
COPY --from=build /out/event-center /usr/local/bin/event-center
USER eventcenter
EXPOSE 8080
ENV EVENT_CENTER_HTTP_ADDR=:8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 CMD wget -qO- http://127.0.0.1:8080/readyz >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/event-center"]
