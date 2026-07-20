const API_BASE = "http://127.0.0.1:8080/api/v1";
const ENDPOINTS = {
  "estimate-delay": { url: `${API_BASE}/estimate`, payloadKey: "journey" },
  "estimate-itinerary": { url: `${API_BASE}/estimate-itinerary`, payloadKey: "itinerary" }
};

browser.runtime.onMessage.addListener(async (message) => {
  const endpoint = message && ENDPOINTS[message.type];
  if (!endpoint) {
    return undefined;
  }

  try {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(message[endpoint.payloadKey])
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
