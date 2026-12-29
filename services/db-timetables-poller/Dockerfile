FROM golang:1.27.5 AS build
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
RUN CGO_ENABLED=0 go build -o poller .

FROM gcr.io/distroless/static-debian12
COPY --from=build /app/poller /poller
ENTRYPOINT ["/poller"]
