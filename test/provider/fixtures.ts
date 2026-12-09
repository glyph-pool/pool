import { readFileSync } from "node:fs";

export const TOKEN = "test-provider-token-7f4a9c";
export const IDENTITY = "AAODTQLNBNNVBHNMKJHSFQKYMNIDSITUXJKZBDEBMDTSVYAPPNAUVRKFTOMO";

export type FixtureName =
  | "anchor"
  | "assignments"
  | "computors"
  | "context"
  | "root-ann"
  | "task-data";

export function loadFixture<T>(name: FixtureName): T {
  const path = new URL(`./fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
