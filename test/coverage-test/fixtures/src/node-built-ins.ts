import { randomUUID } from "node:crypto";
import { posix } from "node:path";

export function makeId(): string {
  return randomUUID();
}

export function separator(): string {
  const sep = posix.sep;
  return sep;
}
