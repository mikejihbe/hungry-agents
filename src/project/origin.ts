/**
 * Canonical repo id for cross-machine project scope (forks get distinct origins).
 */
export function normalizeOriginUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  let url = trimmed.replace(/\.git$/i, "");

  const scp = /^[^@]+@[^:]+:(.+)$/.exec(url);
  if (scp) {
    const host = url.split("@")[1]!.split(":")[0]!.toLowerCase();
    const path = scp[1]!.replace(/^\/+/, "");
    return `${host}/${path}`.toLowerCase();
  }

  if (url.startsWith("ssh://")) {
    try {
      const parsed = new URL(url);
      const path = parsed.pathname.replace(/^\/+/, "");
      return `${parsed.hostname.toLowerCase()}/${path}`.toLowerCase();
    } catch {
      return null;
    }
  }

  if (url.includes("://")) {
    try {
      const parsed = new URL(url);
      const path = parsed.pathname.replace(/^\/+/, "");
      return `${parsed.hostname.toLowerCase()}/${path}`.toLowerCase();
    } catch {
      return null;
    }
  }

  return url.toLowerCase();
}