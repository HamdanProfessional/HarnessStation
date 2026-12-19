import { describe, expect, it } from "vitest";
import { planPatches } from "../src/lib/patch";

describe("planPatches", () => {
  it("applies changes across files and returns final content", () => {
    const { plans, errors } = planPatches(
      { "a.ts": "const a = 1;\nconst b = 2;", "b.ts": "export const c = 3;" },
      [
        { path: "a.ts", oldText: "const a = 1;", newText: "const a = 10;" },
        { path: "b.ts", oldText: "export const c = 3;", newText: "export const c = 4;" },
      ],
    );
    expect(errors).toEqual([]);
    expect(plans).toEqual([
      { path: "a.ts", content: "const a = 10;\nconst b = 2;" },
      { path: "b.ts", content: "export const c = 4;" },
    ]);
  });

  it("applies sequential changes to the same file against updated content", () => {
    const { plans, errors } = planPatches({ "a.ts": "one two three" }, [
      { path: "a.ts", oldText: "one", newText: "1" },
      { path: "a.ts", oldText: "1 two", newText: "1 2" },
    ]);
    expect(errors).toEqual([]);
    expect(plans).toEqual([{ path: "a.ts", content: "1 2 three" }]);
  });

  it("rejects the whole plan when a snippet is missing, ambiguous or the file was not read", () => {
    const missing = planPatches({ "a.ts": "hello" }, [
      { path: "a.ts", oldText: "nope", newText: "x" },
    ]);
    expect(missing.plans).toEqual([]);
    expect(missing.errors[0]).toMatch(/not found/);

    const ambiguous = planPatches({ "a.ts": "x x" }, [
      { path: "a.ts", oldText: "x", newText: "y" },
    ]);
    expect(ambiguous.plans).toEqual([]);
    expect(ambiguous.errors[0]).toMatch(/more than once/);

    const unread = planPatches({}, [{ path: "b.ts", oldText: "x", newText: "y" }]);
    expect(unread.errors[0]).toMatch(/not read or does not exist/);
  });
});
