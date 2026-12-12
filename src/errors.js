export class AppError extends Error {
  constructor(code, message, { details, httpStatus = 500, retryable = false, retryAfterMs } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
    this.httpStatus = httpStatus;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export class AuthError extends AppError {
  constructor(message = 'Authentication required', code = 'UNAUTHORIZED') {
    super(code, message, { httpStatus: 401 });
  }
}

export class PolicyError extends AppError {
  constructor(code, message, details) {
    super(code, message, { details, httpStatus: 409 });
  }
}

export class ConflictError extends AppError {
  constructor(code, message, details) {
    super(code, message, { details, httpStatus: 409, retryable: true });
  }
}

export class ValidationError extends AppError {
  constructor(message, details) {
    super('INVALID_ARGUMENT', message, { details, httpStatus: 400 });
  }
}

export class UpstreamError extends AppError {
  constructor(code, message, { httpStatus = 502, retryable = false, retryAfterMs, result, details } = {}) {
    super(code, message, { httpStatus, retryable, retryAfterMs, details });
    this.result = result;
  }
}

const CODE_PATTERNS = [
  ['RESOURCE_EXHAUSTED', /RESOURCE_EXHAUSTED|rate limit|quota|too many requests|429/i],
  ['DEADLINE_EXCEEDED', /DEADLINE_EXCEEDED|deadline exceeded|timed? ?out|504/i],
  ['FAILED_PRECONDITION', /FAILED_PRECONDITION|failed precondition|no capacity|not eligible|too many active/i],
  ['NOT_FOUND', /NOT_FOUND|not found|does not exist|stopped/i],
  ['UNAVAILABLE', /UNAVAILABLE|temporarily unavailable|connection reset|502|503/i],
  ['PERMISSION_DENIED', /PERMISSION_DENIED|permission denied|does not have permission|insufficient.*scope|403/i],
  ['UNAUTHENTICATED', /UNAUTHENTICATED|invalid authentication|invalid_token|401/i],
  ['INVALID_ARGUMENT', /INVALID_ARGUMENT|invalid argument|400/i],
];

export function classifyUpstreamMessage(message = '') {
  for (const [code, pattern] of CODE_PATTERNS) {
    if (pattern.test(message)) return code;
  }
  return 'UPSTREAM_ERROR';
}

export function isRetryableCode(code) {
  return ['RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'DEADLINE_EXCEEDED'].includes(code);
}

export function errorToToolResult(error) {
  const code = error?.code || 'INTERNAL_ERROR';
  const payload = {
    // `error` is the original field; `code` is the same value under the name
    // documented in docs/tools.md. Keeping both keeps old clients working.
    error: code,
    code,
    message: error?.message || 'Unexpected error',
  };
  if (error?.details !== undefined) payload.details = error.details;
  if (error?.retryable) payload.retryable = true;
  if (error?.retryAfterMs) payload.retry_after_ms = error.retryAfterMs;
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

export function jsonToolResult(value) {
  const payload = value === undefined ? { ok: true } : value;
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
  };
}
