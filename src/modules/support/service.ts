import { env } from "../../config/env.js";
import { AuthTokenPayload } from "../../lib/auth.js";
import { query } from "../../lib/db.js";
import { Errors } from "../../lib/errors.js";
import {
  classifyDelayReason,
  DelayReason,
  toolGetDispatchAttempts,
  toolGetOrderStatus,
  toolGetOrderTimeline,
  toolGetRiderLocationAndEta,
} from "./tools.js";

export interface SupportAskResponse {
  answer: string;
  order_id: string | null;
  status: string | null;
  delay_reason: DelayReason;
  tools_used: string[];
  grounded: boolean;
  facts?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_order_status",
      description: "Get the real current status and payment state of an order.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_order_timeline",
      description: "Get order status transition timestamps and durations.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_rider_location_and_eta",
      description: "Get the assigned rider's live coordinates, online state, and ETA.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_dispatch_attempts",
      description: "Get counts of pending, expired, declined, and accepted rider offers.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
      },
    },
  },
];

function formatMinutes(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  return `${mins} min`;
}

function buildDeterministicAnswer(
  question: string,
  orderId: string,
  status: string,
  paymentStatus: string,
  delayReason: DelayReason,
  etaSeconds: number | null,
  riderAssigned: boolean,
  expiredOffers: number,
  cancelReason: string | null
): string {
  const lines: string[] = [];
  lines.push(`Your order (${orderId}) is currently **${status}**.`);

  if (status === "CANCELLED") {
    lines.push(
      cancelReason
        ? `Reason recorded: ${cancelReason}.`
        : "The order has been cancelled."
    );
    return lines.join(" ");
  }

  if (status === "PLACED" && paymentStatus !== "SUCCEEDED") {
    lines.push("Payment has not succeeded yet, so the restaurant cannot accept it.");
  } else if (status === "READY" && !riderAssigned) {
    if (expiredOffers > 0) {
      lines.push(
        `We are assigning another rider after ${expiredOffers} previous offer(s) timed out.`
      );
    } else {
      lines.push("Your food is ready and we are finding the nearest available rider.");
    }
  } else if (riderAssigned && etaSeconds !== null) {
    lines.push(`A rider is assigned with an estimated arrival of ${formatMinutes(etaSeconds)} (${etaSeconds}s).`);
  }

  if (question.toLowerCase().includes("late") || delayReason !== "ON_TIME") {
    lines.push(`Delay classification for ops: ${delayReason}.`);
  }

  return lines.join(" ");
}

async function callOpenAiWithTools(
  orderId: string,
  question: string,
  toolExecutor: (name: string, args: { order_id: string }) => Promise<unknown>,
  toolsUsed: string[]
): Promise<string | null> {
  if (!env.OPENAI_API_KEY) return null;

  const messages: Array<Record<string, unknown>> = [
    {
      role: "system",
      content:
        "You are Tomato Live customer support. ONLY answer using facts returned by the provided tools. Never invent an order status, ETA, or rider location. If an order is not found, clearly state that it was not found. Keep answers concise and factual.",
    },
    {
      role: "user",
      content: `Order ID: ${orderId}\nCustomer question: ${question}`,
    },
  ];

  for (let step = 0; step < 3; step++) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.OPENAI_MODEL,
        temperature: 0,
        messages,
        tools: TOOL_DEFINITIONS,
        tool_choice: step === 0 ? "auto" : "auto",
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          role: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) return null;

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      messages.push(msg);
      for (const tc of msg.tool_calls) {
        let args = { order_id: orderId };
        try {
          const parsed = JSON.parse(tc.function.arguments) as { order_id?: string };
          if (parsed.order_id === orderId) {
            args = { order_id: orderId };
          }
        } catch {
          // Enforce authorized orderId
        }
        toolsUsed.push(tc.function.name);
        const toolResult = await toolExecutor(tc.function.name, args);
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(toolResult),
        });
      }
      continue;
    }

    if (typeof msg.content === "string" && msg.content.trim()) {
      return msg.content.trim();
    }
  }

  return null;
}

export async function askSupport(
  user: AuthTokenPayload,
  question: string,
  orderId?: string
): Promise<SupportAskResponse> {
  if (!orderId) {
    return {
      answer:
        "Please provide an order_id so I can look up its real-time status, rider location, and ETA.",
      order_id: null,
      status: null,
      delay_reason: "UNKNOWN",
      tools_used: [],
      grounded: true,
    };
  }

  // Authorize access to the order before exposing any facts or calling tools
  const authCheck = await query<{ customer_id: string }>(
    "SELECT customer_id FROM orders WHERE id = $1",
    [orderId]
  );

  if (authCheck.rowCount === 0) {
    return {
      answer: `I could not find an order with ID ${orderId}. Please check the order ID and try again.`,
      order_id: orderId,
      status: null,
      delay_reason: "UNKNOWN",
      tools_used: ["get_order_status"],
      grounded: true,
    };
  }

  if (user.role !== "admin" && authCheck.rows[0].customer_id !== user.sub) {
    throw Errors.forbidden("You can only ask support about your own orders");
  }

  // Execute read-only tools for grounded facts & ops classification
  const [order, timeline, eta, dispatch] = await Promise.all([
    toolGetOrderStatus(orderId),
    toolGetOrderTimeline(orderId),
    toolGetRiderLocationAndEta(orderId),
    toolGetDispatchAttempts(orderId),
  ]);

  const toolsUsed = [
    "get_order_status",
    "get_order_timeline",
    "get_rider_location_and_eta",
    "get_dispatch_attempts",
  ];

  const delayReason = classifyDelayReason({ order, timeline, dispatch, eta });

  // Persist delay_reason on the order for ops visibility
  await query("UPDATE orders SET delay_reason = $1 WHERE id = $2", [
    delayReason,
    orderId,
  ]).catch(() => {});

  const llmToolsUsed: string[] = [];
  const llmAnswer = await callOpenAiWithTools(
    orderId,
    question,
    async (name) => {
      if (name === "get_order_status") return order;
      if (name === "get_order_timeline") return timeline;
      if (name === "get_rider_location_and_eta") return eta;
      if (name === "get_dispatch_attempts") return dispatch;
      return { error: "unknown_tool" };
    },
    llmToolsUsed
  ).catch(() => null);

  const answer =
    llmAnswer ??
    buildDeterministicAnswer(
      question,
      orderId,
      order.status ?? "UNKNOWN",
      order.payment_status ?? "UNKNOWN",
      delayReason,
      eta.eta_seconds,
      Boolean(order.assigned_rider_id),
      dispatch.expired,
      order.cancel_reason ?? null
    );

  return {
    answer,
    order_id: orderId,
    status: order.status ?? null,
    delay_reason: delayReason,
    tools_used: llmToolsUsed.length > 0 ? llmToolsUsed : toolsUsed,
    grounded: true,
    facts: {
      order,
      timeline,
      eta,
      dispatch,
    },
  };
}
