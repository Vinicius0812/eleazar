import type { ProviderStatus, ProviderUpdateAvailability } from "../core/control-room.js";

const sources = new Map([
  ["codex", "https://registry.npmjs.org/@openai%2fcodex/latest"],
  ["claude", "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest"],
  ["antigravity", "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest"],
]);

const stableVersion = "(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})";
const stablePattern = new RegExp(`^${stableVersion}$`);
const localPattern = new RegExp(`^(?:codex(?:-cli)? )?${stableVersion}(-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$`);

export function isStableRelease(version: unknown): version is string {
  return typeof version === "string" && stablePattern.test(version) && version === version.trim();
}

function compareRelease(installed: string, latest: string): ProviderUpdateAvailability {
  const local = localPattern.exec(installed);
  const target = stablePattern.exec(latest);
  if (!local || !target) return { state: "unavailable" };
  const difference = Number(target[1]) - Number(local[1]) || Number(target[2]) - Number(local[2]) || Number(target[3]) - Number(local[3]);
  return { state: difference > 0 || (difference === 0 && local[4]) ? "available" : "current", version: latest };
}

export class ProviderReleases {
  #cache = new Map<string, { expiresAt: number; version: string | null }>();
  #pending = new Map<string, Promise<void>>();

  constructor(private readonly request: typeof fetch = fetch) {}

  async refresh(status: Pick<ProviderStatus, "provider" | "version" | "updateCommand">, force: boolean): Promise<void> {
    const url = sources.get(status.provider);
    if (!url || !status.updateCommand || !status.version) return;
    const pending = this.#pending.get(status.provider);
    if (pending) return pending;
    if (!force && (this.#cache.get(status.provider)?.expiresAt ?? 0) > Date.now()) return;
    const operation = this.fetchVersion(status.provider, url).finally(() => this.#pending.delete(status.provider));
    this.#pending.set(status.provider, operation);
    await operation;
  }

  availability(status: Pick<ProviderStatus, "provider" | "version" | "updateCommand">): ProviderUpdateAvailability | undefined {
    if (!status.updateCommand || !status.version) return undefined;
    const observed = this.#cache.get(status.provider);
    if (!observed || observed.expiresAt <= Date.now() || !observed.version) return { state: "unavailable" };
    return compareRelease(status.version, observed.version);
  }

  private async fetchVersion(provider: string, url: string): Promise<void> {
    let version: string | null = null;
    try {
      const response = await this.request(url, {
        headers: { Accept: "application/json", "User-Agent": "Eleazar" }, redirect: "error", signal: AbortSignal.timeout(2500),
      });
      if (response.ok) {
        const data = await response.json();
        const candidate = provider === "antigravity"
          ? data.draft === false && data.prerelease === false && typeof data.tag_name === "string" ? data.tag_name.replace(/^v/, "") : null
          : data.version;
        if (isStableRelease(candidate)) version = candidate;
      }
    } catch { /* The local provider remains usable when the release source is offline. */ }
    this.#cache.set(provider, { version, expiresAt: Date.now() + (version ? 5 * 60_000 : 30_000) });
  }
}
