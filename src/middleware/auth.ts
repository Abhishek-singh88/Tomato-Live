import { FastifyReply, FastifyRequest } from "fastify";
import { AuthTokenPayload, UserRole, verifyToken } from "../lib/auth.js";
import { Errors } from "../lib/errors.js";

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthTokenPayload;
  }
}

function extractToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  // Allow query token for SSE/EventSource clients that cannot set custom headers
  const query = request.query as Record<string, unknown> | undefined;
  if (query && typeof query.token === "string" && query.token.trim()) {
    return query.token.trim();
  }

  return null;
}

export async function authenticate(
  request: FastifyRequest,
  _reply: FastifyReply
): Promise<void> {
  const token = extractToken(request);
  if (!token) {
    throw Errors.unauthorized("Missing Bearer token", "MISSING_TOKEN");
  }

  try {
    request.user = verifyToken(token);
  } catch {
    throw Errors.unauthorized("Invalid or expired token", "INVALID_TOKEN");
  }
}

export function requireRoles(...roles: UserRole[]) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    await authenticate(request, _reply);
    if (!request.user || !roles.includes(request.user.role)) {
      throw Errors.forbidden(
        `Role '${request.user?.role ?? "unknown"}' is not allowed to perform this action`,
        "ROLE_FORBIDDEN"
      );
    }
  };
}
