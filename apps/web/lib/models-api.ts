"use client";

import type {
  RuntimeModelConfig,
  RuntimeModelDiscoveryRequest,
  RuntimeModelOption,
  RuntimeModelSelection,
  RuntimeProviderDraft,
} from "@gps/transport";

export const DEFAULT_MODELS_API = process.env.NEXT_PUBLIC_MODELS_URL ?? "/api/models";

export class ModelsRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ModelsRequestError";
  }
}

async function request<T>(input: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (init?.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(input, { ...init, headers });
  if (!response.ok) {
    let message = `model request failed: ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* a non-JSON error body keeps the status message */
    }
    throw new ModelsRequestError(response.status, message);
  }
  return (await response.json()) as T;
}

export async function fetchModelConfig(
  api: string = DEFAULT_MODELS_API,
): Promise<RuntimeModelConfig> {
  return request<RuntimeModelConfig>(api);
}

export async function saveModelProvider(
  api: string,
  draft: RuntimeProviderDraft,
): Promise<RuntimeModelConfig> {
  return request<RuntimeModelConfig>(`${api}/providers`, {
    method: "POST",
    body: JSON.stringify(draft),
  });
}

export async function removeModelProvider(
  api: string,
  provider: string,
): Promise<RuntimeModelConfig> {
  return request<RuntimeModelConfig>(`${api}/providers/${encodeURIComponent(provider)}`, {
    method: "DELETE",
  });
}

export async function selectModel(
  api: string,
  selection: RuntimeModelSelection,
): Promise<RuntimeModelConfig> {
  return request<RuntimeModelConfig>(`${api}/active`, {
    method: "PUT",
    body: JSON.stringify(selection),
  });
}

export async function discoverModels(
  api: string,
  requestBody: RuntimeModelDiscoveryRequest,
): Promise<RuntimeModelOption[]> {
  const body = await request<{ models: RuntimeModelOption[] }>(`${api}/discover`, {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
  return body.models;
}

/** Providers this user has switched to their own key. */
export async function fetchByoProviders(api: string = DEFAULT_MODELS_API): Promise<string[]> {
  const body = await request<{ providers: string[] }>(`${api}/byo`);
  return body.providers;
}

/** Store the user's own key for an approved provider and enable BYO there. */
export async function saveByoProvider(
  api: string,
  provider: string,
  apiKey: string,
): Promise<void> {
  await request<{ ok: true }>(`${api}/byo`, {
    method: "PUT",
    body: JSON.stringify({ provider, apiKey }),
  });
}

/** Switch a provider back to the company pool (the stored key is left alone). */
export async function disableByoProvider(api: string, provider: string): Promise<void> {
  await request<{ ok: true }>(`${api}/byo/${encodeURIComponent(provider)}`, {
    method: "DELETE",
  });
}
