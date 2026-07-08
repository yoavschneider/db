package model

type EstimateRequest struct {
	TrainNumber string       `json:"trainNumber"`
	Departure   string       `json:"departure"`
	Destination string       `json:"destination"`
	Legs        []JourneyLeg `json:"legs"`
}

type JourneyLeg struct {
	From string `json:"from"`
	To   string `json:"to"`
}

type EstimateResponse struct {
	TrainNumber                string               `json:"trainNumber"`
	TotalEstimatedDelayMinutes int                  `json:"totalEstimatedDelayMinutes"`
	Legs                       []JourneyLegEstimate `json:"legs"`
}

type JourneyLegEstimate struct {
	From                  string `json:"from"`
	To                    string `json:"to"`
	EstimatedDelayMinutes int    `json:"estimatedDelayMinutes"`
}
