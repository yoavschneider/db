// Polls the DB API Marketplace Timetables API every 10 minutes and upserts
// stop events into the same `train_stop_events` collection the Python
// pipeline (scripts/fetch_deutsche_bahn_data.py) writes to, so features.py
// can read today's live delays alongside the HuggingFace history.
package main

import (
	"context"
	"encoding/xml"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

const timeLayout = "0601021504" // IRIS "YYMMDDHHmm"

type timetable struct {
	Stops []stop `xml:"s"`
}

type stop struct {
	ID string `xml:"id,attr"`
	TL *tl    `xml:"tl"`
	AR *event `xml:"ar"`
	DP *event `xml:"dp"`
}

type tl struct {
	Category string `xml:"c,attr"`
	Number   string `xml:"n,attr"`
}

type event struct {
	PlannedTime string `xml:"pt,attr"`
	ChangedTime string `xml:"ct,attr"`
	Path        string `xml:"ppth,attr"`
	Cancelled   string `xml:"cs,attr"` // "c" == cancelled
}

func main() {
	clientID := os.Getenv("DB_CLIENT_ID")
	apiKey := os.Getenv("DB_API_KEY")
	stationsEnv := os.Getenv("DB_TIMETABLES_STATIONS") // comma-separated EVA numbers
	if clientID == "" || apiKey == "" || stationsEnv == "" {
		log.Println("DB_CLIENT_ID / DB_API_KEY / DB_TIMETABLES_STATIONS not set, skipping poller")
		return
	}
	stations := strings.Split(stationsEnv, ",")

	mongoURI := envOrDefault("MONGO_URI", "mongodb://localhost:27017")
	mongoDB := envOrDefault("MONGO_DATABASE", "db_risk_factor")

	client, err := mongo.Connect(context.Background(), options.Client().ApplyURI(mongoURI))
	if err != nil {
		log.Fatalf("mongo connect: %v", err)
	}
	defer client.Disconnect(context.Background())
	collection := client.Database(mongoDB).Collection("train_stop_events")
	statusCollection := client.Database(mongoDB).Collection("poller_status")

	// ponytail: DB API Marketplace caps us at 60 req/min; pace every call
	// through a ticker at 59/min instead of tracking a rolling window.
	poller := &poller{clientID: clientID, apiKey: apiKey, http: &http.Client{Timeout: 15 * time.Second}, limiter: time.NewTicker(time.Minute / 59)}

	pollOnce(poller, collection, statusCollection, stations)
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		pollOnce(poller, collection, statusCollection, stations)
	}
}

func pollOnce(p *poller, collection, statusCollection *mongo.Collection, stations []string) {
	var errs []string
	for _, eva := range stations {
		eva = strings.TrimSpace(eva)
		if eva == "" {
			continue
		}
		if err := p.pollStation(context.Background(), collection, eva); err != nil {
			log.Printf("poll station %s: %v", eva, err)
			errs = append(errs, eva+": "+err.Error())
		}
	}
	reportStatus(statusCollection, len(stations), errs)
}

// reportStatus writes a single heartbeat doc the admin UI reads to show
// whether the poller is actually running (model_service GET /poller/status).
func reportStatus(statusCollection *mongo.Collection, stationCount int, errs []string) {
	doc := bson.M{
		"last_run_at":   time.Now().UTC(),
		"station_count": stationCount,
		"errors":        errs,
		"ok":            len(errs) < stationCount, // at least one station succeeded
	}
	_, err := statusCollection.UpdateOne(
		context.Background(),
		bson.M{"_id": "db_timetables_poller"},
		bson.M{"$set": doc},
		options.Update().SetUpsert(true),
	)
	if err != nil {
		log.Printf("report status: %v", err)
	}
}

type poller struct {
	clientID string
	apiKey   string
	http     *http.Client
	limiter  *time.Ticker
}

// pollStation re-fetches the current hour's plan plus the previous hour's,
// so a stop that finished right before the hour rolled over still gets its
// final "changed" (actual) time merged in from fchg before we stop asking
// for that hour. fchg has no hour param -- it just returns whatever's
// currently pending -- so without the previous-hour plan we'd have nothing
// left to merge those late changes against.
func (p *poller) pollStation(ctx context.Context, collection *mongo.Collection, eva string) error {
	now := time.Now().UTC()
	plan, err := p.fetchTimetable(ctx, "plan/"+eva+"/"+now.Format("060102")+"/"+now.Format("15"))
	if err != nil {
		return err
	}
	prev := now.Add(-1 * time.Hour)
	prevPlan, err := p.fetchTimetable(ctx, "plan/"+eva+"/"+prev.Format("060102")+"/"+prev.Format("15"))
	if err != nil {
		return err
	}
	stops := append(prevPlan.Stops, plan.Stops...)

	changes, err := p.fetchTimetable(ctx, "fchg/"+eva)
	if err != nil {
		return err
	}
	changeByID := make(map[string]stop, len(changes.Stops))
	for _, s := range changes.Stops {
		changeByID[s.ID] = s
	}

	for _, s := range stops {
		if c, ok := changeByID[s.ID]; ok {
			mergeChange(s.AR, c.AR)
			mergeChange(s.DP, c.DP)
		}
		doc, ok := toStopEvent(eva, s)
		if !ok || !finished(doc, now) {
			continue
		}
		filter := bson.M{"train_id": doc["train_id"], "station_id": eva, "stop_sequence": doc["stop_sequence"]}
		_, err := collection.UpdateOne(ctx, filter, bson.M{"$set": doc}, options.Update().SetUpsert(true))
		if err != nil {
			return err
		}
	}
	return nil
}

func mergeChange(planned, changed *event) {
	if planned == nil || changed == nil {
		return
	}
	if changed.ChangedTime != "" {
		planned.ChangedTime = changed.ChangedTime
	}
	if changed.Cancelled != "" {
		planned.Cancelled = changed.Cancelled
	}
}

// ponytail: IRIS stop ids look like "{tripId}-{index}"; strip the trailing
// index to get a per-train ride id shared across that train's stops.
func rideID(stopID string) (id string, sequence int) {
	i := strings.LastIndex(stopID, "-")
	if i < 0 {
		return stopID, 0
	}
	sequence, err := strconv.Atoi(stopID[i+1:])
	if err != nil {
		return stopID, 0
	}
	return stopID[:i], sequence
}

func toStopEvent(eva string, s stop) (bson.M, bool) {
	if s.TL == nil || (s.AR == nil && s.DP == nil) {
		return nil, false
	}
	rideID, sequence := rideID(s.ID)

	plannedArrival, hasArrival := parseIRISTime(eventPlanned(s.AR))
	plannedDeparture, hasDeparture := parseIRISTime(eventPlanned(s.DP))
	if !hasArrival && !hasDeparture {
		return nil, false
	}
	serviceDate := plannedArrival
	if !hasArrival {
		serviceDate = plannedDeparture
	}
	serviceDate = time.Date(serviceDate.Year(), serviceDate.Month(), serviceDate.Day(), 0, 0, 0, 0, time.UTC)

	actualArrival := plannedArrival
	if s.AR != nil && s.AR.ChangedTime != "" {
		if t, ok := parseIRISTime(s.AR.ChangedTime); ok {
			actualArrival = t
		}
	}
	actualDeparture := plannedDeparture
	if s.DP != nil && s.DP.ChangedTime != "" {
		if t, ok := parseIRISTime(s.DP.ChangedTime); ok {
			actualDeparture = t
		}
	}

	cancelled := 0
	if (s.AR != nil && s.AR.Cancelled == "c") || (s.DP != nil && s.DP.Cancelled == "c") {
		cancelled = 1
	}

	origin, destination := "", ""
	if s.AR != nil && s.AR.Path != "" {
		parts := strings.Split(s.AR.Path, "|")
		origin = parts[0]
	}
	if s.DP != nil && s.DP.Path != "" {
		parts := strings.Split(s.DP.Path, "|")
		destination = parts[len(parts)-1]
	}

	return bson.M{
		"service_date":           serviceDate,
		"train_id":               rideID,
		"train_number":           s.TL.Number,
		"train_type":             s.TL.Category,
		"origin_station":         origin,
		"destination_station":    destination,
		"station_id":             eva,
		"stop_sequence":          sequence,
		"planned_arrival_time":   nilIfZero(plannedArrival, hasArrival),
		"actual_arrival_time":    nilIfZero(actualArrival, hasArrival),
		"planned_departure_time": nilIfZero(plannedDeparture, hasDeparture),
		"actual_departure_time":  nilIfZero(actualDeparture, hasDeparture),
		"cancelled":              cancelled,
	}, true
}

// finished reports whether a stop is done: cancelled (a final outcome the
// moment IRIS reports it), or its last actual event time has already passed.
// Bare plan entries with no confirmed actual time yet are not finished.
func finished(doc bson.M, now time.Time) bool {
	if doc["cancelled"] == 1 {
		return true
	}
	if t, ok := doc["actual_departure_time"].(time.Time); ok {
		return !t.After(now)
	}
	if t, ok := doc["actual_arrival_time"].(time.Time); ok {
		return !t.After(now)
	}
	return false
}

func eventPlanned(e *event) string {
	if e == nil {
		return ""
	}
	return e.PlannedTime
}

func parseIRISTime(v string) (time.Time, bool) {
	if v == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(timeLayout, v)
	if err != nil {
		return time.Time{}, false
	}
	return t, true
}

func nilIfZero(t time.Time, ok bool) interface{} {
	if !ok {
		return nil
	}
	return t
}

func (p *poller) fetchTimetable(ctx context.Context, path string) (*timetable, error) {
	select {
	case <-p.limiter.C:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	url := "https://apis.deutschebahn.com/db-api-marketplace/apis/timetables/v1/" + path
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("DB-Client-Id", p.clientID)
	req.Header.Set("DB-Api-Key", p.apiKey)
	req.Header.Set("Accept", "application/xml")

	resp, err := p.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, &httpStatusError{status: resp.StatusCode, body: string(body)}
	}
	var tt timetable
	if err := xml.Unmarshal(body, &tt); err != nil {
		return nil, err
	}
	return &tt, nil
}

type httpStatusError struct {
	status int
	body   string
}

func (e *httpStatusError) Error() string {
	return "unexpected status " + strconv.Itoa(e.status) + ": " + e.body
}

func envOrDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
