package delay

import (
	"math/rand"
	"sync"
	"time"

	"bahn-delay-overlay/backend/internal/model"
)

type Service struct {
	rng   *rand.Rand
	rngMu sync.Mutex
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
	s.rngMu.Lock()
	defer s.rngMu.Unlock()

	roll := s.rng.Intn(100)

	switch {
	case roll < 45:
		return s.rng.Intn(6)
	case roll < 75:
		return 6 + s.rng.Intn(15)
	case roll < 92:
		return 21 + s.rng.Intn(39)
	case roll < 98:
		return 60 + s.rng.Intn(60)
	default:
		return 120 + s.rng.Intn(61)
	}
}
