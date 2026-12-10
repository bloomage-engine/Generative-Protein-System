"use client";

/**
 * The hosted administrator surface: accounts and the signed-in identity.
 *
 * These helpers are thin JSON fetches; every authorization decision is the
 * service's (`manager` principal for account management). `fetchCurrentUser`
 * answers `null` for 401/404 so a single-user deployment (no `/api/auth/*`)
 * degrades to "no user" instead of an error.
 */
import { request } from "./projects.js";

export type AdminRole = "user" | "admin";

export interface AdminUser {
  id: string;
  email: string;
  displayName: string;
  role: AdminRole;
  disabled: boolean;
}

export interface CurrentUser {
  id: string;
  email: string;
  displayName: string;
  role: AdminRole;
}

export const DEFAULT_ADMIN_USERS_API = "/api/admin/users";
export const DEFAULT_ADMIN_USAGE_API = "/api/admin/usage";
export const DEFAULT_MODEL_PRICES_API = "/api/admin/model-prices";
export const DEFAULT_ADMIN_AUDIT_API = "/api/admin/audit";
export const DEFAULT_AUTH_ME_API = "/api/auth/me";
export const DEFAULT_AUTH_PASSWORD_API = "/api/auth/password";
export const DEFAULT_AUTH_LOGOUT_API = "/api/auth/logout";

export interface UsageUser {
  userId: string;
  email: string;
  displayName: string;
  role: AdminRole;
  disabled: boolean;
  dailyPoints: number;
  used: number;
  remaining: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

export interface UsageReport {
  day: string;
  companyUsed: number;
  companyCap: number;
  users: UsageUser[];
}

export interface ModelPrice {
  provider: string;
  model: string;
  input: number;
  output: number;
}

/** One append-only audit row (who did what, to what, when). */
export interface AuditEntry {
  id: number;
  at: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  target: string | null;
  detail: string | null;
}

async function requestQuiet(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: { accept: "application/json", ...(init?.headers ?? {}) },
  });
}

/** The signed-in account, or null (single-user / not signed in). */
export async function fetchCurrentUser(api: string = DEFAULT_AUTH_ME_API): Promise<CurrentUser | null> {
  const res = await requestQuiet(api);
  if (res.status === 401 || res.status === 404) return null;
  if (!res.ok) throw new Error(`current user request failed: ${res.status}`);
  const body = (await res.json()) as { user: CurrentUser };
  return body.user;
}

export async function fetchAdminUsers(
  api: string = DEFAULT_ADMIN_USERS_API,
): Promise<AdminUser[]> {
  const body = await request<{ users: AdminUser[] }>(api);
  return body.users;
}

export async function createAdminUser(
  api: string,
  input: { email: string; displayName: string; password: string; role: AdminRole },
): Promise<AdminUser> {
  const body = await request<{ user: AdminUser }>(api, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return body.user;
}

export async function setAdminUserDisabled(
  api: string,
  id: string,
  disabled: boolean,
): Promise<AdminUser> {
  const body = await request<{ user: AdminUser }>(
    `${api}/${encodeURIComponent(id)}/${disabled ? "disable" : "enable"}`,
    { method: "POST" },
  );
  return body.user;
}

export async function resetAdminUserPassword(
  api: string,
  id: string,
  password: string,
): Promise<void> {
  await request<{ ok: true }>(`${api}/${encodeURIComponent(id)}/reset-password`, {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export async function setAdminUserRole(
  api: string,
  id: string,
  role: AdminRole,
): Promise<AdminUser> {
  const body = await request<{ user: AdminUser }>(
    `${api}/${encodeURIComponent(id)}/role`,
    { method: "POST", body: JSON.stringify({ role }) },
  );
  return body.user;
}

/** Change the signed-in account's own password (the service rotates the token). */
export async function changePassword(
  input: { currentPassword: string; newPassword: string },
  api: string = DEFAULT_AUTH_PASSWORD_API,
): Promise<void> {
  await request<{ ok: true }>(api, { method: "POST", body: JSON.stringify(input) });
}

/** Clear the session cookie. */
export async function logout(api: string = DEFAULT_AUTH_LOGOUT_API): Promise<void> {
  await request<{ ok: true }>(api, { method: "POST" });
}

/** Today's (or a chosen day's) per-user usage and the company total. */
export async function fetchUsage(
  api: string = DEFAULT_ADMIN_USAGE_API,
  day?: string,
): Promise<UsageReport> {
  const query = day ? `?day=${encodeURIComponent(day)}` : "";
  return request<UsageReport>(`${api}${query}`);
}

/** Set a user's daily point grant (0 = company pool disabled for them). */
export async function setAllowance(
  api: string,
  userId: string,
  dailyPoints: number,
): Promise<void> {
  await request<{ ok: true }>(`${api}/${encodeURIComponent(userId)}/allowance`, {
    method: "PUT",
    body: JSON.stringify({ dailyPoints }),
  });
}

export async function fetchModelPrices(
  api: string = DEFAULT_MODEL_PRICES_API,
): Promise<ModelPrice[]> {
  const body = await request<{ prices: ModelPrice[] }>(api);
  return body.prices;
}

export async function setModelPrice(
  api: string,
  input: { provider: string; model: string; input: number; output: number },
): Promise<void> {
  await request<{ ok: true }>(api, { method: "PUT", body: JSON.stringify(input) });
}

/** The newest audit rows, with optional action/actor filters. */
export async function fetchAudit(
  api: string = DEFAULT_ADMIN_AUDIT_API,
  options: { limit?: number; offset?: number; action?: string; actorId?: string } = {},
): Promise<AuditEntry[]> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.offset !== undefined) params.set("offset", String(options.offset));
  if (options.action) params.set("action", options.action);
  if (options.actorId) params.set("actorId", options.actorId);
  const query = params.size > 0 ? `?${params.toString()}` : "";
  const body = await request<{ entries: AuditEntry[] }>(`${api}${query}`);
  return body.entries;
}
