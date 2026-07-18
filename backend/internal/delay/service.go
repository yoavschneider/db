package delay

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"bahn-delay-overlay/backend/internal/model"
)

type Service struct {
	modelServiceURL string
	httpClient      *http.Client
}

func NewService(modelServiceURL string) *Service {
	return &Service{
		modelServiceURL: modelServiceURL,
		httpClient:      &http.Client{Timeout: 10 * time.Second},
	}
}

type predictLeg struct {
	From string `json:"from"`
	To   string `json:"to"`
}

type predictRequest struct {
	TrainNumber   string       `json:"trainNumber"`
	TrainType     string       `json:"trainType"`
	DepartureTime string       `json:"departureTime,omitempty"`
	Legs          []predictLeg `json:"legs"`
}

type predictLegEstimate struct {
	From                    string  `json:"from"`
	To                      string  `json:"to"`
	DelayMinutes            int     `json:"delayMinutes"`
	DelayMinutesLow         int     `json:"delayMinutesLow"`
	DelayMinutesHigh        int     `json:"delayMinutesHigh"`
	CancellationProbability float64 `json:"cancellationProbability"`
	Explanation             string  `json:"explanation"`
}

type predictResponse struct {
	Legs []predictLegEstimate `json:"legs"`
}

func (s *Service) Estimate(req model.EstimateRequest) (model.EstimateResponse, error) {
	legs := make([]predictLeg, 0, len(req.Legs))
	for _, leg := range req.Legs {
		legs = append(legs, predictLeg{From: leg.From, To: leg.To})
	}

	body, err := json.Marshal(predictRequest{
		TrainNumber:   req.TrainNumber,
		TrainType:     req.TrainType,
		DepartureTime: req.DepartureTime,
		Legs:          legs,
	})
	if err != nil {
		return model.EstimateResponse{}, fmt.Errorf("encode predict request: %w", err)
	}

	httpReq, err := http.NewRequest(http.MethodPost, s.modelServiceURL+"/predict", bytes.NewReader(body))
	if err != nil {
		return model.EstimateResponse{}, fmt.Errorf("build predict request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := s.httpClient.Do(httpReq)
	if err != nil {
		return model.EstimateResponse{}, fmt.Errorf("call model service: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return model.EstimateResponse{}, fmt.Errorf("model service returned status %d", resp.StatusCode)
	}

	var parsed predictResponse
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return model.EstimateResponse{}, fmt.Errorf("decode predict response: %w", err)
	}

	return toEstimateResponse(req.TrainNumber, parsed), nil
}

func toEstimateResponse(trainNumber string, parsed predictResponse) model.EstimateResponse {
	legEstimates := make([]model.JourneyLegEstimate, 0, len(parsed.Legs))
	totalDelay := 0
	survivalProbability := 1.0

	for _, leg := range parsed.Legs {
		totalDelay += leg.DelayMinutes
		survivalProbability *= 1 - leg.CancellationProbability

		legEstimates = append(legEstimates, model.JourneyLegEstimate{
			From:                      leg.From,
			To:                        leg.To,
			EstimatedDelayMinutes:     leg.DelayMinutes,
			EstimatedDelayMinutesLow:  leg.DelayMinutesLow,
			EstimatedDelayMinutesHigh: leg.DelayMinutesHigh,
			CancellationProbability:   leg.CancellationProbability,
			Explanation:               leg.Explanation,
		})
	}

	return model.EstimateResponse{
		TrainNumber:                  trainNumber,
		TotalEstimatedDelayMinutes:   totalDelay,
		TotalCancellationProbability: 1 - survivalProbability,
		Legs:                         legEstimates,
	}
}
