import ky from 'ky';
import { config } from '../config.js';
import { buildApiKeyAuthHeader, getAuthHeader } from './auth.ts';
import { logApiError } from './error-logger.ts';
import { logPerfEvent } from './perf-logger.ts';
import { demoBlockedError, interceptDemoRequest, isDemoMode } from './demo-mode';
import { createCircuitBreaker, parseRetryAfterMs } from './circuit-breaker.js';
import { Local } from './storage';
import { imapSettingsFor } from '../backends/imap-account';

// Action-specific timeouts for better performance
const TIMEOUT_BY_ACTION = {
  Folders: 5000,
  FolderGet: 5000,
  FolderCreate: 5000,
  FolderUpdate: 5000,
  FolderDelete: 5000,
  Labels: 5000,
  MessageList: 10000,
  Contacts: 10000,
  ContactsCreate: 10000,
  Message: 20000,
  MessageUpdate: 15000,
  MessageDelete: 10000,
  CalendarEvents: 15000,
  Emails: 30000,
  Account: 10000,
  AccountUpdate: 15000,
  default: 30000,
};

// A message is uploaded with its attachments, so a large one takes longer to
// send on a slow connection than the default allows: give it 30 seconds more
// for each megabyte, up to 10 minutes
const SEND_TIMEOUT_PER_MB = 30_000;
const SEND_TIMEOUT_MAX = 600_000;
export const getRequestTimeout = (action, params) => {
  const timeout = TIMEOUT_BY_ACTION[action] ?? TIMEOUT_BY_ACTION.default;
  if (action !== 'Emails' || !params) return timeout;
  let size = 0;
  try {
    size = JSON.stringify(params).length;
  } catch {
    return timeout;
  }
  return Math.min(SEND_TIMEOUT_MAX, timeout + Math.floor(size / 1_048_576) * SEND_TIMEOUT_PER_MB);
};

const addJitter = (delay) => delay + Math.random() * 1000;

// ── Global 401 interception ──────────────────────────────────────────
// Track consecutive auth failures across different actions.  When the
// threshold is reached, dispatch a global event so the app can force
// re-authentication instead of silently failing on every request.
const AUTH_FAILURE_THRESHOLD = 3;
const AUTH_FAILURE_COOLDOWN_MS = 30_000; // Don't fire more than once per 30s
let _consecutiveAuthFailures = 0;
let _lastAuthFailureDispatch = 0;

function recordAuthSuccess() {
  _consecutiveAuthFailures = 0;
}

// True when a request authenticates as the active session: either it uses
// the session's own header, or a caller-bound header that is the same one.
function usesActiveCredentials(options = {}) {
  if (!options.authHeader) return true;
  return options.authHeader === getAuthHeader({ allowApiKey: true });
}

function recordAuthFailure() {
  _consecutiveAuthFailures++;
  if (
    _consecutiveAuthFailures >= AUTH_FAILURE_THRESHOLD &&
    Date.now() - _lastAuthFailureDispatch > AUTH_FAILURE_COOLDOWN_MS
  ) {
    _lastAuthFailureDispatch = Date.now();
    _consecutiveAuthFailures = 0;
    // Dispatch on next microtick so the throwing caller can finish first
    Promise.resolve().then(() => {
      window.dispatchEvent(new CustomEvent('fe:auth-expired'));
    });
  }
}

// ── Global request circuit breaker ───────────────────────────────────
// Under a degraded environment (e.g. a struggling WKWebView whose db worker
// fell back to the main thread) reads time out, the retry layer multiplies
// each into more attempts, and the backend gets hammered. After a burst of
// transient failures (timeouts / 5xx / 429) the breaker opens and we fail GETs
// fast for a short cooldown so the client stops piling on. Mutations
// (POST/PUT/DELETE) bypass it — they're low-volume and user-initiated. A
// caller that passes { bypassCircuit: true } neither waits on it nor feeds it:
// a sign-in's 429 limits that sign-in, not the signed-in account. The sync
// worker runs an independent instance of this same breaker over its own
// raw-fetch path.
const requestCircuit = createCircuitBreaker();

// Create base ky instance with default configuration
const api = ky.create({
  prefixUrl: config.apiBase,
  timeout: 30000, // 30 second timeout (default, overridden per-action)
  retry: {
    // Keep retries modest: a degraded WKWebView times every request out and
    // each retry multiplies backend load. Two retries max, idempotent methods
    // only (never re-send a POST on timeout — risk of a duplicate create), and
    // 429 is intentionally NOT here — retrying a rate-limit fights the backend;
    // the circuit breaker honors it (via Retry-After) instead.
    limit: 2,
    methods: ['get', 'head', 'put', 'delete'],
    statusCodes: [0, 408, 500, 502, 503, 504],
    backoffLimit: 5000,
    // ky waits out Retry-After (or an X-RateLimit-Reset epoch) on 503 with no
    // limit by default; a rekey or overload 503 must not hold a load for minutes.
    maxRetryAfter: 5000,
    delay: (attemptCount) => addJitter(Math.min(1000 * Math.pow(2, attemptCount - 1), 5000)),
  },
  headers: {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  },
});

export const Remote = {
  async request(action, params = {}, options = {}) {
    // Demo mode: intercept all requests with fake data
    if (isDemoMode()) {
      const demo = interceptDemoRequest(action, params, options);
      if (demo.handled) {
        // Write actions return { blocked: true } — throw so callers
        // enter their error path.  The demo toast was already shown.
        if (demo.result?.blocked) throw demoBlockedError();
        return demo.result;
      }
    }

    // The active account is on a custom IMAP server, so it has no Forward
    // Email credentials. A request that would use the active account's
    // (contacts, calendar, settings sync) has nowhere to go: fail it here,
    // before the circuit breaker or the sign-out counting can see it.
    if (
      !options.skipAuth &&
      !options.authHeader &&
      !options.apiKey &&
      this.shouldAuthorize(action) &&
      imapSettingsFor(Local.get('email'))
    ) {
      const err = new Error('This is not available for an account on a custom mail server');
      err.name = 'UnsupportedForAccountError';
      err.code = 'UNSUPPORTED_FOR_ACCOUNT';
      throw err;
    }

    const { path, method: defaultMethod } = this.getEndpoint(action);
    const method = (options.method || defaultMethod || 'GET').toLowerCase();
    const { signal } = options;

    // Circuit breaker: when tripped, fail GETs fast instead of adding to the
    // storm. Mutations and explicit { bypassCircuit } callers go through.
    const circuit = options.bypassCircuit ? null : requestCircuit;
    if (method === 'get' && circuit?.isOpen()) {
      const err = new Error('Backing off: service temporarily unavailable');
      err.status = 503;
      err.circuitOpen = true;
      throw err;
    }
    const perfLabel = options.perfLabel || action;
    const perfStart = performance?.now ? performance.now() : null;

    // Build URL path
    const urlPath = (options.pathOverride || path).replace(/^\//, ''); // Remove leading slash for ky

    // Prepare headers
    const headers = { ...options.headers };

    // Handle authorization
    if (!options.skipAuth && this.shouldAuthorize(action)) {
      if (options.authHeader) {
        // Caller-bound credentials (see getAuthHeaderForAccount). Used by
        // account-scoped loads so a request that outlives an account switch
        // keeps authenticating as the account it was started for.
        headers.Authorization = options.authHeader;
      } else if (options.apiKey) {
        headers.Authorization = buildApiKeyAuthHeader(options.apiKey);
      } else {
        headers.Authorization = getAuthHeader({ allowApiKey: false, required: true });
      }
    }

    // Prepare ky options
    const kyOptions = {
      method,
      headers,
      signal,
      timeout: options.timeout ?? getRequestTimeout(action, params),
      hooks: {
        afterResponse: [
          async (request, options, response) => {
            // Log API errors for feedback system
            if (!response.ok) {
              const contentType = response.headers.get('content-type') || '';
              const isJson = contentType.includes('application/json');
              let errorData = null;

              try {
                errorData = isJson ? await response.clone().json() : null;
              } catch (e) {
                // Failed to parse JSON
                logApiError(action, method.toUpperCase(), 0, e);
              }

              // Sanitize error message to prevent server info leakage
              const rawMessage = errorData?.message || errorData?.error || 'Request failed';
              // Strip server-specific details (stack traces, file paths, internal IPs)
              const message =
                typeof rawMessage === 'string'
                  ? rawMessage
                      .replace(
                        /\b(?:\/[\w./-]+|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|at\s+\S+)\b/g,
                        '[redacted]',
                      )
                      .slice(0, 500)
                  : 'Request failed';
              const error = new Error(message);
              // Only copy safe, known fields from error data
              if (errorData && typeof errorData === 'object') {
                const safeFields = ['code', 'description', 'param', 'type'];
                for (const field of safeFields) {
                  if (field in errorData) error[field] = errorData[field];
                }
              }
              error.status = response.status;

              logApiError(action, method.toUpperCase(), response.status, error);
            }
            return response;
          },
        ],
      },
    };

    // Handle params based on method
    if (method === 'get') {
      // Filter out empty values for GET requests
      const searchParams = {};
      Object.entries(params || {}).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '') {
          searchParams[key] = value;
        }
      });
      kyOptions.searchParams = searchParams;
    } else {
      // For POST/PUT/DELETE, send as JSON body
      kyOptions.json = params || {};
      // No caller reads more than the id back from a message update, and
      // without this the server rebuilds and parses the whole message
      // (attachments included) for every flag change, which is what made
      // "mark as read" on a large message time out.
      if (action === 'MessageUpdate') kyOptions.searchParams = { lightweight: 'true' };
    }

    try {
      const response = await api(urlPath, kyOptions);

      // Successful response — reset consecutive auth failure counter and
      // close the circuit breaker.
      recordAuthSuccess();
      circuit?.recordSuccess();

      // Allow callers to explicitly request text (e.g. raw RFC822 EML downloads)
      if (options.responseAs === 'text') {
        return await response.text();
      }
      // ...or bytes, where text would damage a message in an 8-bit charset
      if (options.responseAs === 'bytes') {
        return new Uint8Array(await response.arrayBuffer());
      }

      // ky automatically parses JSON if content-type is application/json
      // For non-JSON responses, we need to handle differently
      const contentType = response.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');

      if (isJson) {
        return await response.json();
      }

      // Fallback: return raw text for any non-JSON response rather than null
      // so callers that expected a body get something useful (e.g. message/rfc822)
      return await response.text();
    } catch (error) {
      // A message another device already deleted answers 404: callers drop
      // the stale row, and it is still in the API error log.
      if (error?.response?.status !== 404) console.error(`Remote.${action} failed:`, error);

      // ky throws HTTPError for non-2xx responses
      // For network errors, error.name will be 'TypeError'
      if (error.name === 'HTTPError') {
        // HTTP error - already logged in afterResponse hook
        const err = new Error(error.message);
        err.status = error.response.status;
        err.isAuthError = error.response.status === 401 || error.response.status === 403;

        // Track consecutive auth failures for global interception. Only a
        // failure with the active session's credentials says the session
        // expired; one with another account's or a domain catch-all password
        // (send-as) must not sign the user out.
        if (err.isAuthError && usesActiveCredentials(options)) {
          recordAuthFailure();
        }

        // Feed the circuit breaker: 429 (honor Retry-After) and 5xx mean the
        // backend is rate-limiting or struggling — back off rather than pile on.
        // Any other status (4xx incl. 404) proves the backend is alive — close it.
        if (err.status === 429) {
          circuit?.recordFailure(parseRetryAfterMs(error.response?.headers));
        } else if (err.status >= 500) {
          circuit?.recordFailure();
        } else {
          circuit?.recordSuccess();
        }

        // Try to get error details from response
        try {
          const errorData = await error.response.json();
          if (errorData && typeof errorData === 'object') {
            Object.assign(err, errorData);
            err.message = errorData.message || errorData.error || error.message;
          }
        } catch (e) {
          // Couldn't parse JSON, use original error
          logApiError(action, method.toUpperCase(), 0, e);
        }

        throw err;
      } else if (error.name === 'TimeoutError') {
        // Timeout error — counts toward the circuit breaker (a degraded env
        // times everything out; backing off is what protects the backend).
        circuit?.recordFailure();
        const err = new Error('Request timeout');
        err.status = 408;
        // Distinguishes "we gave up waiting" (the server may still have acted
        // on the request) from an HTTP 408 the server actually returned.
        err.isClientTimeout = true;
        logApiError(action, method.toUpperCase(), 408, err);
        throw err;
      } else {
        // Network error or other error (no status code)
        circuit?.recordFailure();
        logApiError(action, method.toUpperCase(), 0, error);
        throw error;
      }
    } finally {
      if (perfStart && typeof performance !== 'undefined' && performance.now) {
        const duration = performance.now() - perfStart;
        logPerfEvent('api.request', {
          action,
          method: method.toUpperCase(),
          path: options.pathOverride || path,
          duration,
          label: perfLabel,
        });
      }
    }
  },

  getEndpoint(action) {
    const endpoints = {
      Folders: { path: '/v1/folders', method: 'GET' },
      FolderCreate: { path: '/v1/folders', method: 'POST' },
      FolderGet: { path: '/v1/folders/:id', method: 'GET' },
      FolderUpdate: { path: '/v1/folders/:id', method: 'PUT' },
      FolderDelete: { path: '/v1/folders/:id', method: 'DELETE' },
      MessageList: { path: '/v1/messages', method: 'GET' },
      Message: { path: '/v1/messages', method: 'GET' },
      MessageUpdate: { path: '/v1/messages', method: 'PUT' },
      MessageDelete: { path: '/v1/messages', method: 'DELETE' },
      Contacts: { path: '/v1/contacts', method: 'GET' },
      ContactsCreate: { path: '/v1/contacts', method: 'POST' },
      ContactsUpdate: { path: '/v1/contacts', method: 'PUT' },
      ContactsDelete: { path: '/v1/contacts', method: 'DELETE' },
      Calendars: { path: '/v1/calendars', method: 'GET' },
      Calendar: { path: '/v1/calendars/:id', method: 'GET' },
      CalendarCreate: { path: '/v1/calendars', method: 'POST' },
      CalendarUpdate: { path: '/v1/calendars/:id', method: 'PUT' },
      CalendarDelete: { path: '/v1/calendars/:id', method: 'DELETE' },
      CalendarEvents: { path: '/v1/calendar-events', method: 'GET' },
      CalendarEventCreate: { path: '/v1/calendar-events', method: 'POST' },
      CalendarEventUpdate: { path: '/v1/calendar-events', method: 'PUT' },
      CalendarEventDelete: { path: '/v1/calendar-events', method: 'DELETE' },
      Labels: { path: '/v1/labels', method: 'GET' },
      LabelsCreate: { path: '/v1/labels', method: 'POST' },
      LabelsUpdate: { path: '/v1/labels', method: 'PUT' },
      Emails: { path: '/v1/emails', method: 'POST' },
      EmailStatus: { path: '/v1/emails/:id', method: 'GET' },
      EmailCancel: { path: '/v1/emails/:id', method: 'DELETE' },
      Account: { path: '/v1/account', method: 'GET' },
      AccountUpdate: { path: '/v1/account', method: 'PUT' },
      // Sieve scripts back the Filters UI. The /v1/sieve-scripts routes take
      // alias auth (the same credentials as messages/folders) and derive the
      // domain and alias from it, so no ids go in the path.
      SieveScripts: { path: '/v1/sieve-scripts', method: 'GET' },
      SieveScriptCreate: { path: '/v1/sieve-scripts', method: 'POST' },
      SieveScript: { path: '/v1/sieve-scripts/:id', method: 'GET' },
      SieveScriptUpdate: { path: '/v1/sieve-scripts/:id', method: 'PUT' },
      SieveScriptDelete: { path: '/v1/sieve-scripts/:id', method: 'DELETE' },
      SieveScriptActivate: { path: '/v1/sieve-scripts/:id/activate', method: 'POST' },
    };

    const entry = endpoints[action];
    if (entry) return entry;
    return { path: `/v1/${String(action || '').toLowerCase()}`, method: 'GET' };
  },

  shouldAuthorize(action) {
    if (!action) return true;
    return action !== 'Login';
  },
};
