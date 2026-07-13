const API_URL = "http://127.0.0.1:8080/api/v1/estimate";

browser.runtime.onMessage.addListener(async (message) => {
  if (!message || message.type !== "estimate-delay") {
    return undefined;
  }

  try {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(message.journey)
    });

    if (!response.ok) {
      return { ok: false, error: "Backend returned " + response.status };
    }

    return { ok: true, estimate: await response.json() };
  } catch (error) {
    return {
      ok: false,
      error: "Could not reach the local backend: " + error.message
    };
  }
});
