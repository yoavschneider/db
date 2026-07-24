package delay

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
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
	From                    string   `json:"from"`
	To                      string   `json:"to"`
	DelayMinutes            *int     `json:"delayMinutes"`
	DelayMinutesLow         *int     `json:"delayMinutesLow"`
	DelayMinutesHigh        *int     `json:"delayMinutesHigh"`
	CancellationProbability *float64 `json:"cancellationProbability"`
	SpikeProbability        *float64 `json:"spikeProbability"`
	Explanation             string   `json:"explanation"`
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

// missedConnectionMinutes is the buffer at or below which a connection is treated as missed
// ("high" risk) rather than merely tight - close enough to the predicted delay that the rest
// of the trip is off-script in the worst case, not just running late.
const missedConnectionMinutes = 5

// tightConnectionMinutes is the buffer below which a connection is "tight" rather than clearly
// fine - not itself at risk of being missed, but close enough to call out.
const tightConnectionMinutes = 15

// EstimateItinerary predicts each DB leg of a multi-leg journey independently, then flags any
// transfer whose scheduled buffer may not absorb the preceding leg's predicted delay. Legs with
// no train number (non-DB operators) and legs whose prediction has no real data are skipped for
// prediction, and any transfer following one is reported with unknown risk rather than guessed.
func (s *Service) EstimateItinerary(req model.ItineraryRequest) model.ItineraryResponse {
	legResults := make([]model.ItineraryLegResult, len(req.Legs))

	for i, leg := range req.Legs {
		legResults[i] = model.ItineraryLegResult{From: leg.From, To: leg.To, TrainNumber: leg.TrainNumber}
		if leg.TrainNumber == "" {
			legResults[i].Explanation = "non-DB operator, no delay prediction available"
			continue
		}

		estimate, err := s.Estimate(model.EstimateRequest{
			TrainNumber:   leg.TrainNumber,
			TrainType:     leg.TrainType,
			Departure:     leg.From,
			Destination:   leg.To,
			DepartureTime: leg.DepartureTime,
			Legs:          []model.JourneyLeg{{From: leg.From, To: leg.To}},
		})
		if err != nil || len(estimate.Legs) == 0 {
			legResults[i].Explanation = "estimate unavailable"
			continue
		}
		legResults[i].JourneyLegEstimate = estimate.Legs[0]
	}

	connections := make([]model.ConnectionRisk, 0, len(req.Legs))
	for i, leg := range req.Legs {
		if leg.TransferMinutes == nil {
			continue
		}
		// A walking transfer between two trains (no train number of its own) isn't a leg
		// with its own delay to miss it by - judge it exactly like any other change, by the
		// real leg you're actually arriving on just before it, not this one's (nonexistent) own.
		delaySource := legResults[i]
		if leg.TrainNumber == "" {
			for j := i - 1; j >= 0; j-- {
				if req.Legs[j].TrainNumber != "" {
					delaySource = legResults[j]
					break
				}
			}
		}
		connections = append(connections, connectionRisk(i, *leg.TransferMinutes, delaySource))
	}

	return model.ItineraryResponse{Legs: legResults, Connections: connections}
}

func connectionRisk(legIndex, transferMinutes int, leg model.ItineraryLegResult) model.ConnectionRisk {
	risk := model.ConnectionRisk{AfterLegIndex: legIndex, TransferMinutes: transferMinutes, Risk: "unknown"}

	delayHigh := leg.EstimatedDelayMinutesHigh
	if delayHigh == nil {
		delayHigh = leg.EstimatedDelayMinutes
	}
	if delayHigh == nil {
		return risk
	}

	buffer := transferMinutes - *delayHigh
	switch {
	case buffer <= missedConnectionMinutes:
		risk.Risk = "high"
	case buffer <= tightConnectionMinutes:
		risk.Risk = "tight"
	default:
		risk.Risk = "ok"
	}
	return risk
}

// NotableEvents proxies the landing page's rotating top-delay/cancellation examples
// straight through to the model service, which caches the underlying aggregation for a day.
// skip/limit pass through as-is so the landing page can page through the ranking instead
// of only ever seeing the same handful of entries.
func (s *Service) NotableEvents(skip, limit int) ([]byte, int, error) {
	query := url.Values{}
	query.Set("skip", fmt.Sprintf("%d", skip))
	query.Set("limit", fmt.Sprintf("%d", limit))

	resp, err := s.httpClient.Get(s.modelServiceURL + "/stats/notable?" + query.Encode())
	if err != nil {
		return nil, 0, fmt.Errorf("call model service: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, 0, fmt.Errorf("read model service response: %w", err)
	}
	return body, resp.StatusCode, nil
}

// History proxies the click-through delay-history list straight through to the model
// service - it's read-only display data, not something the backend needs to reshape.
func (s *Service) History(trainNumber, station string, limit int) ([]byte, int, error) {
	query := url.Values{}
	query.Set("trainNumber", trainNumber)
	if station != "" {
		query.Set("station", station)
	}
	if limit > 0 {
		query.Set("limit", fmt.Sprintf("%d", limit))
	}

	resp, err := s.httpClient.Get(s.modelServiceURL + "/history?" + query.Encode())
	if err != nil {
		return nil, 0, fmt.Errorf("call model service: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, 0, fmt.Errorf("read model service response: %w", err)
	}
	return body, resp.StatusCode, nil
}

// Stats proxies the landing page's trip-count/accumulated-delay totals straight through
// to the model service, which caches the underlying aggregation for a day.
func (s *Service) Stats() ([]byte, int, error) {
	resp, err := s.httpClient.Get(s.modelServiceURL + "/stats")
	if err != nil {
		return nil, 0, fmt.Errorf("call model service: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, 0, fmt.Errorf("read model service response: %w", err)
	}
	return body, resp.StatusCode, nil
}

func toEstimateResponse(trainNumber string, parsed predictResponse) model.EstimateResponse {
	legEstimates := make([]model.JourneyLegEstimate, 0, len(parsed.Legs))
	totalDelay := 0
	survivalProbability := 1.0
	noSpikeProbability := 1.0
	haveDelay := false
	haveCancellation := false
	haveSpike := false

	for _, leg := range parsed.Legs {
		if leg.DelayMinutes != nil {
			totalDelay += *leg.DelayMinutes
			haveDelay = true
		}
		if leg.CancellationProbability != nil {
			survivalProbability *= 1 - *leg.CancellationProbability
			haveCancellation = true
		}
		if leg.SpikeProbability != nil {
			noSpikeProbability *= 1 - *leg.SpikeProbability
			haveSpike = true
		}

		legEstimates = append(legEstimates, model.JourneyLegEstimate{
			From:                      leg.From,
			To:                        leg.To,
			EstimatedDelayMinutes:     leg.DelayMinutes,
			EstimatedDelayMinutesLow:  leg.DelayMinutesLow,
			EstimatedDelayMinutesHigh: leg.DelayMinutesHigh,
			CancellationProbability:   leg.CancellationProbability,
			SpikeProbability:          leg.SpikeProbability,
			Explanation:               leg.Explanation,
		})
	}

	response := model.EstimateResponse{
		TrainNumber: trainNumber,
		Legs:        legEstimates,
	}
	if haveDelay {
		response.TotalEstimatedDelayMinutes = &totalDelay
	}
	if haveCancellation {
		totalCancellation := 1 - survivalProbability
		response.TotalCancellationProbability = &totalCancellation
	}
	if haveSpike {
		totalSpike := 1 - noSpikeProbability
		response.TotalSpikeProbability = &totalSpike
	}
	return response
}
