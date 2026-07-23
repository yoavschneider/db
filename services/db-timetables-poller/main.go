// Polls the DB API Marketplace Timetables API for every DB station and
// upserts stop events into the same `train_stop_events` collection the
// Python pipeline (scripts/fetch_deutsche_bahn_data.py) writes to, so
// features.py can read today's live delays alongside the HuggingFace
// history. A `poller_stations` collection tracks last_polled_at per
// station; a small worker pool continuously reclaims whichever station
// was polled longest ago, sharing the API's rate limit.
package main

import (
	"context"
	"encoding/json"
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

// numWorkers stations get polled concurrently, sharing pollStation's rate
// limiter ticker across goroutines.
const numWorkers = 3

// stationRefreshInterval controls how often the full station list is
// re-fetched from StaDa to pick up newly opened stations.
const stationRefreshInterval = 24 * time.Hour

// staleClaimAfter: a station claimed longer ago than this is assumed to
// belong to a crashed worker and can be reclaimed. In practice a station
// isn't reconsidered until every other station has been polled first (see
// claimNextStation), which easily exceeds this, so it only matters for
// actual crash recovery, not normal rotation.
const staleClaimAfter = 30 * time.Minute

func main() {
	clientID := os.Getenv("DB_CLIENT_ID")
	apiKey := os.Getenv("DB_API_KEY")
	if clientID == "" || apiKey == "" {
		log.Println("DB_CLIENT_ID / DB_API_KEY not set, skipping poller")
		return
	}

	mongoURI := envOrDefault("MONGO_URI", "mongodb://localhost:27017")
	mongoDB := envOrDefault("MONGO_DATABASE", "db_risk_factor")

	ctx := context.Background()
	client, err := mongo.Connect(ctx, options.Client().ApplyURI(mongoURI))
	if err != nil {
		log.Fatalf("mongo connect: %v", err)
	}
	defer client.Disconnect(ctx)
	eventsCollection := client.Database(mongoDB).Collection("train_stop_events")
	statusCollection := client.Database(mongoDB).Collection("poller_status")
	stationsCollection := client.Database(mongoDB).Collection("poller_stations")

	// TTL index: Mongo's background reaper drops stop events itself ~6 months after
	// service_date, so there's no separate cleanup job to run or schedule. create_index
	// is idempotent, cheap to call on every startup.
	if _, err := eventsCollection.Indexes().CreateOne(ctx, mongo.IndexModel{
		Keys:    bson.D{{Key: "service_date", Value: 1}},
		Options: options.Index().SetName("service_date_ttl").SetExpireAfterSeconds(180 * 24 * 60 * 60),
	}); err != nil {
		log.Fatalf("create service_date TTL index: %v", err)
	}

	// ponytail: DB API Marketplace caps us at 60 req/min; pace every call
	// through a ticker at 59/min instead of tracking a rolling window. All
	// workers read from the same ticker channel, so the limit is shared.
	poller := &poller{clientID: clientID, apiKey: apiKey, http: &http.Client{Timeout: 15 * time.Second}, limiter: time.NewTicker(time.Minute / 59)}

	// Station list comes from StaDa itself rather than a hand-maintained env
	// var, so we cover every DB station, matching piebro/deutsche-bahn-data's
	// approach of calling the Station Data API for the full list. Run once
	// synchronously so workers have stations to claim before we start them,
	// then refresh in the background daily.
	if err := refreshStations(ctx, poller, stationsCollection); err != nil {
		log.Fatalf("initial station list fetch: %v", err)
	}
	go func() {
		ticker := time.NewTicker(stationRefreshInterval)
		defer ticker.Stop()
		for range ticker.C {
			if err := refreshStations(ctx, poller, stationsCollection); err != nil {
				log.Printf("refresh station list: %v", err)
			}
		}
	}()

	for i := 0; i < numWorkers; i++ {
		go pollWorker(ctx, poller, stationsCollection, eventsCollection, statusCollection)
	}
	select {} // workers run forever
}

// refreshStations upserts every EVA number known to StaDa into
// poller_stations, without touching last_polled_at/claimed_at on stations
// already tracked, so newly opened stations join the rotation without
// resetting everyone else's polling history.
func refreshStations(ctx context.Context, p *poller, stationsCollection *mongo.Collection) error {
	stations, err := p.fetchAllStations(ctx)
	if err != nil {
		return err
	}
	for _, eva := range stations {
		_, err := stationsCollection.UpdateOne(
			ctx,
			bson.M{"_id": eva},
			bson.M{"$setOnInsert": bson.M{"last_polled_at": time.Time{}, "claimed_at": time.Time{}}},
			options.Update().SetUpsert(true),
		)
		if err != nil {
			return err
		}
	}
	log.Printf("station list refreshed: %d stations known", len(stations))
	return nil
}

// claimNextStation atomically claims whichever untaken station was polled
// longest ago (or never), so concurrent workers never pick the same one.
func claimNextStation(ctx context.Context, stationsCollection *mongo.Collection) (string, bool) {
	filter := bson.M{"claimed_at": bson.M{"$lt": time.Now().UTC().Add(-staleClaimAfter)}}
	update := bson.M{"$set": bson.M{"claimed_at": time.Now().UTC()}}
	opts := options.FindOneAndUpdate().SetSort(bson.D{{Key: "last_polled_at", Value: 1}})

	var doc struct {
		ID string `bson:"_id"`
	}
	err := stationsCollection.FindOneAndUpdate(ctx, filter, update, opts).Decode(&doc)
	if err == mongo.ErrNoDocuments {
		return "", false
	}
	if err != nil {
		log.Printf("claim station: %v", err)
		return "", false
	}
	return doc.ID, true
}

// pollWorker repeatedly claims and polls the next-oldest station. When
// everything is currently claimed (or the list hasn't been fetched yet), it
// backs off for 10 minutes rather than busy-looping.
func pollWorker(ctx context.Context, p *poller, stationsCollection, eventsCollection, statusCollection *mongo.Collection) {
	for {
		eva, ok := claimNextStation(ctx, stationsCollection)
		if !ok {
			time.Sleep(10 * time.Minute)
			continue
		}
		err := p.pollStation(ctx, eventsCollection, eva)
		if err != nil {
			log.Printf("poll station %s: %v", eva, err)
		}
		_, updateErr := stationsCollection.UpdateOne(ctx, bson.M{"_id": eva}, bson.M{"$set": bson.M{"last_polled_at": time.Now().UTC()}})
		if updateErr != nil {
			log.Printf("mark station %s polled: %v", eva, updateErr)
		}
		reportStatus(ctx, stationsCollection, statusCollection, eva, err)
	}
}

// reportStatus writes a heartbeat doc the admin UI reads to show whether the
// poller is actually running (model_service GET /poller/status). Updated
// after every single station poll rather than a full rotation, since one
// rotation across every DB station now takes hours.
func reportStatus(ctx context.Context, stationsCollection, statusCollection *mongo.Collection, eva string, pollErr error) {
	stationCount, err := stationsCollection.CountDocuments(ctx, bson.M{})
	if err != nil {
		log.Printf("count stations: %v", err)
	}
	set := bson.M{
		"last_run_at":   time.Now().UTC(),
		"station_count": stationCount,
		"ok":            pollErr == nil,
	}
	update := bson.M{"$set": set}
	if pollErr != nil {
		update["$push"] = bson.M{"errors": bson.M{"$each": []string{eva + ": " + pollErr.Error()}, "$slice": -20}}
	}
	_, err = statusCollection.UpdateOne(
		ctx,
		bson.M{"_id": "db_timetables_poller"},
		update,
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

// stadaStation mirrors the fields we need from the StaDa (Station Data) API's
// Station schema: https://developers.deutschebahn.com/db-api-marketplace/apis/product/stada
type stadaQuery struct {
	Total  int            `json:"total"`
	Result []stadaStation `json:"result"`
}

type stadaStation struct {
	EVANumbers []struct {
		Number int `json:"number"`
	} `json:"evaNumbers"`
}

const stadaStationsURL = "https://apis.deutschebahn.com/db-api-marketplace/apis/station-data/v2/stations"

// fetchAllStations pages through StaDa's /stations endpoint (max 10000 hits
// per page) and returns every EVA number found, deduped. Each full page is a
// multi-MB JSON response, well past the 15s timeout used for the small
// per-station timetable calls, so this uses its own longer-timeout client.
func (p *poller) fetchAllStations(ctx context.Context) ([]string, error) {
	client := &http.Client{Timeout: 60 * time.Second}
	return p.fetchAllStationsFrom(ctx, client, stadaStationsURL, 2000)
}

func (p *poller) fetchAllStationsFrom(ctx context.Context, client *http.Client, baseURL string, pageSize int) ([]string, error) {
	seen := map[string]bool{}
	var stations []string
	for offset := 0; ; offset += pageSize {
		url := baseURL + "?limit=" + strconv.Itoa(pageSize) + "&offset=" + strconv.Itoa(offset)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("DB-Client-Id", p.clientID)
		req.Header.Set("DB-Api-Key", p.apiKey)
		req.Header.Set("Accept", "application/json")

		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			return nil, err
		}
		if resp.StatusCode != http.StatusOK {
			return nil, &httpStatusError{status: resp.StatusCode, body: string(body)}
		}
		var page stadaQuery
		if err := json.Unmarshal(body, &page); err != nil {
			return nil, err
		}
		for _, s := range page.Result {
			for _, eva := range s.EVANumbers {
				id := strconv.Itoa(eva.Number)
				if !seen[id] {
					seen[id] = true
					stations = append(stations, id)
				}
			}
		}
		if offset+pageSize >= page.Total {
			break
		}
	}
	return stations, nil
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
