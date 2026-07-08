# Bahn Delay Overlay

Browser extension project for `bahn.de` that updates displayed train search times to account for estimated delays.

Initial target:

- Firefox plugin
- Go backend running in Docker
- Simple landing page with extension downloads

Planned later:

- Chrome plugin
- Safari plugin
- Weather-aware delay logic
- Real Deutsche Bahn data integration

## Goal

When a user searches for trains on `bahn.de`, the extension reads the rendered journey results, calls a local/backend API, and overlays adjusted times based on estimated delays per leg.

The first implementation is intentionally simple:

- no real Deutsche Bahn delay feed yet
- no weather integration yet
- backend returns synthetic delay estimates using random noise

This keeps the end-to-end architecture stable while the data model, browser integration, and UX are built out.

## Planned Architecture

### 1. Backend

Lightweight Go service packaged in Docker.

Responsibilities:

- expose an API for delay estimation
- accept train journey data extracted from `bahn.de`
- return an estimated delay per leg
- later integrate data from [piebro/deutsche-bahn-data](https://github.com/piebro/deutsche-bahn-data)
- later incorporate weather signals

For now, the backend should only accept:

- train number
- departure
- destination
- stops / legs

And return:

- estimated delay for each leg
- optionally a total estimated delay for the journey

Example request shape:

```json
{
  "trainNumber": "ICE 709",
  "departure": "Berlin Hbf",
  "destination": "München Hbf",
  "legs": [
    {
      "from": "Berlin Hbf",
      "to": "Leipzig Hbf"
    },
    {
      "from": "Leipzig Hbf",
      "to": "München Hbf"
    }
  ]
}
```

Example response shape:

```json
{
  "trainNumber": "ICE 709",
  "totalEstimatedDelayMinutes": 11,
  "legs": [
    {
      "from": "Berlin Hbf",
      "to": "Leipzig Hbf",
      "estimatedDelayMinutes": 4
    },
    {
      "from": "Leipzig Hbf",
      "to": "München Hbf",
      "estimatedDelayMinutes": 7
    }
  ]
}
```

The mock implementation should generate realistic-looking random noise rather than fixed values, for example:

- short delays: `0-5` minutes
- moderate delays: `6-12` minutes
- occasional larger delays

## 2. Firefox Plugin

The Firefox extension is the first browser target.

Responsibilities:

- run on `bahn.de`
- detect train search result cards / rows
- extract visible journey details
- send those details to the backend
- update or annotate displayed departure/arrival times with estimated delays
- clearly label adjusted values as estimates

Expected approach:

- content script reads DOM from `bahn.de`
- background script manages API calls if needed
- minimal UI, focused on overlaying search results

The Firefox plugin should be built first, with Chrome and Safari kept in mind so shared logic can later be moved into a common core.

## 3. Landing Page

A simple landing page should explain:

- what the plugin does
- that estimates are experimental
- which browsers are supported
- how to install the Firefox plugin
- that Chrome and Safari are planned

It should also provide download/install actions for:

- Firefox
- Chrome (placeholder for now)
- Safari (placeholder for now)

The landing page can also act as the local development entry point for testing.

## Repo Structure

Suggested structure:

```text
/
├── README.md
├── run-local.sh
├── backend/
│   ├── Dockerfile
│   ├── go.mod
│   ├── go.sum
│   ├── cmd/
│   │   └── server/
│   │       └── main.go
│   └── internal/
│       ├── api/
│       ├── model/
│       └── delay/
├── firefox-extension/
│   ├── manifest.json
│   ├── background.js
│   ├── content-script.js
│   ├── styles.css
│   └── icons/
├── landing-page/
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── docs/
    └── api.md
```

Notes:

- `backend/` is isolated and Dockerized
- `firefox-extension/` contains the Firefox-first implementation
- `landing-page/` is static for now
- Chrome and Safari variants can be added later as sibling directories or as build targets from a shared extension codebase

## Local Development

`run-local.sh` should:

1. start the Go backend locally, preferably through Docker
2. serve the landing page locally
3. print clear instructions for loading the Firefox extension

Expected developer experience:

```bash
./run-local.sh
```

The script should then output something like:

- backend URL, for example `http://localhost:8080`
- landing page URL, for example `http://localhost:3000`
- Firefox install steps:
  - open `about:debugging#/runtime/this-firefox`
  - click `Load Temporary Add-on`
  - select `firefox-extension/manifest.json`

The script should optimize for fast local iteration, not production deployment.

## Developer Instructions

### Prerequisites

- Go `1.23.x`
- Docker
- Firefox for extension testing
- `zip` available in the shell

### Start Everything

Run:

```bash
./run-local.sh
```

This will:

- package the Firefox extension into `dist/bahn-delay-overlay-firefox.zip`
- build and start the backend container on `http://localhost:8080`
- build and start the landing page container on `http://localhost:3000/landing-page/`

### Verify Locally

Health check:

```bash
curl -fsS http://localhost:8080/health
```

Mock estimate request:

```bash
curl -fsS -X POST http://localhost:8080/api/v1/estimate \
  -H 'Content-Type: application/json' \
  --data '{
    "trainNumber": "ICE 709",
    "departure": "Berlin Hbf",
    "destination": "Muenchen Hbf",
    "legs": [
      { "from": "Berlin Hbf", "to": "Leipzig Hbf" },
      { "from": "Leipzig Hbf", "to": "Muenchen Hbf" }
    ]
  }'
```

Landing page:

```bash
curl -fsS http://localhost:3000/landing-page/
```

### Load the Firefox Extension

1. Open `about:debugging#/runtime/this-firefox`
2. Click `Load Temporary Add-on`
3. Select `firefox-extension/manifest.json`

The extension then attempts to detect train result blocks on `bahn.de` and call the local backend for delay estimates.

### Useful Commands

View container logs:

```bash
docker logs bahn-delay-overlay-backend
docker logs bahn-delay-overlay-landing
```

Stop local containers:

```bash
docker rm -f bahn-delay-overlay-backend
docker rm -f bahn-delay-overlay-landing
```

Rebuild just the Go backend:

```bash
cd backend
go build ./...
```

## Data Roadmap

### Current Phase

Mock-only backend:

- accept journey structure from the extension
- synthesize delay estimates with random noise
- return deterministic JSON format

### Next Phase

Integrate [piebro/deutsche-bahn-data](https://github.com/piebro/deutsche-bahn-data) as the first real data source.

Likely use cases:

- train metadata enrichment
- route / stop context
- historical or structured operational signals

### Later Phase

Weather-aware scoring:

- leave the exact provider open for now
- use weather as an additional signal, not the only source of truth

## MVP Scope

Build now:

- Go backend
- Firefox plugin
- landing page

Do not build yet:

- Chrome plugin
- Safari plugin
- real DB data ingestion
- weather pipeline
- production auth / user accounts

## Implementation Notes

- Keep the backend API small and versionable from day one.
- Keep delay estimation logic separate from HTTP handlers.
- Treat `bahn.de` DOM parsing as fragile and isolate selectors in one place.
- Make estimated delays visibly distinct from official DB times.
- Prefer a structure that can later share logic across Firefox, Chrome, and Safari.

## Suggested MVP Milestones

1. Create Go API with mock delay responses.
2. Dockerize the backend.
3. Build Firefox content script that reads `bahn.de` search results.
4. Connect the plugin to the backend and render estimated delays in-page.
5. Add a simple landing page with install/download actions.
6. Add `run-local.sh` for one-command local startup.

## Status

This repository is currently at the project-definition stage.

The first concrete build target is:

- mock Go backend
- Firefox extension integration with `bahn.de`
- static landing page

Once that is stable, real Deutsche Bahn data and weather signals can be introduced without changing the core product shape.
