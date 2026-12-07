import { Scenario } from '@/lib/data';
import { SimController, SimulatedControllerOutput } from '@/lib/simEngine';

export interface BackendHealth {
  status: string;
  engine: string;
  hasServerKey: boolean;
  keySlot: string | null;
  controllers: SimController[];
}

export interface BackendSimulationResponse {
  source: 'backend-live';
  scenarioId: string;
  totalWallMs: number;
  outputs: Partial<Record<SimController, SimulatedControllerOutput>>;
}

export function getDefaultBackendUrl(): string {
  return (process.env.NEXT_PUBLIC_API_URL ?? '').trim().replace(/\/+$/, '');
}

export function normalizeBackendUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

export async function checkBackendHealth(
  rawBaseUrl: string,
  timeoutMs = 8000,
): Promise<BackendHealth> {
  const baseUrl = normalizeBackendUrl(rawBaseUrl);
  if (!baseUrl) {
    throw new Error('No backend URL configured');
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Health check HTTP ${res.status}`);
    }
    return (await res.json()) as BackendHealth;
  } finally {
    clearTimeout(timer);
  }
}

export async function runLiveBackendSimulation(
  rawBaseUrl: string,
  scenario: Scenario,
  controllers: SimController[] = ['B1', 'B2', 'B3'],
  apiKey?: string,
  timeoutMs = 90000,
): Promise<BackendSimulationResponse> {
  const baseUrl = normalizeBackendUrl(rawBaseUrl);
  if (!baseUrl) {
    throw new Error('Backend URL is empty. Enter a Render/localhost URL or set NEXT_PUBLIC_API_URL.');
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/api/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        scenario,
        controllers,
        api_key: apiKey?.trim() || undefined,
      }),
    });

    if (!res.ok) {
      let detail = `Backend returned HTTP ${res.status}`;
      try {
        const errBody = (await res.json()) as { detail?: string };
        if (errBody?.detail) detail = errBody.detail;
      } catch {
        // Keep status-based message if response body is not JSON
      }
      throw new Error(detail);
    }

    return (await res.json()) as BackendSimulationResponse;
  } finally {
    clearTimeout(timer);
  }
}
