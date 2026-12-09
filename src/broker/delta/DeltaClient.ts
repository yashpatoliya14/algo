import crypto from 'node:crypto';

export class DeltaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly body: unknown,
  ) {
    super(message);
    this.name = 'DeltaApiError';
  }
}

/**
 * Delta Exchange signature:
 *   HMAC_SHA256(secret, method + timestamp + path + queryString + body)  → hex
 * queryString includes the leading "?" (or is empty). timestamp is unix seconds and must be
 * within ~5s of server time.
 */
export function signRequest(
  secret: string,
  method: string,
  timestamp: string,
  path: string,
  queryString: string,
  body: string,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(method + timestamp + path + queryString + body)
    .digest('hex');
}

export interface DeltaResponse<T> {
  result: T;
  meta?: Record<string, unknown>;
  /** Server time from the HTTP Date header (used to detect clock skew). */
  serverDate?: Date;
  latencyMs: number;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  auth?: boolean;
}

export class DeltaClient {
  constructor(
    readonly baseUrl: string,
    private readonly apiKey = '',
    private readonly apiSecret = '',
    private readonly timeoutMs = 10_000,
  ) {}

  get hasCredentials(): boolean {
    return this.apiKey !== '' && this.apiSecret !== '';
  }

  get<T>(path: string, query?: RequestOptions['query'], auth = false) {
    return this.request<T>('GET', path, { query, auth });
  }
  post<T>(path: string, body: unknown) {
    return this.request<T>('POST', path, { body, auth: true });
  }
  put<T>(path: string, body: unknown) {
    return this.request<T>('PUT', path, { body, auth: true });
  }
  delete<T>(path: string, body: unknown) {
    return this.request<T>('DELETE', path, { body, auth: true });
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<DeltaResponse<T>> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) params.append(k, String(v));
    const qs = params.toString();
    const queryString = qs ? `?${qs}` : '';
    const body = opts.body === undefined ? '' : JSON.stringify(opts.body);

    const maxAttempts = method === 'GET' ? 3 : 1; // never auto-retry order placement
    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'node-rest-client',
      };
      if (opts.auth) {
        if (!this.hasCredentials) throw new Error('DELTA_API_KEY / DELTA_API_SECRET are not set');
        const timestamp = Math.floor(Date.now() / 1000).toString();
        headers['api-key'] = this.apiKey;
        headers['timestamp'] = timestamp;
        headers['signature'] = signRequest(this.apiSecret, method, timestamp, path, queryString, body);
      }

      const started = Date.now();
      let res: Response;
      try {
        res = await fetch(this.baseUrl + path + queryString, {
          method,
          headers,
          body: body || undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 500 * attempt));
          continue;
        }
        throw new Error(`Network error calling ${method} ${path}: ${(err as Error).message}`);
      }
      const latencyMs = Date.now() - started;

      const text = await res.text();
      let json: any;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text.slice(0, 300) };
      }

      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      if (!res.ok || json.success === false) {
        const code: string | undefined = json?.error?.code ?? json?.error ?? undefined;
        const ctx = json?.error?.context ? ` ${JSON.stringify(json.error.context)}` : '';
        throw new DeltaApiError(
          `Delta ${method} ${path} failed: HTTP ${res.status} ${code ?? ''}${ctx}`.trim(),
          res.status,
          typeof code === 'string' ? code : JSON.stringify(code),
          json,
        );
      }

      const dateHeader = res.headers.get('date');
      return {
        result: json.result as T,
        meta: json.meta,
        serverDate: dateHeader ? new Date(dateHeader) : undefined,
        latencyMs,
      };
    }
  }
}
