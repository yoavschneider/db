# API

## `GET /health`

Returns backend health status.

Example response:

```json
{
  "status": "ok"
}
```

## `POST /api/v1/estimate`

Returns synthetic delay estimates for a journey.

Request:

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

Response:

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

