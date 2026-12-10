import { expect, test } from "vite-plus/test";

import { quotaSources } from "./index.ts";

test("lists every quota source", () => {
  expect(quotaSources).toEqual(["endpoint", "headers", "stream", "message"]);
});
