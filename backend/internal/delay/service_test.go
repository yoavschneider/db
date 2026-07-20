package delay

import (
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
