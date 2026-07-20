const API_BASE = "http://127.0.0.1:8080/api/v1";
const ENDPOINTS = {
  "estimate-delay": { method: "POST", url: `${API_BASE}/estimate`, payloadKey: "journey" },
  "estimate-itinerary": { method: "POST", url: `${API_BASE}/estimate-itinerary`, payloadKey: "itinerary" },
  "history-request": { method: "GET", url: `${API_BASE}/history`, payloadKey: "query" }
};

browser.runtime.onMessage.addListener(async (message) => {
  const endpoint = message && ENDPOINTS[message.type];
  if (!endpoint) {
    return undefined;
  }

  try {
    const url = endpoint.method === "GET"
      ? `${endpoint.url}?${new URLSearchParams(message[endpoint.payloadKey] || {})}`
      : endpoint.url;
    const response = await fetch(url, {
      method: endpoint.method,
      headers: endpoint.method === "GET" ? undefined : { "Content-Type": "application/json" },
      body: endpoint.method === "GET" ? undefined : JSON.stringify(message[endpoint.payloadKey])
    });

    if (!response.ok) {
      const error = "Backend returned " + response.status;
      console.error("[bahn-delay-overlay]", error);
      return { ok: false, error };
    }

    return { ok: true, estimate: await response.json() };
  } catch (error) {
    console.error("[bahn-delay-overlay] Could not reach the local backend:", error);
    return {
      ok: false,
      error: "Could not reach the local backend: " + error.message
    };
  }
});
