import type { UserRole } from "../../lib/auth.js";

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "READY"
  | "PICKED_UP"
  | "DELIVERED"
  | "CANCELLED";

export type PaymentStatus = "PENDING" | "SUCCEEDED" | "FAILED";

export const LEGAL_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED", "CANCELLED"],
  DELIVERED: [],
  CANCELLED: [],
};

export interface TransitionContext {
  from: OrderStatus;
  to: OrderStatus;
  role: UserRole;
  paymentStatus: PaymentStatus;
  isOrderOwner: boolean;
  isAssignedRestaurant: boolean;
  isAssignedRider: boolean;
}

export interface TransitionCheckResult {
  allowed: boolean;
  code?: string;
  message?: string;
  statusCode?: number;
}

export function validateOrderTransition(
  ctx: TransitionContext
): TransitionCheckResult {
  const {
    from,
    to,
    role,
    paymentStatus,
    isOrderOwner,
    isAssignedRestaurant,
    isAssignedRider,
  } = ctx;

  if (from === to) {
    return {
      allowed: false,
      statusCode: 409,
      code: "ILLEGAL_TRANSITION",
      message: `Order is already in status '${from}'`,
    };
  }

  const nextAllowed = LEGAL_TRANSITIONS[from];
  if (!nextAllowed.includes(to)) {
    return {
      allowed: false,
      statusCode: 409,
      code: "ILLEGAL_TRANSITION",
      message: `Cannot transition order from '${from}' to '${to}'`,
    };
  }

  // Forward transitions
  if (to === "ACCEPTED") {
    if (role !== "admin" && !(role === "restaurant" && isAssignedRestaurant)) {
      return {
        allowed: false,
        statusCode: 403,
        code: "ROLE_FORBIDDEN",
        message: "Only the assigned restaurant or an admin can accept an order",
      };
    }
    if (paymentStatus !== "SUCCEEDED") {
      return {
        allowed: false,
        statusCode: 409,
        code: "PAYMENT_REQUIRED",
        message: "Order cannot be accepted until payment succeeds",
      };
    }
    return { allowed: true };
  }

  if (to === "READY") {
    if (role !== "admin" && !(role === "restaurant" && isAssignedRestaurant)) {
      return {
        allowed: false,
        statusCode: 403,
        code: "ROLE_FORBIDDEN",
        message: "Only the assigned restaurant or an admin can mark an order READY",
      };
    }
    return { allowed: true };
  }

  if (to === "PICKED_UP" || to === "DELIVERED") {
    if (role !== "admin" && !(role === "rider" && isAssignedRider)) {
      return {
        allowed: false,
        statusCode: 403,
        code: "ROLE_FORBIDDEN",
        message: `Only the assigned rider or an admin can mark an order '${to}'`,
      };
    }
    return { allowed: true };
  }

  // Cancellation rules
  if (to === "CANCELLED") {
    if (role === "admin") {
      return { allowed: true };
    }
    if (from === "PLACED" || from === "ACCEPTED") {
      if (
        (role === "customer" && isOrderOwner) ||
        (role === "restaurant" && isAssignedRestaurant)
      ) {
        return { allowed: true };
      }
      return {
        allowed: false,
        statusCode: 403,
        code: "ROLE_FORBIDDEN",
        message: "Only the customer, assigned restaurant, or admin can cancel this order",
      };
    }
    if (from === "READY") {
      if (role === "restaurant" && isAssignedRestaurant) {
        return { allowed: true };
      }
      return {
        allowed: false,
        statusCode: 403,
        code: "ROLE_FORBIDDEN",
        message: "Once READY, only the assigned restaurant or an admin can cancel this order",
      };
    }
    // PICKED_UP -> CANCELLED is admin only
    return {
      allowed: false,
      statusCode: 403,
      code: "ROLE_FORBIDDEN",
      message: "Once PICKED_UP, only an admin can cancel this order",
    };
  }

  return { allowed: false, statusCode: 409, code: "ILLEGAL_TRANSITION", message: "Transition not allowed" };
}
