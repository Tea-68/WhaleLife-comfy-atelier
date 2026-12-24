import http from 'node:http';

/** A tiny configurable ComfyUI-compatible HTTP peer used only by tests. */
export async function createMockComfy(options = {}) {
  const state = {
    online: options.online !== false,
    requireAuth: options.requireAuth || '',
    sequence: 0,
    submitted: [],
    historyCalls: new Map(),
    delayPolls: options.delayPolls || 0,
    rejectNext: options.rejectNext || null,
    files: new Map(),
    viewFailures: options.viewFailures || 0,
    requests: [],
    outputsMode: options.outputsMode || 'auto',
    queue: options.queue || { queue_running: [], queue_pending: [] },
    queueDeletes: [],
    interrupts: [],
    withholdHistory: new Set(),
    interruptedHistory: new Set(),
    malformedQueue: false,
    devices: options.devices || [{ name: 'Mock GPU', type: 'cuda', vram_free: 8 * 1048576, vram_total: 16 * 1048576 }],
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    state.requests.push(`${req.method} ${url.pathname}`);
    if (state.requireAuth && req.headers.authorization !== `Bearer ${state.requireAuth}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    if (url.pathname === '/system_stats') {
      if (!state.online) { res.writeHead(503); return res.end('offline'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ system: { comfyui_version: '0.0.0-test', python_version: '3.13-test' }, devices: state.devices }));
    }
    if (url.pathname === '/queue') {
      if (!state.online) { res.writeHead(503); return res.end('offline'); }
      if (req.method === 'POST') {
        let raw = ''; for await (const c of req) raw += c;
        const body = raw ? JSON.parse(raw) : {};
        const ids = Array.isArray(body.delete) ? body.delete.filter((x) => typeof x === 'string') : [];
        state.queueDeletes.push(...ids);
        if (ids.length && !state.malformedQueue) {
          state.queue.queue_pending = (state.queue.queue_pending || []).filter((item) => !ids.includes(Array.isArray(item) ? item[1] : item?.prompt_id));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(state.malformedQueue ? { unexpected: true } : state.queue));
    }
    if (url.pathname === '/interrupt' && req.method === 'POST') {
      if (!state.online) { res.writeHead(503); return res.end('offline'); }
      let raw = ''; for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      state.interrupts.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}');
    }
    if (url.pathname.startsWith('/object_info/')) {
      const cls = decodeURIComponent(url.pathname.slice('/object_info/'.length));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (cls === 'ResolutionSelector') return res.end(JSON.stringify({ ResolutionSelector: { input: { required: { aspect_ratio: [['16:9 (Widescreen)', '9:16 (Portrait)', '1:1 (Square)']] } } } }));
      return res.end('{}');
    }
    if (url.pathname === '/prompt' && req.method === 'POST') {
      let raw = ''; for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      if (state.rejectNext) {
        const r = state.rejectNext; state.rejectNext = null;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: r.message || 'invalid prompt' }, node_errors: r.node_errors || {} }));
      }
      state.sequence++;
      const id = `mock-${state.sequence}`;
      state.submitted.push({ id, body });
      let outputs = {};
      if (state.outputsMode === 'auto') {
        let count = 0;
        for (const [nid, node] of Object.entries(body.prompt)) {
          if (node.class_type === 'SaveImage') {
            count++;
            const filename = `mock-${id}-${nid}-${count}.png`;
            const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(`mock-png-${id}-${count}`)]);
            state.files.set(filename, { bytes, mime: 'image/png' });
            outputs[nid] = { images: [{ filename, subfolder: '', type: 'output' }] };
          } else if (node.class_type === 'SaveVideo') {
            const filename = `mock-${id}.mp4`;
            state.files.set(filename, { bytes: Buffer.from(`mock-mp4-${id}`), mime: 'video/mp4' });
            outputs[nid] = { gifs: [{ filename, subfolder: 'video', type: 'output', format: 'video/h264-mp4' }] };
          }
        }
        // A temp preview must never be imported into the asset overview.
        outputs.preview = { images: [{ filename: 'temp-preview.png', subfolder: '', type: 'temp' }] };
      }
      state.historyCalls.set(id, 0);
      state._outputs ??= new Map(); state._outputs.set(id, outputs);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ prompt_id: id, number: state.sequence, node_errors: {} }));
    }
    if (url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length));
      if (state.withholdHistory.has(id)) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
      if (state.interruptedHistory.has(id)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ [id]: { prompt_id: id, status: { status_str: 'error', completed: false, messages: [['execution_interrupted', {}]] }, outputs: {} } }));
      }
      if (!state._outputs?.has(id)) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
      const calls = (state.historyCalls.get(id) || 0) + 1; state.historyCalls.set(id, calls);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (calls <= state.delayPolls) return res.end('{}');
      return res.end(JSON.stringify({ [id]: { prompt_id: id, status: { status_str: 'success', completed: true, messages: [] }, outputs: state._outputs.get(id) } }));
    }
    if (url.pathname === '/view') {
      const filename = url.searchParams.get('filename');
      if (state.viewFailures > 0) { state.viewFailures--; res.writeHead(502); return res.end('failed'); }
      const f = state.files.get(filename);
      if (!f) { res.writeHead(404); return res.end('missing'); }
      res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': f.bytes.length });
      return res.end(f.bytes);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  let closed = false;
  return {
    state, server, baseUrl: `http://127.0.0.1:${port}`,
    close: () => closed ? Promise.resolve() : new Promise((resolve) => { closed = true; server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
