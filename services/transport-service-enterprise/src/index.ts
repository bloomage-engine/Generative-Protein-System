/**
 * The in-repo multi-user backend, loaded through `GPS_ENTERPRISE_MODULE`.
 *
 * The service dynamically imports this package by specifier, so nothing in the
 * single-user product statically depends on it. Exports are explicit (the
 * repository's no-`export *` rule).
 */
export { createBackend, prepare } from "./backend.js";
export { createAclDirectory } from "./acl.js";
export type { AclDirectoryOptions } from "./acl.js";
export { registerAuditRoutes } from "./audit-routes.js";
export type { AuditRoutesOptions } from "./audit-routes.js";
export { registerAuthRoutes } from "./auth-routes.js";
export { registerByoRoutes } from "./byo-routes.js";
export type { ByoRoutesOptions } from "./byo-routes.js";
export { registerMemberRoutes } from "./member-routes.js";
export type { MemberRoutesOptions } from "./member-routes.js";
export { registerUsageRoutes } from "./usage-routes.js";
export type { UsageRoutesOptions } from "./usage-routes.js";
export {
  DEFAULT_DAILY_POINTS,
  IdentityConflictError,
  normalizeEmail,
  openIdentityStore,
} from "./identity.js";
export type {
  CreateUserInput,
  IdentityStore,
  IdentityStoreOptions,
  MemberRow,
  ModelPrice,
  ProjectRole,
  ShareLinkRow,
  UsageRow,
  UserRole,
  UserRow,
} from "./identity.js";
export { hashPassword, verifyPassword } from "./password.js";
export { JwtPrincipalResolver } from "./principal.js";
export { signToken, verifyToken, type IssueOptions, type TokenClaims } from "./tokens.js";
