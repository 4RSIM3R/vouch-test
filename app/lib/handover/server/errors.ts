/**
 * Typed failures for the handover pipeline. Every one maps to a non-2xx response, so a
 * failure can never be mistaken for a valid empty handover.
 */

import type { HandoverErrorResponse } from "../types";

export type HandoverErrorCode =
  | "MISSING_API_KEY"
  | "LLM_REQUEST_FAILED"
  | "LLM_INVALID_OUTPUT"
  | "GROUNDING_VERIFICATION_FAILED"
  | "INVALID_STATE_TRANSITION"
  | "UNSUPPORTED_FACT_IN_ITEM"
  | "SUSPECTED_PROMPT_INJECTION_SUPPRESSION"
  | "OVERLOADED"
  | "REQUEST_ABORTED"
  | "INTERNAL_ERROR"
  // Keeps autocomplete for the known codes while allowing routes to add their own.
  | (string & {});

export interface HandoverServiceErrorOptions {
  status: number;
  code: HandoverErrorCode;
  /** Returned to the client. Never put secrets or raw provider responses here. */
  details?: string[];
  retryable?: boolean;
  /** For logs only; never sent to the client. */
  cause?: unknown;
}

export class HandoverServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: string[];
  readonly retryable: boolean;
  // `declare`: Error's constructor sets this; a real field would reset it to undefined.
  declare readonly cause?: unknown;

  constructor(message: string, options: HandoverServiceErrorOptions) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = new.target.name;
    // A failure must never carry a success status, whatever the caller passed.
    this.status =
      Number.isInteger(options.status) &&
      options.status >= 400 &&
      options.status <= 599
        ? options.status
        : 500;
    this.code = options.code;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }

  toResponseBody(): HandoverErrorResponse {
    return {
      error: this.message,
      code: this.code,
      ...(this.details?.length ? { details: this.details } : {}),
    };
  }
}

type SubclassOptions = Partial<HandoverServiceErrorOptions>;

/** The service is misconfigured; retrying will not help until an operator fixes it. */
export class ConfigurationError extends HandoverServiceError {
  constructor(message: string, options: SubclassOptions = {}) {
    super(message, {
      status: 503,
      code: "MISSING_API_KEY",
      retryable: false,
      ...options,
    });
  }
}

/** The model call failed, or returned something that is not a usable handover. */
export class GenerationError extends HandoverServiceError {
  constructor(message: string, options: SubclassOptions = {}) {
    super(message, {
      status: 502,
      code: "LLM_REQUEST_FAILED",
      retryable: true,
      ...options,
    });
  }
}

/** The model returned a well-formed handover that its sources do not support. */
export class GroundingVerificationError extends HandoverServiceError {
  constructor(message: string, options: SubclassOptions = {}) {
    super(message, {
      status: 502,
      code: "GROUNDING_VERIFICATION_FAILED",
      retryable: true,
      ...options,
    });
  }
}

/** The client went away. 499 is nginx's "client closed request"; it is seen only in logs. */
export function requestAborted(cause?: unknown): HandoverServiceError {
  return new HandoverServiceError("The request was cancelled.", {
    status: 499,
    code: "REQUEST_ABORTED",
    retryable: false,
    cause,
  });
}

/** Maps anything thrown to a status and body. Unexpected errors do not leak their message. */
export function toErrorResponse(error: unknown): {
  status: number;
  body: HandoverErrorResponse;
} {
  if (error instanceof HandoverServiceError) {
    return { status: error.status, body: error.toResponseBody() };
  }
  return {
    status: 500,
    body: {
      error: "The handover could not be generated because of an internal error.",
      code: "INTERNAL_ERROR",
    },
  };
}
