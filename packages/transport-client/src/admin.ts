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
export const DEFAULT_AUTH_ME_API = "/api/auth/me";
export const DEFAULT_AUTH_PASSWORD_API = "/api/auth/password";
export const DEFAULT_AUTH_LOGOUT_API = "/api/auth/logout";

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
