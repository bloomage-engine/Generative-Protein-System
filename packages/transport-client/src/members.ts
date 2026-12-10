"use client";

/**
 * The Project membership and share-link surface.
 *
 * Same-origin fetch helpers (no React) over the hosted module's routes. The
 * service enforces the role; these helpers only carry the request. A member may
 * LIST members; adding/removing/changing a role and creating/revoking a link are
 * owner-only, and the UI hides those controls unless `role === "owner"`.
 */
import { DEFAULT_PROJECTS_API, request } from "./projects.js";

export type MemberRole = "owner" | "editor" | "viewer";

export interface ProjectMember {
  userId: string;
  email: string;
  displayName: string;
  role: MemberRole;
}

export interface ShareLink {
  id: string;
  projectId: string;
  role: MemberRole;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export const DEFAULT_INVITES_API = "/api/invites";

function projectBase(api: string, projectId: string): string {
  return `${api.replace(/\/$/, "")}/${encodeURIComponent(projectId)}`;
}

export async function fetchMembers(
  api: string,
  projectId: string,
): Promise<{ members: ProjectMember[]; role: MemberRole }> {
  return request<{ members: ProjectMember[]; role: MemberRole }>(
    `${projectBase(api, projectId)}/members`,
  );
}

export async function addMember(
  api: string,
  projectId: string,
  email: string,
  role: "viewer" | "editor",
): Promise<ProjectMember> {
  const body = await request<{ member: ProjectMember }>(
    `${projectBase(api, projectId)}/members`,
    {
      method: "POST",
      body: JSON.stringify({ email, role }),
    },
  );
  return body.member;
}

export async function setMemberRole(
  api: string,
  projectId: string,
  userId: string,
  role: "viewer" | "editor",
): Promise<void> {
  await request<{ ok: true }>(
    `${projectBase(api, projectId)}/members/${encodeURIComponent(userId)}`,
    { method: "PATCH", body: JSON.stringify({ role }) },
  );
}

export async function removeMember(
  api: string,
  projectId: string,
  userId: string,
): Promise<void> {
  await request<{ ok: true }>(
    `${projectBase(api, projectId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export async function createShareLink(
  api: string,
  projectId: string,
  role: "viewer" | "editor",
): Promise<{ id: string; token: string; role: MemberRole }> {
  return request<{ id: string; token: string; role: MemberRole }>(
    `${projectBase(api, projectId)}/share-links`,
    { method: "POST", body: JSON.stringify({ role }) },
  );
}

export async function fetchShareLinks(api: string, projectId: string): Promise<ShareLink[]> {
  const body = await request<{ links: ShareLink[] }>(
    `${projectBase(api, projectId)}/share-links`,
  );
  return body.links;
}

export async function revokeShareLink(
  api: string,
  projectId: string,
  linkId: string,
): Promise<void> {
  await request<{ ok: true }>(
    `${projectBase(api, projectId)}/share-links/${encodeURIComponent(linkId)}/revoke`,
    { method: "POST" },
  );
}

/** Redeem a join link for the signed-in account (idempotent). */
export async function acceptShareLink(
  token: string,
  api: string = DEFAULT_INVITES_API,
): Promise<{ projectId: string; role: MemberRole }> {
  return request<{ projectId: string; role: MemberRole }>(`${api}/accept-link`, {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}
