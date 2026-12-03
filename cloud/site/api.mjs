// The demo service's API (cloud/demo/server.mjs), from a browser or Node:
// JSON in and out, amounts as decimal strings, and the robbery as a
// server-sent event stream read from a POST (EventSource cannot POST).

/** Splits server-sent event text into events; returns them and the unfinished rest. */
export function parseSse(text) {
  const events = [];
  const blocks = text.replace(/\r\n?/g, "\n").split("\n\n");
  const rest = blocks.pop();
  for (const block of blocks) {
    let event = "message";
    const data = [];
    for (const line of block.split("\n")) {
      if (line === "" || line.startsWith(":")) continue;
      const i = line.indexOf(":");
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (!data.length) continue;
    const text = data.join("\n");
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { text };
    }
    events.push({ event, data: parsed });
  }
  return { events, rest };
}

/** An API failure a page can say in words: `status` 0 means the service did not answer. */
export class ApiError extends Error {
  constructor(message, { status = 0, retryAfterS = null } = {}) {
    super(message);
    this.status = status;
    this.retryAfterS = retryAfterS;
  }
}

export class Api {
  constructor(base, { fetchImpl = globalThis.fetch.bind(globalThis), timeoutMs = 15_000 } = {}) {
    this.base = base;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }
  async request(method, path, body) {
    let r;
    try {
      r = await this.fetch(`${this.base}${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ApiError(`The service at ${this.base} did not answer (${e.name === "TimeoutError" ? "timed out" : e.message}).`);
    }
    let j = null;
    try {
      j = await r.json();
    } catch {
      // a proxy's HTML error page, or nothing
    }
    if (!r.ok) {
      const retry = r.headers.get("retry-after");
      throw new ApiError(j?.error ?? `The service answered ${r.status}.`, { status: r.status, retryAfterS: retry ? Number(retry) : null });
    }
    if (j === null) throw new ApiError(`The service answered ${r.status} without JSON.`, { status: r.status });
    return j;
  }
  world() {
    return this.request("GET", "/world");
  }
  state() {
    return this.request("GET", "/state");
  }
  history() {
    return this.request("GET", "/history");
  }
  trace() {
    return this.request("GET", "/trace");
  }
  faucet(owner) {
    return this.request("POST", "/faucet", { owner });
  }
  /**
   * Starts (or joins) a robbery and calls `onEvent({ event, data })` for each
   * event until the stream ends. Resolves when it ends; throws ApiError when
   * the service refuses or cannot be reached. `signal` stops listening.
   */
  async rob({ venue, key, variant }, onEvent, { signal } = {}) {
    let r;
    try {
      r = await this.fetch(`${this.base}/rob`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(variant ? { venue, key, variant } : { venue, key }),
        signal,
      });
    } catch (e) {
      if (e.name === "AbortError") return;
      throw new ApiError(`The service at ${this.base} did not answer (${e.message}).`);
    }
    if (!r.ok) {
      let j = null;
      try {
        j = await r.json();
      } catch {
        // no JSON
      }
      const retry = r.headers.get("retry-after");
      throw new ApiError(j?.error ?? `The service answered ${r.status}.`, { status: r.status, retryAfterS: retry ? Number(retry) : null });
    }
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = parseSse(buffer);
        buffer = rest;
        for (const e of events) onEvent(e);
      }
    } catch (e) {
      if (e.name === "AbortError") return;
      throw new ApiError(`The stream from the service broke off (${e.message}).`);
    }
    buffer += decoder.decode();
    const { events } = parseSse(`${buffer}\n\n`);
    for (const e of events) onEvent(e);
  }
}
