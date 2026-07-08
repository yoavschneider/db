package delay

import (
	"math/rand"
	"time"

	"bahn-delay-overlay/backend/internal/model"
)

type Service struct {
	rng *rand.Rand
}

func NewService() *Service {
	return &Service{
		rng: rand.New(rand.NewSource(time.Now().UnixNano())),
	}
}

func (s *Service) Estimate(req model.EstimateRequest) model.EstimateResponse {
	legs := make([]model.JourneyLegEstimate, 0, len(req.Legs))
	total := 0

	for _, leg := range req.Legs {
		delay := s.sampleDelay()
		total += delay

		legs = append(legs, model.JourneyLegEstimate{
			From:                  leg.From,
			To:                    leg.To,
			EstimatedDelayMinutes: delay,
		})
	}

	return model.EstimateResponse{
		TrainNumber:                req.TrainNumber,
		TotalEstimatedDelayMinutes: total,
		Legs:                       legs,
	}
}

func (s *Service) sampleDelay() int {
	roll := s.rng.Intn(100)

	switch {
	case roll < 55:
		return s.rng.Intn(6)
	case roll < 90:
		return 6 + s.rng.Intn(7)
	default:
		return 13 + s.rng.Intn(18)
	}
}
