const API_BASE = "http://127.0.0.1:8080/api/v1";
const ENDPOINTS = {
  "estimate-delay": { url: `${API_BASE}/estimate`, payloadKey: "journey" },
  "estimate-itinerary": { url: `${API_BASE}/estimate-itinerary`, payloadKey: "itinerary" }
};

// ponytail: MV3 service workers can't use an async listener directly (its return
// value would be a Promise, not `true`), so the fetch runs in an inner async IIFE
// and the listener returns `true` itself to keep sendResponse's channel open.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const endpoint = message && ENDPOINTS[message.type];
  if (!endpoint) {
    return false;
  }

  (async () => {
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
        sendResponse({ ok: false, error });
        return;
      }

      sendResponse({ ok: true, estimate: await response.json() });
    } catch (error) {
      console.error("[bahn-delay-overlay] Could not reach the local backend:", error);
      sendResponse({
        ok: false,
        error: "Could not reach the local backend: " + error.message
      });
    }
  })();

  return true;
});
