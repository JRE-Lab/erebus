import { afterEach, expect, it } from "vitest";
import { NextRequest } from "../apps/web/node_modules/next/server.js";
import { middleware } from "../apps/web/middleware.js";

const ask = (headers: Record<string, string> = {}, method = "GET") =>
  middleware(new NextRequest("http://localhost:3000/api/nodes", { method, headers }) as never).status;
const basic = (user: string, pass: string) => ({ authorization: `Basic ${btoa(`${user}:${pass}`)}` });

afterEach(() => {
  delete process.env.EREBUS_PASS;
  delete process.env.EREBUS_ALLOW_NO_AUTH;
});

it("stays shut when no password is set", () => {
  expect(ask()).toBe(503);
});

it("needs the right name and password", () => {
  process.env.EREBUS_PASS = "test-only";
  expect(ask()).toBe(401);
  expect(ask(basic("erebus", "wrong"))).toBe(401);
  expect(ask(basic("erebus", "test-only"))).toBe(200);
});

it("refuses changes sent from another site", () => {
  process.env.EREBUS_PASS = "test-only";
  expect(ask({ ...basic("erebus", "test-only"), "sec-fetch-site": "cross-site" }, "POST")).toBe(403);
});
