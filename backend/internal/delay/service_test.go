package delay

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"bahn-delay-overlay/backend/internal/model"
)

func intPtr(v int) *int { return &v }

func TestConnectionRisk(t *testing.T) {
	cases := []struct {
		name            string
		transferMinutes int
		delayHigh       *int
		want            string
	}{
		{"no data", 53, nil, "unknown"},
		{"comfortable buffer", 53, intPtr(20), "ok"},
		{"tight buffer", 53, intPtr(45), "tight"},
		{"delay eats buffer", 53, intPtr(60), "high"},
		{"delay exactly equals buffer", 53, intPtr(53), "high"},
		{"buffer of 5 is still high", 20, intPtr(15), "high"},
		{"buffer of 6 is tight", 20, intPtr(14), "tight"},
		{"buffer of 15 is still tight", 20, intPtr(5), "tight"},
		{"buffer of 16 is ok", 20, intPtr(4), "ok"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			leg := model.ItineraryLegResult{
				JourneyLegEstimate: model.JourneyLegEstimate{EstimatedDelayMinutesHigh: tc.delayHigh},
			}
			got := connectionRisk(0, tc.transferMinutes, leg)
			if got.Risk != tc.want {
				t.Errorf("connectionRisk() = %q, want %q", got.Risk, tc.want)
			}
		})
	}
}

// Regression: a walking transfer between two trains has no train number and no delay of its
// own, so its connection used to always come back "unknown" regardless of how late the train
// you're actually arriving on runs - it should be judged exactly like any other change, by that
// real leg's delay.
func TestEstimateItineraryWalkingTransferUsesPrecedingLegDelay(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		high := 60 // the ICE runs so late a 27-min walking transfer can't absorb it
		json.NewEncoder(w).Encode(map[string]any{
			"legs": []map[string]any{{"delayMinutesHigh": high}},
		})
	}))
	defer server.Close()

	svc := NewService(server.URL)
	resp := svc.EstimateItinerary(model.ItineraryRequest{
		Legs: []model.ItineraryLegRequest{
			{TrainNumber: "ICE 6", From: "Freiburg(Breisgau) Hbf", To: "Hamburg Hbf", TransferMinutes: nil},
			{TrainNumber: "", From: "", To: "", TransferMinutes: intPtr(27)}, // the walk itself
			{TrainNumber: "S 3", From: "Hamburg Hbf (S-Bahn)", To: "Pinneberg"},
		},
	})

	if len(resp.Connections) != 1 {
		t.Fatalf("expected 1 connection, got %d: %+v", len(resp.Connections), resp.Connections)
	}
	if resp.Connections[0].Risk != "high" {
		t.Errorf("walking transfer risk = %q, want %q (should borrow the ICE leg's delay)", resp.Connections[0].Risk, "high")
	}
}
