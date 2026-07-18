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
	TotalEstimatedDelayMinutes   int                  `json:"totalEstimatedDelayMinutes"`
	TotalCancellationProbability float64              `json:"totalCancellationProbability"`
	Legs                         []JourneyLegEstimate `json:"legs"`
}

type JourneyLegEstimate struct {
	From                      string  `json:"from"`
	To                        string  `json:"to"`
	EstimatedDelayMinutes     int     `json:"estimatedDelayMinutes"`
	EstimatedDelayMinutesLow  int     `json:"estimatedDelayMinutesLow"`
	EstimatedDelayMinutesHigh int     `json:"estimatedDelayMinutesHigh"`
	CancellationProbability   float64 `json:"cancellationProbability"`
	Explanation               string  `json:"explanation"`
}
