package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"sort"
	"strconv"
	"sync"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// TestFetchAllStationsPaginatesAndDedupes covers the StaDa pagination loop
// and EVA-number dedup, since a wrong offset/total check would silently
// under- or over-fetch stations with no obvious symptom besides log lines.
func TestFetchAllStationsPaginatesAndDedupes(t *testing.T) {
	page1 := stadaQuery{Total: 3, Result: []stadaStation{
		{EVANumbers: []struct {
			Number int `json:"number"`
		}{{Number: 8000105}}},
		{EVANumbers: []struct {
			Number int `json:"number"`
		}{{Number: 8000105}, {Number: 8011160}}}, // duplicate + new
	}}
	page2 := stadaQuery{Total: 3, Result: []stadaStation{
		{EVANumbers: []struct {
			Number int `json:"number"`
		}{{Number: 8000261}}},
	}}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("offset") == "0" {
			json.NewEncoder(w).Encode(page1)
		} else {
			json.NewEncoder(w).Encode(page2)
		}
	}))
	defer srv.Close()

	p := &poller{clientID: "id", apiKey: "key", http: srv.Client(), limiter: time.NewTicker(time.Millisecond)}
	got, err := p.fetchAllStationsFrom(context.Background(), srv.Client(), srv.URL, 2)
	if err != nil {
		t.Fatalf("fetchAllStationsFrom: %v", err)
	}
	sort.Strings(got)
	want := []string{"8000105", "8000261", "8011160"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

// TestClaimNextStationNoDoubleClaim covers the lock: concurrent workers must
// never come away with the same station, since that would double-write the
// same station's events and waste API quota.
func TestClaimNextStationNoDoubleClaim(t *testing.T) {
	uri := os.Getenv("MONGO_URI")
	if uri == "" {
		uri = "mongodb://localhost:27018"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	client, err := mongo.Connect(ctx, options.Client().ApplyURI(uri))
	if err != nil || client.Ping(ctx, nil) != nil {
		t.Skipf("no local mongo at %s, skipping: %v", uri, err)
	}
	defer client.Disconnect(context.Background())

	stationsCollection := client.Database("db_risk_factor_test").Collection("poller_stations_claim_test")
	defer stationsCollection.Drop(context.Background())

	const stationCount = 20
	for i := 0; i < stationCount; i++ {
		id := "test-" + strconv.Itoa(i)
		_, err := stationsCollection.UpdateOne(context.Background(), bson.M{"_id": id},
			bson.M{"$setOnInsert": bson.M{"last_polled_at": time.Time{}, "claimed_at": time.Time{}}},
			options.Update().SetUpsert(true))
		if err != nil {
			t.Fatalf("seed station: %v", err)
		}
	}

	const workers = 5
	var mu sync.Mutex
	claimed := map[string]int{}
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < stationCount/workers; i++ {
				eva, ok := claimNextStation(context.Background(), stationsCollection)
				if !ok {
					continue
				}
				mu.Lock()
				claimed[eva]++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	for eva, n := range claimed {
		if n > 1 {
			t.Fatalf("station %s claimed %d times concurrently, want at most 1", eva, n)
		}
	}
	if len(claimed) != stationCount {
		t.Fatalf("claimed %d distinct stations, want %d", len(claimed), stationCount)
	}
}
