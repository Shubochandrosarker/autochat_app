import { NextResponse } from "next/server";

const BILLING_API_BASE = (
  process.env.BILLING_API_BASE ?? "https://adhdtoolsdaily.com/wp-json/adhd/v1"
).replace(/\/$/, "");
const BILLING_API_BEARER = process.env.BILLING_API_BEARER?.trim();

export const BILLING_UNAVAILABLE =
  "We couldn't check your avatar access right now. Please try again shortly.";

export type BillingResponse = {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
  code?: string;
  error?: string;
};

const CUSTOMER_ERRORS = {
  missing_token: "Open the avatar from your purchase link.",
  invalid_token: "This purchase link is invalid. Please reopen it from your account.",
  expired_token: "You have no avatar time remaining. Purchase more time to continue.",
  session_active: "An avatar session is already open. Close it before starting another.",
  invalid_session: "This session has ended. Start a new session to continue.",
  balance_edit_disabled: "Avatar time is managed by purchases and sessions.",
} as const;

function unavailable(endpoint: string, status?: number, cause?: string): BillingResponse {
  console.warn("Avatar billing unavailable", { endpoint, status, cause });
  return {
    ok: false,
    status: 503,
    data: {},
    code: "billing_unavailable",
    error: BILLING_UNAVAILABLE,
  };
}

export async function billingRequest({
  endpoint,
  payload,
}: {
  endpoint: string;
  payload: Record<string, unknown>;
}): Promise<BillingResponse> {
  if (!BILLING_API_BEARER) return unavailable(endpoint, undefined, "missing_configuration");

  try {
    const response = await fetch(`${BILLING_API_BASE}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${BILLING_API_BEARER}`,
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });

    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return unavailable(endpoint, response.status, "invalid_response");
    }
    const body = data as Record<string, unknown>;
    if (response.ok && body.success === true) {
      return { ok: true, status: response.status, data: body };
    }
    if (
      typeof body.code === "string" &&
      Object.hasOwn(CUSTOMER_ERRORS, body.code) &&
      response.status >= 400 &&
      response.status < 500
    ) {
      const code = body.code as keyof typeof CUSTOMER_ERRORS;
      return { ok: false, status: response.status, data: {}, code, error: CUSTOMER_ERRORS[code] };
    }

    const cause =
      body.code === "invalid_auth" || body.code === "rest_no_route"
        ? body.code
        : "unexpected_response";
    return unavailable(endpoint, response.status, cause);
  } catch {
    return unavailable(endpoint, undefined, "request_failed");
  }
}

export function billingErrorResponse(result: BillingResponse) {
  return NextResponse.json(
    { success: false, code: result.code, error: result.error ?? BILLING_UNAVAILABLE },
    { status: result.status },
  );
}

export async function forwardBillingRequest(args: Parameters<typeof billingRequest>[0]) {
  const result = await billingRequest(args);
  if (!result.ok) return billingErrorResponse(result);

  return NextResponse.json(result.data, { status: result.status });
}
