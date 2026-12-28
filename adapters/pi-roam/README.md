# Event Center

Native Pi Roam adapter for Event Center V0.1. The server facet long-polls Event Center deliveries with a consumer API key and places each event in the target session's main conversation through `SessionControl.send` with the stable Event Center event id as the Roam request id and a plugin author. It acknowledges only after Roam accepts the input, retries ACK transport errors, and keeps unacknowledged events for offline recovery.

Configuration is read from the environment each poll: `EVENT_CENTER_URL`, `EVENT_CENTER_CONSUMER_KEY`, `EVENT_CENTER_SESSION`. Optional: `EVENT_CENTER_WAIT_SECONDS` (default 20), `EVENT_CENTER_LIMIT` (default 10), `EVENT_CENTER_POLL_INTERVAL_MS` (default 300).
