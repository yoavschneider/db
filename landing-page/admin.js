const urlInput = document.querySelector("#service-url");
const elements = {
  accuracy: document.querySelector("#accuracy-metrics"),
  trainingMetrics: document.querySelector("#training-metrics"),
  trainingProgress: document.querySelector("#training-progress"),
  trainingLog: document.querySelector("#training-log"),
  trainButton: document.querySelector("#train-button"),
  fetchDays: document.querySelector("#fetch-days"),
  fetchProgress: document.querySelector("#fetch-progress"),
  fetchLog: document.querySelector("#fetch-log"),
  fetchButton: document.querySelector("#fetch-button"),
  callsTable: document.querySelector("#calls-table"),
  riskLinesDelayTable: document.querySelector("#risk-lines-delay-table"),
  riskLinesCancelTable: document.querySelector("#risk-lines-cancel-table"),
  pollerStatus: document.querySelector("#poller-status"),
  pollerDot: document.querySelector("#poller-dot"),
  eventsStatus: document.querySelector("#events-status"),
  eventsTable: document.querySelector("#events-table")
};

urlInput.value = localStorage.getItem("modelServiceUrl") || urlInput.value;

document.querySelector("#save-url").addEventListener("click", () => {
  localStorage.setItem("modelServiceUrl", urlInput.value);
  refreshAll();
});

elements.trainButton.addEventListener("click", async () => {
  await startJob({
    button: elements.trainButton,
    startPath: "/train",
    startBody: "{}",
    statusPath: "/train/status",
    progressEl: elements.trainingProgress,
    logEl: elements.trainingLog,
    onSettled: refreshAccuracy
  });
});

elements.fetchButton.addEventListener("click", async () => {
  const sinceDays = Number(elements.fetchDays.value) || 90;
  await startJob({
    button: elements.fetchButton,
    startPath: "/data/fetch",
    startBody: JSON.stringify({ sinceDays }),
    statusPath: "/data/status",
    progressEl: elements.fetchProgress,
    logEl: elements.fetchLog
  });
});

function baseUrl() {
  return urlInput.value.replace(/\/$/, "");
}

async function fetchJSON(path, options) {
  const response = await fetch(`${baseUrl()}${path}`, options);
  const body = await response.json().catch(() => null);
  if (!response.ok && response.status !== 409) {
    throw new Error(body?.detail || body?.error || `${path} failed: ${response.status}`);
  }
  return body;
}

async function refreshCalls() {
  try {
    const { calls } = await fetchJSON("/calls?limit=100");
    elements.callsTable.innerHTML = calls
      .map((call) => {
        const avgDelay = call.legs?.length
          ? Math.round(call.legs.reduce((sum, leg) => sum + leg.delayMinutes, 0) / call.legs.length)
          : "--";
        const avgCancel = call.legs?.length
          ? Math.round((call.legs.reduce((sum, leg) => sum + leg.cancellationProbability, 0) / call.legs.length) * 100)
          : "--";
        return `<tr>
          <td>${formatDate(call.predictedAt)}</td>
          <td>${escapeHTML(call.trainNumber)}</td>
          <td>${formatDate(call.departureTime)}</td>
          <td>${call.legs?.length || 0}</td>
          <td>${avgDelay}</td>
          <td>${avgCancel}%</td>
        </tr>`;
      })
      .join("");
  } catch (error) {
    elements.callsTable.innerHTML = `<tr><td colspan="6" class="error">${escapeHTML(error.message)}</td></tr>`;
  }
}

function renderRiskLinesTable(tableEl, lines, computing) {
  tableEl.innerHTML = lines.length
    ? lines
        .map(
          (line) => `<tr>
            <td>${escapeHTML(line.route)}</td>
            <td>${line.events}</td>
            <td>${line.avgDelayMin ?? "--"}</td>
            <td>${line.cancelRate != null ? Math.round(line.cancelRate * 100) : "--"}%</td>
          </tr>`
        )
        .join("")
    : `<tr><td colspan="4">${computing ? "Computing from full history, this takes a few minutes. Reload to check." : "No historical data yet."}</td></tr>`;
}

async function refreshRiskLines() {
  try {
    const { lines, computing } = await fetchJSON("/risk/lines?limit=10&sort_by=delay");
    renderRiskLinesTable(elements.riskLinesDelayTable, lines, computing);
  } catch (error) {
    elements.riskLinesDelayTable.innerHTML = `<tr><td colspan="4" class="error">${escapeHTML(error.message)}</td></tr>`;
  }
  try {
    const { lines, computing } = await fetchJSON("/risk/lines?limit=10&sort_by=cancel");
    renderRiskLinesTable(elements.riskLinesCancelTable, lines, computing);
  } catch (error) {
    elements.riskLinesCancelTable.innerHTML = `<tr><td colspan="4" class="error">${escapeHTML(error.message)}</td></tr>`;
  }
}

async function refreshAccuracy() {
  try {
    const accuracy = await fetchJSON("/accuracy");
    elements.accuracy.innerHTML = `
      <div><span>Calls logged</span><strong>${accuracy.totalCalls}</strong></div>
      <div><span>Legs matched to actuals</span><strong>${accuracy.matchedLegs}</strong></div>
      <div><span>Delay MAE</span><strong>${accuracy.delayMaeMin ?? "--"} min</strong></div>
      <div><span>Cancellation accuracy</span><strong>${accuracy.cancellationAccuracy != null ? Math.round(accuracy.cancellationAccuracy * 100) + "%" : "--"}</strong></div>
    `;
  } catch (error) {
    elements.accuracy.innerHTML = `<span class="error">${escapeHTML(error.message)}</span>`;
  }
}

// Generic runner for a background job that exposes {state, progress, logs, error}
// at statusPath, started via a POST to startPath. Used for both /train and /data/fetch.
async function startJob({ button, startPath, startBody, statusPath, progressEl, logEl, onSettled }) {
  button.disabled = true;
  logEl.innerHTML = "";
  try {
    await fetchJSON(startPath, { method: "POST", headers: { "Content-Type": "application/json" }, body: startBody });
    await pollJob({ button, statusPath, progressEl, logEl, onSettled });
  } catch (error) {
    renderLog(logEl, [{ time: new Date().toISOString(), message: error.message }]);
    button.disabled = false;
  }
}

async function pollJob({ button, statusPath, progressEl, logEl, onSettled }) {
  try {
    const status = await fetchJSON(statusPath);
    progressEl.value = status.progress || 0;
    renderLog(logEl, status.logs || []);
    if (status.state === "running") {
      setTimeout(() => pollJob({ button, statusPath, progressEl, logEl, onSettled }), 3000);
    } else {
      button.disabled = false;
      if (status.state === "error") {
        renderLog(logEl, [...(status.logs || []), { time: new Date().toISOString(), message: `error: ${status.error}` }]);
      }
      onSettled?.();
      if (statusPath === "/train/status") {
        renderTrainingMetrics(status);
      }
    }
  } catch (error) {
    renderLog(logEl, [{ time: new Date().toISOString(), message: error.message }]);
    button.disabled = false;
  }
}

function renderLog(logEl, logs) {
  logEl.innerHTML = logs
    .map((entry) => `<div><time>${formatDate(entry.time)}</time>${escapeHTML(entry.message)}</div>`)
    .join("");
  logEl.scrollTop = logEl.scrollHeight;
}

async function pollTrainingStatus() {
  const status = await fetchJSON("/train/status");
  elements.trainingProgress.value = status.progress || 0;
  renderLog(elements.trainingLog, status.logs || []);
  renderTrainingMetrics(status);
  if (status.state === "running") {
    elements.trainButton.disabled = true;
    setTimeout(pollTrainingStatus, 3000);
  }
}

// Mirrors pollTrainingStatus - shows/resumes a fetch job that's already running
// (e.g. started before a page reload) instead of leaving the log blank until the
// button is clicked again.
async function pollFetchStatus() {
  const status = await fetchJSON("/data/status");
  elements.fetchProgress.value = status.progress || 0;
  renderLog(elements.fetchLog, status.logs || []);
  if (status.state === "running") {
    elements.fetchButton.disabled = true;
    setTimeout(pollFetchStatus, 3000);
  }
}

function renderTrainingMetrics(status) {
  const metrics = status.lastMetrics;
  elements.trainingMetrics.innerHTML = `
    <div><span>Last trained</span><strong>${status.lastTrainedAt ? formatDate(status.lastTrainedAt) : "never"}</strong></div>
    <div><span>Delay MAE (validation)</span><strong>${metrics?.delay_minutes?.mae_min ?? "--"} min <small>(mean abs delay: ${metrics?.delay_minutes?.mean_abs_delay_min ?? "--"} min)</small></strong></div>
    <div><span>Cancellation brier</span><strong>${metrics?.cancellation?.brier_score ?? "--"}</strong></div>
    <div><span>Train rows</span><strong>${metrics?.train_rows ?? "--"}</strong></div>
  `;
}

function formatDate(value) {
  if (!value) return "--";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function escapeHTML(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function refreshPollerStatus() {
  try {
    const status = await fetchJSON("/poller/status");
    const dotClass = status.state === "ok" ? "ok" : status.state === "never_run" ? "" : "warn";
    elements.pollerDot.className = `status-dot ${dotClass}`;
    if (status.state === "never_run") {
      elements.pollerStatus.innerHTML = `<span>Never run yet (check DB_CLIENT_ID / DB_API_KEY are set).</span>`;
    } else if (status.state === "unknown") {
      elements.pollerStatus.innerHTML = `<span class="error">${escapeHTML(status.error)}</span>`;
    } else {
      elements.pollerStatus.innerHTML = `
        <div><span>State</span><strong>${escapeHTML(status.state)}</strong></div>
        <div><span>Last run</span><strong>${formatDate(status.lastRunAt)}</strong></div>
        <div><span>Stations</span><strong>${status.stationCount ?? "--"}</strong></div>
        ${status.errors?.length ? `<div><span>Errors</span><strong class="error">${status.errors.length}</strong></div>` : ""}
      `;
    }
  } catch (error) {
    elements.pollerDot.className = "status-dot warn";
    elements.pollerStatus.innerHTML = `<span class="error">${escapeHTML(error.message)}</span>`;
  } finally {
    setTimeout(refreshPollerStatus, 30000);
  }
}

async function refreshEventsStatus() {
  try {
    const status = await fetchJSON("/train-stop-events/status");
    if (status.state === "unknown") {
      elements.eventsStatus.innerHTML = `<span class="error">${escapeHTML(status.error)}</span>`;
      elements.eventsTable.innerHTML = "";
      return;
    }
    elements.eventsStatus.innerHTML = `
      <div><span>Count</span><strong>${status.count ?? "--"}</strong></div>
      <div><span>Data range</span><strong>${formatDate(status.firstUpdatedAt)} &ndash; ${formatDate(status.lastUpdatedAt)}</strong></div>
    `;
    elements.eventsTable.innerHTML = status.latest?.length
      ? status.latest
          .map(
            (e) => `<tr>
              <td>${escapeHTML(e.train_number ?? "--")}</td>
              <td>${escapeHTML(e.station_name ?? e.station_id ?? "--")}</td>
              <td>${formatDate(e.planned_arrival_time)}</td>
              <td>${formatDate(e.actual_arrival_time)}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="4">No events yet.</td></tr>`;
  } catch (error) {
    elements.eventsStatus.innerHTML = `<span class="error">${escapeHTML(error.message)}</span>`;
  } finally {
    setTimeout(refreshEventsStatus, 30000);
  }
}

function refreshAll() {
  refreshCalls();
  refreshRiskLines();
  refreshAccuracy();
  pollTrainingStatus();
  pollFetchStatus();
  refreshPollerStatus();
  refreshEventsStatus();
}

refreshAll();
