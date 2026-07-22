package main

import (
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"time"

	"bahn-delay-overlay/backend/internal/api"
	"bahn-delay-overlay/backend/internal/delay"
)

func main() {
	addr := envOrDefault("PORT", "8080")
	modelServiceURL := envOrDefault("MODEL_SERVICE_URL", "http://localhost:8090")

	mux := http.NewServeMux()
	handler := api.NewHandler(delay.NewService(modelServiceURL))
	handler.Register(mux)
	mux.Handle("/api/admin/", http.StripPrefix("/api/admin", newModelServiceProxy(modelServiceURL)))

	server := &http.Server{
		Addr:              ":" + addr,
		Handler:           withCORS(withLogging(mux)),
		ReadHeaderTimeout: 5 * time.Second,
	}

	log.Printf("backend listening on http://localhost:%s", addr)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}

func newModelServiceProxy(modelServiceURL string) *httputil.ReverseProxy {
	target, err := url.Parse(modelServiceURL)
	if err != nil {
		log.Fatalf("invalid MODEL_SERVICE_URL %q: %v", modelServiceURL, err)
	}
	return httputil.NewSingleHostReverseProxy(target)
}

func envOrDefault(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}

	return fallback
}

func withLogging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		next.ServeHTTP(w, r)
		log.Printf("%s %s %s", r.Method, r.URL.Path, time.Since(start))
	})
}

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")

		next.ServeHTTP(w, r)
	})
}
