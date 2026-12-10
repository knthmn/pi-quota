import { expect, test } from "vite-plus/test";

import { parseRetryAfter } from "./errors.ts";

test("parses retry-after seconds and dates", () => {
  expect(parseRetryAfter("120")).toBe(120_000);
  expect(
    parseRetryAfter(
      "Thu, 10 Dec 2026 00:01:00 GMT",
      Date.parse("2026-12-10T00:00:00Z"),
    ),
  ).toBe(60_000);
  expect(parseRetryAfter(undefined)).toBeUndefined();
  expect(parseRetryAfter("soon")).toBeUndefined();
});
