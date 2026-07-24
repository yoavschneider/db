package api

import (
	"testing"

	"bahn-delay-overlay/backend/internal/model"
)

// Regression: a walking transfer between two trains has no train number and no station names
// of its own (EstimateItinerary already skips it as "non-DB operator"). Rejecting the whole
// itinerary because of that one leg meant any itinerary with a walking connection never got an
// estimate for its real legs either - silently, since the frontend just leaves the page unstyled
// on any backend error.
func TestValidateItinerary(t *testing.T) {
	walkLeg := model.ItineraryLegRequest{}
	realLeg := model.ItineraryLegRequest{TrainNumber: "ICE 6", From: "Freiburg(Breisgau) Hbf", To: "Hamburg Hbf"}
	incompleteRealLeg := model.ItineraryLegRequest{TrainNumber: "ICE 6", From: "Freiburg(Breisgau) Hbf"}

	cases := []struct {
		name    string
		legs    []model.ItineraryLegRequest
		wantErr bool
	}{
		{"no legs", nil, true},
		{"real leg only", []model.ItineraryLegRequest{realLeg}, false},
		{"real leg with a walking transfer", []model.ItineraryLegRequest{realLeg, walkLeg, realLeg}, false},
		{"real leg missing to", []model.ItineraryLegRequest{incompleteRealLeg}, true},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := validateItinerary(model.ItineraryRequest{Legs: c.legs})
			if (err != nil) != c.wantErr {
				t.Fatalf("validateItinerary(%+v) error = %v, wantErr %v", c.legs, err, c.wantErr)
			}
		})
	}
}
