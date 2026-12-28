/**
 * Canonical repo id for cross-machine project scope (forks get distinct origins).
 */
export function normalizeOriginUrl(raw: string): string | null {
  const url = raw.trim().replace(/\.git$/i, "").toLowerCase();
  if (url === "") return null;
  const scp = /^[^@]+@([^:]+):\/*(.+)$/.exec(url);
  if (scp) return `${scp[1]}/${scp[2]}`;
  if (!url.includes("://")) return url;
  try {
    const { hostname, pathname } = new URL(url);
    return `${hostname}/${pathname.replace(/^\/+/, "")}`;
  } catch {
    return null;
  }
}
