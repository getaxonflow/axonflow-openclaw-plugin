/**
 * The plugin's one network primitive: a request whose deadline covers the
 * whole exchange, including the response body.
 *
 * `fetchBuffered` never follows a redirect, arms an abort deadline before the
 * request and clears it
 * only after the body has been read to the end (or the read has failed), so
 * `timeoutMs` bounds the complete operation. The body is read as a stream
 * under a byte limit and is cancelled on timeout, on oversize and on any
 * other failure. What callers receive is a `BufferedResponse`: status,
 * headers and the complete body text. Nothing a caller does with it can
 * wait on the network.
 */

import { assertTransportAllowed } from "./transport.js";

/**
 * Largest response body the client will read, in bytes. A governance answer
 * is a few kilobytes; the list and search endpoints are paged. Anything
 * larger is refused while it streams, so a peer cannot make the plugin
 * buffer an unbounded body.
 */
export const MAX_RESPONSE_BODY_BYTES = 4 * 1024 * 1024;

/** Thrown when a response body is larger than `MAX_RESPONSE_BODY_BYTES`. */
export class AxonFlowResponseTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`AxonFlow response body exceeds the ${limitBytes}-byte limit; the response was discarded`);
    this.name = "AxonFlowResponseTooLargeError";
  }
}

/**
 * Thrown when the peer answers with a redirect. Redirects are never
 * followed: `fetch` would re-send the request, with its custom headers (the
 * per-user token, the tenant identity) and its body, to whatever origin the
 * `Location` header names. The configured endpoint is the only origin this
 * plugin talks to.
 */
export class AxonFlowRedirectRefusedError extends Error {
  readonly status: number;
  // The Location value is deliberately not part of the message: it is text
  // the peer chose, and nothing the peer writes belongs in what this plugin
  // prints or decides on.
  constructor(status: number) {
    super(
      `AxonFlow endpoint answered with a redirect (HTTP ${status || "3xx"}); ` +
        "redirects are not followed. Configure the endpoint with its final URL.",
    );
    this.name = "AxonFlowRedirectRefusedError";
    this.status = status;
  }
}

/**
 * Thrown by `BufferedResponse.parsedJson()` when the body is not JSON. It
 * carries the response's real HTTP status and none of the body: a parser's
 * own error message quotes the text it choked on, which is text the peer
 * chose.
 */
export class AxonFlowMalformedResponseError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`AxonFlow answered HTTP ${status} with a body that is not valid JSON`);
    this.name = "AxonFlowMalformedResponseError";
    this.status = status;
  }
}

/**
 * A response whose body has ALREADY been read, in full, inside the request
 * deadline. `fetchBuffered` is the only producer. Nothing
 * here touches the network: `bodyText` is the complete body and
 * `parsedJson()` parses that text, so no caller can wait on a body after the
 * deadline has passed.
 */
export class BufferedResponse {
  constructor(
    readonly status: number,
    readonly statusText: string,
    private readonly reportedOk: boolean | undefined,
    readonly headers: { get(name: string): string | null } | undefined,
    readonly bodyText: string,
    private readonly preParsed?: { value?: unknown; error?: unknown },
  ) {}

  get ok(): boolean {
    return this.reportedOk ?? (this.status >= 200 && this.status < 300);
  }

  /**
   * The body parsed as JSON. Throws `AxonFlowMalformedResponseError` when the
   * body is not JSON, including a body the peer truncated.
   */
  parsedJson(): unknown {
    if (this.preParsed) {
      if ("error" in this.preParsed) throw new AxonFlowMalformedResponseError(this.status);
      return this.preParsed.value;
    }
    try {
      return JSON.parse(this.bodyText);
    } catch {
      throw new AxonFlowMalformedResponseError(this.status);
    }
  }
}

function abortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Read a response body to the end, under the caller's abort signal and a
 * byte limit. The body is cancelled when the signal aborts, when the limit is
 * exceeded, and when the read fails.
 *
 * Three body shapes are read, in this order: a byte stream (every real
 * `fetch` response), then `text()`, then `json()`. The last two exist for
 * response objects that carry no stream; they are raced against the same
 * signal, so they are bounded by the same deadline.
 */
async function readBoundedBody(
  response: Response,
  signal: AbortSignal,
  timeoutMs: number,
  limitBytes: number,
): Promise<{ text: string; preParsed?: { value?: unknown; error?: unknown } }> {
  const timedOut = (): Error =>
    abortError(`AxonFlow request timed out after ${timeoutMs}ms while reading the response body`);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(timedOut());
      return;
    }
    onAbort = () => reject(timedOut());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // The race below settles on whichever side finishes first; the loser must
  // not surface as an unhandled rejection.
  aborted.catch(() => undefined);

  const declared = Number(response.headers?.get?.("content-length"));
  const stream = response.body as ReadableStream<Uint8Array> | null | undefined;
  const reader = stream && typeof stream.getReader === "function" ? stream.getReader() : undefined;
  const cancel = (): void => {
    if (reader) {
      void reader.cancel().catch(() => undefined);
    } else if (stream && typeof stream.cancel === "function") {
      void stream.cancel().catch(() => undefined);
    }
  };

  try {
    if (Number.isFinite(declared) && declared > limitBytes) {
      throw new AxonFlowResponseTooLargeError(limitBytes);
    }
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > limitBytes) throw new AxonFlowResponseTooLargeError(limitBytes);
          chunks.push(value);
        }
      }
      const all = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { text: new TextDecoder().decode(all) };
    }
    if (typeof response.text === "function") {
      const text = await Promise.race([response.text(), aborted]);
      const str = typeof text === "string" ? text : "";
      if (Buffer.byteLength(str, "utf8") > limitBytes) {
        throw new AxonFlowResponseTooLargeError(limitBytes);
      }
      return { text: str };
    }
    if (typeof response.json === "function") {
      try {
        const value: unknown = await Promise.race([response.json(), aborted]);
        return { text: "", preParsed: { value } };
      } catch (error) {
        if (signal.aborted) throw error;
        // Not JSON. Surface it where the caller asks for the parsed body.
        return { text: "", preParsed: { error } };
      }
    }
    return { text: "" };
  } catch (err) {
    cancel();
    throw err;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export interface FetchBufferedOptions {
  /** Deadline for the whole exchange, body included, in milliseconds. */
  timeoutMs: number;
  /** Largest body to read, in bytes. Defaults to `MAX_RESPONSE_BODY_BYTES`. */
  maxBodyBytes?: number;
  /** Called with the status as soon as the headers arrive, before the body is read. */
  onStatus?: (status: number) => void;
  /**
   * Allow plain http:// to a host that is not this machine. Set only from the
   * plugin config key `allowInsecureHttpEndpoint`. See transport.ts.
   */
  allowInsecureHttp?: boolean;
}

/**
 * Send a request and read its response to the end, all inside one deadline.
 *
 * - The deadline is armed before the request and is cleared only in the
 *   `finally` that follows the body read.
 * - A peer that sends headers and then stalls, or streams without end, is
 *   cut off at the deadline and the body is cancelled.
 * - A body larger than the limit is refused while it streams.
 * - The URL must pass the transport rule (transport.ts): https, or http to
 *   this machine, and no credentials in the URL. Otherwise the call rejects
 *   with `AxonFlowInsecureTransportError` and no request is made.
 * - A redirect is refused, not followed (`AxonFlowRedirectRefusedError`):
 *   the request, its headers and its body never go to a second origin.
 * - A 2xx answer whose body cannot be read to the end rejects. For an error
 *   status the status line already is the answer (a 401 must stay a 401), so
 *   the caller gets it with an empty body, still no later than the deadline.
 */
export async function fetchBuffered(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit | undefined,
  options: FetchBufferedOptions,
): Promise<BufferedResponse> {
  // The transport rule runs before anything else: a refused URL never
  // reaches `fetch`, so no connection is opened and nothing is sent.
  assertTransportAllowed(url, { allowInsecureHttp: options.allowInsecureHttp });
  const limitBytes = options.maxBodyBytes ?? MAX_RESPONSE_BODY_BYTES;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const response = await fetchImpl(url, {
      ...init,
      // Never follow a redirect. "manual" hands the 3xx back so the refusal
      // can say what happened; nothing is sent to the Location it names.
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel?.().catch(() => undefined);
      throw new AxonFlowRedirectRefusedError(response.status);
    }
    options.onStatus?.(response.status);
    let body: Awaited<ReturnType<typeof readBoundedBody>>;
    try {
      body = await readBoundedBody(response, controller.signal, options.timeoutMs, limitBytes);
    } catch (err) {
      if (!(typeof response.status === "number" && response.status >= 400)) throw err;
      body = { text: "" };
    }
    return new BufferedResponse(
      response.status,
      response.statusText,
      typeof response.ok === "boolean" ? response.ok : undefined,
      response.headers,
      body.text,
      body.preParsed,
    );
  } catch (err) {
    // Timeout, oversize body, or any other failure: stop the transfer.
    controller.abort();
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}
