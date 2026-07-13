CREATE TABLE train_stop_events (
    service_date DATE NOT NULL,
    train_id TEXT NOT NULL,
    train_number TEXT NOT NULL,
    train_type TEXT NOT NULL,
    origin_station TEXT NOT NULL,
    destination_station TEXT NOT NULL,
    station_id TEXT NOT NULL,
    station_name TEXT NOT NULL,
    stop_sequence INTEGER NOT NULL,
    planned_arrival_time TIMESTAMP NOT NULL,
    actual_arrival_time TIMESTAMP,
    planned_departure_time TIMESTAMP NOT NULL,
    actual_departure_time TIMESTAMP,
    cancelled BOOLEAN NOT NULL DEFAULT FALSE,
    route_id TEXT,
    platform_planned TEXT,
    platform_actual TEXT,
    operator TEXT,
    line_id TEXT,
    distance_from_origin_km DOUBLE PRECISION,
    segment_id TEXT,
    PRIMARY KEY (service_date, train_id, station_id, stop_sequence)
);

CREATE INDEX train_stop_events_route_time_idx
    ON train_stop_events (origin_station, destination_station, planned_arrival_time);

CREATE INDEX train_stop_events_station_time_idx
    ON train_stop_events (station_id, planned_arrival_time);

CREATE INDEX train_stop_events_train_time_idx
    ON train_stop_events (train_number, planned_arrival_time);
