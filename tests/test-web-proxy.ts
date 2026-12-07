import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { NextRequest } from "next/server";
import { proxy } from "../apps/web/src/proxy";

const TOKEN = randomBytes(32).toString("base64url");
const call = (host: string, extra: Record<string, string> = {}) =>
  proxy({ headers: new Headers({ host, ...extra }) } as NextRequest);
// NextResponse.next forwards overridden request headers under this prefix.
const forwarded = (res: Response) => res.headers.get("x-middleware-request-authorization");

test("loopback hosts get the token injected, replacing any client value", () => {
  process.env.CHATLEDGER_LOCAL_TOKEN = TOKEN;
  for (const host of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "localhost"]) {
    const res = call(host, { authorization: "Bearer client-supplied" });
    assert.equal(res.status, 200, host);
    assert.equal(forwarded(res), `Bearer ${TOKEN}`, host);
  }
});

test("non-loopback hosts are refused and never see the token", async () => {
  process.env.CHATLEDGER_LOCAL_TOKEN = TOKEN;
  for (const host of ["evil.example:3000", "localhost.evil.example", "192.168.1.5:3000", ""]) {
    const res = call(host);
    assert.equal(res.status, 403, host);
    assert.equal(forwarded(res), null, host);
    assert.ok(!(await res.text()).includes(TOKEN), host);
  }
});

test("no configured token strips Authorization instead of sending a bad one", () => {
  delete process.env.CHATLEDGER_LOCAL_TOKEN;
  const res = call("localhost:3000", { authorization: "Bearer client-supplied" });
  assert.equal(res.status, 200);
  assert.notEqual(forwarded(res), "Bearer client-supplied");
  assert.ok(!forwarded(res)?.startsWith("Bearer"));
});
