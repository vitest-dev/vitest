import { vi, test, expect } from "vitest"
import lib from "./lib.js";

vi.mock("./lib.js", () => ({ default: "mocked" }))

test("project3 imported", () => {
  expect(lib).toBe("mocked");
})

test("project3 import actual", async () => {
  const { default: actual } = await vi.importActual("./lib.js")
  expect(actual).toBe("lib");
})
