import { NextResponse } from "next/server";

import { stopLiveAvatarSession } from "@/lib/liveavatar-session";
import { billingErrorResponse, billingRequest } from "../../utils";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    const sessionId = typeof body?.session_id === "string" ? body.session_id.trim() : "";
    if (!token || !sessionId) {
      return NextResponse.json(
        { success: false, error: "Missing token or billing session." },
        { status: 400 },
      );
    }

    const result = await billingRequest({
      endpoint: "/session_end",
      payload: { token, session_id: sessionId },
    });
    if (!result.ok) return billingErrorResponse(result);

    const { provider_session_id: providerSessionId, ...wallet } = result.data;
    if (typeof providerSessionId === "string" && providerSessionId) {
      await stopLiveAvatarSession(providerSessionId, "USER_CLOSED");
    }
    return NextResponse.json(wallet);
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid session-end request." },
      { status: 400 },
    );
  }
}
