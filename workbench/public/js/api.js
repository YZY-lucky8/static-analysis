async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getCapabilities: () => requestJson('/api/capabilities'),
  listSamples: () => requestJson('/api/samples'),
  uploadSample: async (file) => {
    const res = await fetch('/api/samples/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name)
      },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `上传失败 HTTP ${res.status}`);
    return data;
  },
  inspectSample: (samplePath) =>
    requestJson('/api/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sample_path: samplePath })
    }),
  listPresets: () => requestJson('/api/presets'),
  savePreset: (payload) =>
    requestJson('/api/presets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }),
  deletePreset: (id) =>
    requestJson(`/api/presets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listJobs: () => requestJson('/api/jobs'),
  enqueueJob: (payload) =>
    requestJson('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }),
  cancelJob: (jobId) =>
    requestJson(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),
  listRuns: () => requestJson('/api/runs'),
  getRun: (runId) => requestJson(`/api/runs/${encodeURIComponent(runId)}`),
  deleteRun: (runId) =>
    requestJson(`/api/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' }),
  getRunJsonl: (runId, kind) =>
    requestJson(`/api/runs/${encodeURIComponent(runId)}/jsonl?kind=${encodeURIComponent(kind)}`),
  shutdownServer: () => requestJson('/api/shutdown', { method: 'POST' }),
  connectEvents: (handlers = {}) => {
    const es = new EventSource('/api/events');
    for (const evName of ['connected', 'job_updated', 'progress', 'job_finished']) {
      es.addEventListener(evName, (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (typeof handlers[evName] === 'function') handlers[evName](parsed);
        } catch (_) {}
      });
    }
    return es;
  }
};
