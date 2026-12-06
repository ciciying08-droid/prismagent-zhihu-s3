export type HttpStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 504

export interface ApiErrorBody {
  code: string
  message: string
  details?: Record<string, unknown>
}

export class ApiError extends Error {
  readonly status: HttpStatus
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: HttpStatus, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function apiErrorFrom(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  return new ApiError(500, 'INTERNAL_ERROR', '服务器内部错误。')
}

export function errorBody(error: ApiError): ApiErrorBody {
  return { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
}
