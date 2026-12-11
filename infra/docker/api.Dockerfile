FROM golang:1.26.11-bookworm AS build
WORKDIR /src
COPY apps/api/go.mod apps/api/go.sum ./
RUN go mod download
COPY apps/api/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /retail ./cmd/retail

FROM debian:bookworm-slim
# Root certificates: the API calls Gemini and Claude over HTTPS to read invoices and check AI keys.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /retail /usr/local/bin/retail
USER 65534:65534
ENTRYPOINT ["retail"]
CMD ["serve"]
