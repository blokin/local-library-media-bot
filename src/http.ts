/** Error whose message is safe to show: it never holds a URL, header or key. */
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

interface JsonOptions {
  service: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

/** Calls a service and returns its parsed JSON body, or undefined when it is empty. */
export async function requestJson<T>(url: URL, options: JsonOptions): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers,
    // A redirect could carry the key to another host.
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }

  let response: Response;
  let text: string;
  try {
    response = await fetch(url, init);
    text = await response.text();
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new ServiceError(`${options.service} ${timedOut ? 'took too long to answer' : 'could not be reached'}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new ServiceError(`${options.service} refused the key`, response.status);
  }
  if (!response.ok) {
    throw new ServiceError(`${options.service} answered with error ${response.status}`, response.status);
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ServiceError(`${options.service} sent an answer that was not JSON. Check the address`);
  }
}

/** Joins a path to a base address, keeping any sub-path the base has. */
export function endpoint(base: string, path: string, query: Record<string, string> = {}): URL {
  const url = new URL(base.replace(/\/+$/, '') + path);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}
