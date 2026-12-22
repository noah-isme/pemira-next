// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkTarget } from "./target";

const preview = "https://pemira-next-a1b2c3d4e-noah-leadgeeks.vercel.app";

describe("checkTarget, remote", () => {
  it("accepts a preview deployment and returns its origin", () => {
    expect(checkTarget(preview, false)).toBe(preview);
    expect(checkTarget(`${preview}/`, false)).toBe(preview);
    expect(checkTarget("https://pemira-next-git-rehearsal-noah-leadgeeks.vercel.app", false)).toContain("git-rehearsal");
  });

  it.each([
    undefined, "", "not a url",
    "https://pemira-next-noah-leadgeeks.vercel.app", // the production alias, although it begins and ends as required
    "https://pemira-next.vercel.app",
    "https://pemira-next-git-main-noah-leadgeeks.vercel.app",
    "https://pemira-next-production-noah-leadgeeks.vercel.app",
    "https://pemira-next-a1b2-noah-leadgeeks.vercel.app.example.com",
    "https://example.com/pemira-next-a1b2-noah-leadgeeks.vercel.app",
    "https://pemira-next-a.b-noah-leadgeeks.vercel.app",
    "https://pemira-next--noah-leadgeeks.vercel.app",
    "https://other-pemira-next-a1b2-noah-leadgeeks.vercel.app",
    preview.replace("https", "http"), `${preview}:8443`, `${preview}/dashboard`, `${preview}/?x=1`,
    preview.replace("https://", "https://user:secret@"),
    "http://127.0.0.1:3117",
  ])("refuses %s", (url) => {
    expect(() => checkTarget(url, false)).toThrow();
  });

  it("does not repeat what was given: it may hold a secret", () => {
    expect(() => checkTarget(`${preview}/?x-vercel-protection-bypass=geheim`, false)).toThrow(/^(?!.*geheim)/);
  });
});

describe("checkTarget, --rehearse-local", () => {
  it("accepts a local host and refuses every other", () => {
    expect(checkTarget("http://127.0.0.1:3117", true)).toBe("http://127.0.0.1:3117");
    for (const url of [preview, "http://192.168.1.4:3000", "https://127.0.0.1:3117"]) expect(() => checkTarget(url, true)).toThrow();
  });
});
