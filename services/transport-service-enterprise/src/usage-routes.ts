/**
 * The admin quota surface: today's usage, each user's daily points, and the
 * model price list. Manager-only, like every account-management route.
 *
 * The GATEWAY is the enforcement point (admission + charge); these routes are
 * the operator's view/control: per-user daily grants, the company-wide cap, and
 * the points-per-1k-token prices the gateway's charge formula uses.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { auditAction, requestActor } from "./audit.js";
import type { IdentityStore } from "./identity.js";

export interface UsageRoutesOptions {
  identity: IdentityStore;
  /** The deployment-wide daily cap in points. */
  companyCap: number;
}

export function registerUsageRoutes(
  app: FastifyInstance,
  options: UsageRoutesOptions,
): void {
  const { identity, companyCap } = options;

  app.get("/api/admin/usage", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const day = dayOf(request.query) ?? today();
    const users = await identity.listUsers();
    const report = new Map((await identity.usageReport(day)).map((row) => [row.userId, row]));
    const rows = await Promise.all(
      users.map(async (user) => {
        const dailyPoints = await identity.dailyAllowance(user.id);
        const used = report.get(user.id)?.points ?? 0;
        return {
          userId: user.id,
          email: user.email,
          displayName: user.displayName,
          role: user.role,
          disabled: user.disabled,
          dailyPoints,
          used,
          remaining: dailyPoints - used,
          inputTokens: report.get(user.id)?.inputTokens ?? 0,
          outputTokens: report.get(user.id)?.outputTokens ?? 0,
          calls: report.get(user.id)?.calls ?? 0,
        };
      }),
    );
    return {
      day,
      companyUsed: await identity.companyPoints(day),
      companyCap,
      users: rows,
    };
  });

  app.put("/api/admin/users/:id/allowance", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const id = (request.params as { id?: string }).id ?? "";
    const body = (request.body ?? {}) as { dailyPoints?: unknown };
    const points = integer(body.dailyPoints, 0, 1_000_000_000);
    if (points === null) {
      return reply.code(400).send({ error: "dailyPoints must be a non-negative integer" });
    }
    if (!(await identity.getUserById(id))) {
      return reply.code(404).send({ error: "user not found" });
    }
    await identity.setDailyAllowance(id, points, request.principal?.id);
    await auditAction(identity, requestActor(request), "admin.allowance_changed", id, `points=${points}`);
    return { ok: true, dailyPoints: points };
  });

  app.get("/api/admin/model-prices", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    return { prices: await identity.listPrices() };
  });

  app.put("/api/admin/model-prices", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const body = (request.body ?? {}) as {
      provider?: unknown;
      model?: unknown;
      input?: unknown;
      output?: unknown;
    };
    if (typeof body.provider !== "string" || body.provider.trim() === "") {
      return reply.code(400).send({ error: "provider is required" });
    }
    if (typeof body.model !== "string" || body.model.trim() === "") {
      return reply.code(400).send({ error: "model is required" });
    }
    const input = integer(body.input, 0, 1_000_000);
    const output = integer(body.output, 0, 1_000_000);
    if (input === null || output === null) {
      return reply
        .code(400)
        .send({ error: "input and output must be non-negative points per 1k tokens" });
    }
    const provider = body.provider.trim();
    const model = body.model.trim();
    await identity.setPrice(provider, model, input, output);
    await auditAction(
      identity,
      requestActor(request),
      "admin.price_changed",
      `${provider}/${model}`,
      `input=${input} output=${output}`,
    );
    return { ok: true };
  });
}

function requireManager(request: FastifyRequest, reply: FastifyReply): boolean {
  const principal = request.principal;
  if (!principal || !principal.roles.includes("manager")) {
    void reply.code(403).send({ error: "manager principal required" });
    return false;
  }
  return true;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function dayOf(query: unknown): string | null {
  const value = (query as { day?: unknown })?.day;
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function integer(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  return value >= min && value <= max ? value : null;
}
