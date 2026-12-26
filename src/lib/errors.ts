import { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  badRequest: (message: string, details?: unknown, code = "BAD_REQUEST") =>
    new AppError(400, code, message, details),
  unauthorized: (message = "Authentication required", code = "UNAUTHORIZED") =>
    new AppError(401, code, message),
  forbidden: (message = "Insufficient permissions", code = "FORBIDDEN") =>
    new AppError(403, code, message),
  notFound: (message = "Resource not found", code = "NOT_FOUND") =>
    new AppError(404, code, message),
  conflict: (message: string, details?: unknown, code = "CONFLICT") =>
    new AppError(409, code, message, details),
  gone: (message: string, code = "GONE") => new AppError(410, code, message),
  internal: (message = "Internal server error") =>
    new AppError(500, "INTERNAL_ERROR", message),
};

export interface ErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export function formatError(
  code: string,
  message: string,
  details?: unknown
): ErrorResponse {
  const payload: ErrorResponse = {
    error: { code, message },
  };
  if (details !== undefined) {
    payload.error.details = details;
  }
  return payload;
}

export function errorHandler(
  err: FastifyError | AppError | ZodError,
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (err instanceof AppError) {
    return reply
      .status(err.statusCode)
      .send(formatError(err.code, err.message, err.details));
  }

  if (err instanceof ZodError) {
    return reply
      .status(400)
      .send(formatError("VALIDATION_ERROR", "Invalid request input", err.flatten()));
  }

  const fastifyErr = err as FastifyError;
  if (fastifyErr.validation) {
    return reply
      .status(400)
      .send(
        formatError(
          "VALIDATION_ERROR",
          "Invalid request input",
          fastifyErr.validation
        )
      );
  }

  if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
    return reply
      .status(fastifyErr.statusCode)
      .send(formatError(fastifyErr.code || "REQUEST_ERROR", fastifyErr.message));
  }

  request.log.error({ err }, "Unhandled error");
  return reply
    .status(500)
    .send(formatError("INTERNAL_ERROR", "An unexpected error occurred"));
}
