import { expect, it, vi } from "vitest";
import { ProviderReleases } from "../src/control-room/provider-releases.js";

it("checks fixed sources without local information, caches results, and compares release components numerically", async () => {
  const request = vi.fn<typeof fetch>().mockImplementation(async (url) =>
    String(url).startsWith("https://api.github.com/")
      ? Response.json({ tag_name: "v1.5.10", draft: false, prerelease: false })
      : Response.json({ version: "1.5.10" }));
  const releases = new ProviderReleases(request);
  const codex = { provider: "codex", version: "codex-cli 1.5.9", updateCommand: "local-only" };
  await Promise.all([releases.refresh(codex, false), releases.refresh(codex, false)]);
  await releases.refresh(codex, false);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("https://registry.npmjs.org/@openai%2fcodex/latest", {
    redirect: "error", signal: expect.any(AbortSignal), headers: { Accept: "application/json", "User-Agent": "Eleazar" },
  });
  expect(releases.availability(codex)).toEqual({ state: "available", version: "1.5.10" });
  expect(releases.availability({ ...codex, version: "1.5.10-alpha.1" })).toEqual({ state: "available", version: "1.5.10" });
  expect(releases.availability({ ...codex, version: "1.6.0" })).toEqual({ state: "current", version: "1.5.10" });
  expect(releases.availability({ ...codex, version: "unknown" })).toEqual({ state: "unavailable" });
  const claude = { ...codex, provider: "claude" };
  const agy = { ...codex, provider: "antigravity" };
  await Promise.all([releases.refresh(claude, false), releases.refresh(agy, false)]);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "https://registry.npmjs.org/@openai%2fcodex/latest", "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest",
    "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest",
  ]);
  expect(releases.availability(agy)).toEqual({ state: "available", version: "1.5.10" });
  await releases.refresh(codex, true);
  expect(request).toHaveBeenCalledTimes(4);
});

it("keeps manual fallback when a source fails or returns a prerelease", async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ version: "2.1.0" }))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json({ version: "2.2.0-beta.1" }));
  const releases = new ProviderReleases(request);
  const claude = { provider: "claude", version: "2.0.0", updateCommand: "claude update" };
  await releases.refresh(claude, false);
  expect(releases.availability(claude)).toEqual({ state: "available", version: "2.1.0" });
  await releases.refresh(claude, true);
  expect(releases.availability(claude)).toEqual({ state: "unavailable" });
  await releases.refresh(claude, true);
  expect(releases.availability(claude)).toEqual({ state: "unavailable" });
  expect(releases.availability({ provider: "claude", version: "2.0.0" })).toBeUndefined();
});
