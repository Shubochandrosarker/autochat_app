import { NextResponse } from "next/server";

export function POST() {
  return NextResponse.json(
    { success: false, error: "Avatar time is managed by purchases and sessions." },
    { status: 410 },
  );
}
