/**
 * Mint a LiveAvatar session token only after the WordPress purchase token is
 * verified, then open the server-side billing session ledger.
 */
import { NextResponse } from "next/server";

import { stopLiveAvatarSession } from "@/lib/liveavatar-session";
import { BILLING_UNAVAILABLE, billingErrorResponse, billingRequest } from "../billing/utils";

const API_BASE = (
  process.env.LIVEAVATAR_API_BASE ?? "https://api.liveavatar.com"
).replace(/\/$/, "");
const DEFAULT_AVATARS = [
  "513fd1b7-7ef9-466d-9af2-344e51eeb833",
  "e9844e6d-847e-4964-a92b-7ecd066f69df",
];

type RequestBody = {
  avatarId?: string;
  contextId?: string;
  maxSessionDuration?: number;
  language?: string;
  token?: string;
  clientSessionId?: string;
};

export async function POST(request: Request) {
  let body: RequestBody = {};
  let providerSessionIdForCleanup: string | null = null;

  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object") body = parsed as RequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const purchaseToken = typeof body.token === "string" ? body.token.trim() : "";
  if (!purchaseToken) {
    return NextResponse.json(
      { error: "Purchase token missing. Please open this page from your purchase link." },
      { status: 401 },
    );
  }

  const entitlement = await billingRequest({
    endpoint: "/verify_token",
    payload: { token: purchaseToken },
  });
  if (!entitlement.ok) return billingErrorResponse(entitlement);

  const remaining = entitlement.data.remaining_seconds;
  if (entitlement.data.expired === true || remaining === 0) {
    return NextResponse.json(
      { code: "expired_token", error: "You have no avatar time remaining. Purchase more time to continue." },
      { status: 409 },
    );
  }
  if (entitlement.data.valid !== true || typeof remaining !== "number" ||
      !Number.isSafeInteger(remaining) || remaining < 1) {
    return NextResponse.json(
      { code: "billing_unavailable", error: BILLING_UNAVAILABLE },
      { status: 503 },
    );
  }

  const apiKey = process.env.LIVEAVATAR_API_KEY?.trim();
  if (!apiKey) {
    console.warn("LiveAvatar API key is not configured");
    return NextResponse.json(
      { error: "Avatars are temporarily unavailable. Please try again shortly." },
      { status: 503 },
    );
  }

  const configuredAvatar = process.env.LIVEAVATAR_AVATAR_ID?.trim();
  const requestedAvatar = typeof body.avatarId === "string" ? body.avatarId.trim() : "";
  const avatarId = requestedAvatar || configuredAvatar || DEFAULT_AVATARS[0];
  const allowedAvatarIds = new Set(
    [configuredAvatar, ...DEFAULT_AVATARS].filter(Boolean),
  );
  if (!allowedAvatarIds.has(avatarId)) {
    return NextResponse.json({ error: "Unsupported avatar selection." }, { status: 400 });
  }

  const requestedDuration = body.maxSessionDuration;
  const duration = typeof requestedDuration === "number" && Number.isSafeInteger(requestedDuration)
    && requestedDuration > 0 ? requestedDuration : 300;
  const payload: Record<string, unknown> = {
    mode: "FULL",
    avatar_id: avatarId,
    max_session_duration: Math.min(duration, remaining, 300),
  };

  try {
    const avatarResponse = await fetch(`${API_BASE}/v1/avatars/${avatarId}`, {
      headers: { "X-API-KEY": apiKey },
      cache: "no-store",
    });
    const avatarRaw = await avatarResponse.text();
    let avatarData: {
      data?: {
        default_voice?: { id?: string | null } | null;
      } | null;
    } = {};
    try {
      avatarData = JSON.parse(avatarRaw);
    } catch {
      avatarData = {};
    }

    if (!avatarResponse.ok) {
      return NextResponse.json(
        { error: "Could not load the selected LiveAvatar." },
        { status: 502 },
      );
    }

    // LiveAvatar's current FULL-mode contract uses `avatar_persona`. The
    // former `voice_agent` field was removed from the public API and causes a
    // validation failure even when the avatar itself is valid.
    const persona: Record<string, string> = {};
    const voiceId = avatarData.data?.default_voice?.id?.trim();
    if (voiceId) persona.voice_id = voiceId;
    const contextId =
      (typeof body.contextId === "string" ? body.contextId.trim() : "") ||
      process.env.LIVEAVATAR_CONTEXT_ID?.trim() ||
      "";
    if (contextId) persona.context_id = contextId;
    const language = typeof body.language === "string" ? body.language.trim() : "";
    if (language) persona.language = language;
    payload.avatar_persona = persona;
    payload.interactivity_type = "CONVERSATIONAL";

    const tokenResponse = await fetch(`${API_BASE}/v1/sessions/token`, {
      method: "POST",
      headers: {
        "X-API-KEY": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
    const raw = await tokenResponse.text();
    let tokenData: {
      data?: { session_id?: string; session_token?: string };
    } = {};
    try {
      tokenData = JSON.parse(raw);
    } catch {
      tokenData = {};
    }

    const providerSessionId = tokenData.data?.session_id?.trim();
    const providerSessionToken = tokenData.data?.session_token?.trim();
    providerSessionIdForCleanup = providerSessionId ?? null;
    if (!tokenResponse.ok || !providerSessionId || !providerSessionToken) {
      if (providerSessionId) {
        await stopLiveAvatarSession(providerSessionId, "SERVER_ERROR");
      }
      console.warn("LiveAvatar session token request failed", { status: tokenResponse.status });
      return NextResponse.json(
        { error: "The avatar service could not start a session. Please try again shortly." },
        { status: 502 },
      );
    }

    const billingSession = await billingRequest({
      endpoint: "/session_start",
      payload: {
        token: purchaseToken,
        provider_session_id: providerSessionId,
        client_session_id:
          typeof body.clientSessionId === "string"
            ? body.clientSessionId.trim().slice(0, 64)
            : "",
      },
    });
    const billingSessionId = billingSession.data.session_id;
    if (
      !billingSession.ok ||
      typeof billingSessionId !== "string" ||
      !billingSessionId
    ) {
      if (providerSessionId) {
        await stopLiveAvatarSession(providerSessionId, "SERVER_ERROR");
      }
      if (!billingSession.ok) return billingErrorResponse(billingSession);
      return NextResponse.json(
        { code: "billing_unavailable", error: BILLING_UNAVAILABLE },
        { status: 503 },
      );
    }

    return new NextResponse(providerSessionToken, {
      status: 200,
      headers: {
        "Content-Type": "text/plain",
        "Cache-Control": "no-store",
        "X-LiveAvatar-Session-Id": providerSessionId,
        "X-ADHD-Billing-Session-Id": billingSessionId,
      },
    });
  } catch {
    if (providerSessionIdForCleanup) {
      await stopLiveAvatarSession(providerSessionIdForCleanup, "SERVER_ERROR");
    }

    return NextResponse.json(
      { error: "Failed to retrieve the LiveAvatar session token." },
      { status: 502 },
    );
  }
}

