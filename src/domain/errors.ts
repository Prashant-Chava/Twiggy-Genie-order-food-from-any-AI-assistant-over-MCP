export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CITY_MISMATCH'
  | 'RESTAURANT_CLOSED'
  | 'DIET_VIOLATION'
  | 'ALLERGEN_VIOLATION'
  | 'CART_CONFLICT'
  | 'EMPTY_CART'
  | 'BUDGET_EXCEEDED'
  | 'CONFIRMATION_INVALID'
  | 'HIGH_VALUE_CONFIRMATION_REQUIRED'
  | 'ORDER_NOT_CANCELLABLE'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export interface StructuredError {
  code: ErrorCode;
  message: string;
  suggestion: string;
}

export class AppError extends Error {
  public readonly status: number;
  public readonly code: ErrorCode;
  public readonly suggestion: string;

  constructor(status: number, code: ErrorCode, message: string, suggestion: string) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.suggestion = suggestion;
  }

  toJSON(): StructuredError {
    return {
      code: this.code,
      message: this.message,
      suggestion: this.suggestion
    };
  }
}
