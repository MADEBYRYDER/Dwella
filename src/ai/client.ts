import Constants from 'expo-constants';
import {
  assistantReplySchema,
  documentExtractionSchema,
  problemTriageSchema,
  scanResultSchema,
  type AssistantReply,
  type AssistantRequestBody,
  type DocumentExtraction,
  type DocumentRequestBody,
  type ProblemRequestBody,
  type ProblemTriage,
  type ScanRequestBody,
  type ScanResult,
} from './schemas';
import { authHeaders } from '../supabase/session';
import {
  SHAPES,
  SampleUnavailableError,
  isSampleTransportReady,
  sampleJson,
  sampleTransport,
  type AiPath,
} from './sampleTransport';

/**
 * Client for the Dwella AI gateway.
 *
 * The app never holds an Anthropic API key. A key shipped inside a mobile binary is
 * a key you have published — it can be pulled out of the app bundle in minutes and
 * spent by anyone. So every model call goes through the small server in `server/`,
 * which holds the key, enforces size limits, and is the only thing that talks to
 * Anthropic.
 *
 * When no gateway is configured the app still works: scanning falls back to manual
 * entry and the assistant falls back to the deterministic record query. Those paths
 * are real features rather than error states, which is what makes the app usable
 * before a backend exists.
 */

export class GatewayNotConfiguredError extends Error {
  constructor() {
    super('No AI gateway is configured.');
    this.name = 'GatewayNotConfiguredError';
  }
}

export class GatewayRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GatewayRequestError';
    this.status = status;
  }
}

function resolveGatewayUrl(): string | undefined {
  const fromEnv = process.env.EXPO_PUBLIC_AI_GATEWAY_URL;
  if (fromEnv && fromEnv.length > 0) return fromEnv.replace(/\/$/, '');
  const extra = Constants.expoConfig?.extra as { aiGatewayUrl?: string } | undefined;
  const fromConfig = extra?.aiGatewayUrl;
  if (fromConfig && fromConfig.length > 0) return fromConfig.replace(/\/$/, '');
  return undefined;
}

export function isGatewayConfigured(): boolean {
  return resolveGatewayUrl() !== undefined;
}

/**
 * Whether identification can run at all, by either route.
 *
 * What screens should ask. `isGatewayConfigured` answers a narrower question —
 * whether there is a server — and a screen that asks it alone would tell
 * somebody the feature is unavailable while the page is perfectly able to run it.
 */
export function canIdentify(): boolean {
  return resolveGatewayUrl() !== undefined || isSampleTransportReady();
}

const REQUEST_TIMEOUT_MS = 90_000;

async function post<T>(path: string, body: unknown, parse: (raw: unknown) => T): Promise<T> {
  const base = resolveGatewayUrl();
  if (!base) throw new GatewayNotConfiguredError();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    // Every gateway call spends the operator's model credit, so the server only
    // answers signed-in callers. The session token rides along when there is one.
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      let detail = text;
      try {
        const parsed = JSON.parse(text) as { error?: string; detail?: string };
        detail = parsed.detail ?? parsed.error ?? text;
      } catch {
        // Non-JSON error body; use it as-is.
      }
      throw new GatewayRequestError(response.status, detail.slice(0, 400));
    }
    return parse(JSON.parse(text));
  } catch (error) {
    if (error instanceof GatewayRequestError || error instanceof GatewayNotConfiguredError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new GatewayRequestError(408, 'The request timed out. Large photos take longer — try fewer or smaller images.');
    }
    throw new GatewayRequestError(
      0,
      error instanceof Error ? error.message : 'Could not reach the AI gateway.',
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One AI call, by whichever route this build actually has.
 *
 * The gateway first, always: it holds the key, the account check, the size caps
 * and the rate limits, and it is what a shipped app talks to. Only when there is
 * no gateway does the in-page transport get a turn — a published artifact can
 * ask the viewer's own Claude, which is what lets somebody looking at the demo
 * scan a real water heater instead of reading that the feature needs a server.
 *
 * Both routes end at the same schema. Whatever comes back is validated before it
 * can reach the record, so a second transport is not a second way to write
 * rubbish into somebody's house history.
 */
async function call<T>(path: AiPath, body: object, parse: (raw: unknown) => T): Promise<T> {
  if (resolveGatewayUrl()) return post(path, body, parse);

  const shape = SHAPES[path as keyof typeof SHAPES];
  if (shape && (await sampleTransport())) {
    try {
      return parse(await sampleJson(path, body, shape));
    } catch (error) {
      if (error instanceof SampleUnavailableError) throw new GatewayNotConfiguredError();
      // A reply that failed its schema is not a transport failure. Saying so
      // beats a generic "could not reach the gateway" for something that
      // answered and answered badly.
      throw new GatewayRequestError(422, 'The answer came back in an unexpected shape. Try again, or add this by hand.');
    }
  }
  throw new GatewayNotConfiguredError();
}

/** Identifies equipment from photos of it, including its nameplate. */
export function identifyComponents(body: ScanRequestBody): Promise<ScanResult> {
  return call('/ai/scan', body, (raw) => scanResultSchema.parse(raw));
}

/** Pulls structured fields out of an invoice, receipt, or warranty document. */
export function extractDocument(body: DocumentRequestBody): Promise<DocumentExtraction> {
  return post('/ai/document', body, (raw) => documentExtractionSchema.parse(raw));
}

/** Triages a reported problem against this home's record. Never a definitive diagnosis. */
export function triageProblem(body: ProblemRequestBody): Promise<ProblemTriage> {
  return post('/ai/problem', body, (raw) => problemTriageSchema.parse(raw));
}

/** Answers a question grounded in the home record. */
export function askAssistant(body: AssistantRequestBody): Promise<AssistantReply> {
  return post('/ai/assistant', body, (raw) => assistantReplySchema.parse(raw));
}

export async function gatewayHealth(): Promise<{ ok: boolean; model?: string; detail?: string }> {
  const base = resolveGatewayUrl();
  if (!base) return { ok: false, detail: 'No gateway URL configured.' };
  try {
    const response = await fetch(`${base}/health`);
    if (!response.ok) return { ok: false, detail: `Gateway returned ${response.status}.` };
    const json = (await response.json()) as { ok?: boolean; model?: string };
    return { ok: json.ok === true, model: json.model };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'Unreachable.' };
  }
}
