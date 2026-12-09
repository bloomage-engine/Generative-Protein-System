/**
 * The hosted `PrincipalResolver`: a Bearer JWT → the account behind it.
 *
 * The service's global preHandler already calls this for every non-public
 * route, so a `null` here is the one 401 path. The account row is re-read on
 * every request: `disabled` and `token_version` are the revocation mechanism,
 * and a token minted before either changed is refused immediately.
 */
import type { Principal, PrincipalResolver, RequestContext } from "@gps/transport";
import type { IdentityStore } from "./identity.js";
import { verifyToken } from "./tokens.js";

export class JwtPrincipalResolver implements PrincipalResolver {
  constructor(
    private readonly identity: IdentityStore,
    private readonly secret: string,
  ) {}

  async resolve(request: RequestContext): Promise<Principal | null> {
    const header = request.headers["authorization"] ?? request.headers["Authorization"];
    if (!header || !header.startsWith("Bearer ")) return null;
    const claims = verifyToken(header.slice("Bearer ".length).trim(), this.secret);
    if (!claims) return null;
    const user = await this.identity.getUserById(claims.sub);
    if (!user || user.disabled) return null;
    if (user.tokenVersion !== claims.ver) return null;
    return {
      id: user.id,
      tenant: user.id,
      displayName: user.displayName,
      roles: user.role === "admin" ? ["researcher", "manager"] : ["researcher"],
      local: false,
    };
  }
}
