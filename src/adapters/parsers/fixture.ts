import { readFileSync } from "node:fs";

export function fixture(path: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/${path}`, import.meta.url), "utf8"),
  );
}

export function headerFixture(path: string): {
  status: number;
  headers: Record<string, string>;
} {
  return fixture(path) as { status: number; headers: Record<string, string> };
}
