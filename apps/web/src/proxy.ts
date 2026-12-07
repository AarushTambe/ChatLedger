import { NextResponse, type NextRequest } from "next/server";

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

// The API needs the local bearer token; the browser never sees it. Only loopback
// hosts get it, so a DNS-rebound page on port 3000 can't borrow it.
export function proxy(request: NextRequest) {
  const host = request.headers.get("host") ?? "";
  const hostname = host.replace(/:\d+$/, "");
  if (!loopbackHosts.has(hostname)) {
    return NextResponse.json({ error: "Loopback access is required." }, { status: 403 });
  }

  const headers = new Headers(request.headers);
  const token = process.env.CHATLEDGER_LOCAL_TOKEN;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  else headers.delete("Authorization");
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: "/api/:path*" };
