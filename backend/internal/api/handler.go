package api

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"

	"bahn-delay-overlay/backend/internal/delay"
	"bahn-delay-overlay/backend/internal/model"
)

type Handler struct {
	delayService *delay.Service
}

func NewHandler(delayService *delay.Service) *Handler {
	return &Handler{delayService: delayService}
}

func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("/health", h.handleHealth)
	mux.HandleFunc("/api/v1/estimate", h.handleEstimate)
	mux.HandleFunc("/api/v1/estimate-itinerary", h.handleEstimateItinerary)
	mux.HandleFunc("/api/v1/history", h.handleHistory)
	mux.HandleFunc("/api/v1/stats", h.handleStats)
	mux.HandleFunc("/api/v1/stats/notable", h.handleNotableEvents)
}

func (h *Handler) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *Handler) handleEstimate(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		writeNoContent(w)
		return
	}

	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	var req model.EstimateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}

	if err := validate(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	estimate, err := h.delayService.Estimate(req)
	if err != nil {
		log.Printf("estimate failed for train %s: %v", req.TrainNumber, err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, estimate)
}

func (h *Handler) handleEstimateItinerary(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		writeNoContent(w)
		return
	}

	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	var req model.ItineraryRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}

	if err := validateItinerary(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, h.delayService.EstimateItinerary(req))
}

func validateItinerary(req model.ItineraryRequest) error {
	if len(req.Legs) == 0 {
		return errors.New("at least one leg is required")
	}
	for _, leg := range req.Legs {
		// A walking transfer between two trains has no train number and no station
		// names of its own (see EstimateItinerary, which already skips it gracefully) -
		// rejecting the WHOLE itinerary over that one non-DB leg meant any itinerary
		// with a walking connection never got an estimate for its real legs either.
		if leg.TrainNumber != "" && (leg.From == "" || leg.To == "") {
			return errors.New("every DB leg must include from and to")
		}
	}
	return nil
}

func (h *Handler) handleHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		writeNoContent(w)
		return
	}
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	trainNumber := r.URL.Query().Get("trainNumber")
	if trainNumber == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "trainNumber is required"})
		return
	}
	station := r.URL.Query().Get("station")
	limit := parseIntOrDefault(r.URL.Query().Get("limit"), 200)

	body, status, err := h.delayService.History(trainNumber, station, limit)
	if err != nil {
		log.Printf("history failed for train %s: %v", trainNumber, err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func (h *Handler) handleStats(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		writeNoContent(w)
		return
	}
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	body, status, err := h.delayService.Stats()
	if err != nil {
		log.Printf("stats failed: %v", err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func (h *Handler) handleNotableEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		writeNoContent(w)
		return
	}
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	skip := parseIntOrDefault(r.URL.Query().Get("skip"), 0)
	limit := parseIntOrDefault(r.URL.Query().Get("limit"), 5)
	body, status, err := h.delayService.NotableEvents(skip, limit)
	if err != nil {
		log.Printf("notable events failed: %v", err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func parseIntOrDefault(raw string, fallback int) int {
	value, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return value
}

func validate(req model.EstimateRequest) error {
	if req.TrainNumber == "" {
		return errors.New("trainNumber is required")
	}
	if req.Departure == "" {
		return errors.New("departure is required")
	}
	if req.Destination == "" {
		return errors.New("destination is required")
	}
	if len(req.Legs) == 0 {
		return errors.New("at least one leg is required")
	}

	for _, leg := range req.Legs {
		if leg.From == "" || leg.To == "" {
			return errors.New("every leg must include from and to")
		}
	}

	return nil
}

func writeNoContent(w http.ResponseWriter) {
	w.WriteHeader(http.StatusNoContent)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
