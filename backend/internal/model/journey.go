package model

type EstimateRequest struct {
	TrainNumber   string       `json:"trainNumber"`
	TrainType     string       `json:"trainType"`
	Departure     string       `json:"departure"`
	Destination   string       `json:"destination"`
	DepartureTime string       `json:"departureTime"`
	Legs          []JourneyLeg `json:"legs"`
}

type JourneyLeg struct {
	From string `json:"from"`
	To   string `json:"to"`
}

type EstimateResponse struct {
	TrainNumber                  string               `json:"trainNumber"`
	TotalEstimatedDelayMinutes   *int                 `json:"totalEstimatedDelayMinutes"`
	TotalCancellationProbability *float64             `json:"totalCancellationProbability"`
	TotalSpikeProbability        *float64             `json:"totalSpikeProbability"`
	Legs                         []JourneyLegEstimate `json:"legs"`
}

// Estimated* fields are nil when the model had no real historical data for
// this train/route/station, rather than a fabricated baseline number.
type JourneyLegEstimate struct {
	From                      string   `json:"from"`
	To                        string   `json:"to"`
	EstimatedDelayMinutes     *int     `json:"estimatedDelayMinutes"`
	EstimatedDelayMinutesLow  *int     `json:"estimatedDelayMinutesLow"`
	EstimatedDelayMinutesHigh *int     `json:"estimatedDelayMinutesHigh"`
	CancellationProbability   *float64 `json:"cancellationProbability"`
	SpikeProbability          *float64 `json:"spikeProbability"`
	Explanation               string   `json:"explanation"`
}

// ItineraryLegRequest is one leg of a multi-leg journey as parsed off the page. TrainNumber is
// empty when the leg's operator couldn't be identified as DB (e.g. Thalys, Eurostar, TGV) -
// there's no prediction to make for it. TransferMinutes is the scheduled buffer before the next
// leg's departure (nil for the last leg, which has no onward connection).
type ItineraryLegRequest struct {
	TrainNumber     string `json:"trainNumber"`
	TrainType       string `json:"trainType"`
	From            string `json:"from"`
	To              string `json:"to"`
	DepartureTime   string `json:"departureTime"`
	TransferMinutes *int   `json:"transferMinutes"`
}

type ItineraryRequest struct {
	Legs []ItineraryLegRequest `json:"legs"`
}

type ItineraryLegResult struct {
	From        string `json:"from"`
	To          string `json:"to"`
	TrainNumber string `json:"trainNumber"`
	JourneyLegEstimate
}

// ConnectionRisk describes whether the transfer after a leg is at risk of being missed, assuming
// the connecting train runs on schedule and won't wait for a late arrival.
type ConnectionRisk struct {
	AfterLegIndex   int    `json:"afterLegIndex"`
	TransferMinutes int    `json:"transferMinutes"`
	Risk            string `json:"risk"` // "high", "tight", "ok", "unknown"
}

type ItineraryResponse struct {
	Legs        []ItineraryLegResult `json:"legs"`
	Connections []ConnectionRisk     `json:"connections"`
}
