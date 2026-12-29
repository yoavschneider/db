FROM golang:1.27.5-alpine AS build

WORKDIR /app

COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal

RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /out/backend ./cmd/server

FROM alpine:3.23

WORKDIR /app

COPY --from=build /out/backend /usr/local/bin/backend

EXPOSE 8080

CMD ["backend"]

