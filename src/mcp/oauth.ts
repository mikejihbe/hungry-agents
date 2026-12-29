/**
 * One OAuth sign-in per remote MCP server, shared by every harness and account.
 * Many proxies read the same token file, so refreshes are serialised: a server
 * that rotates refresh tokens would otherwise sign the losers out.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { replaceFile } from "../state/file-lock.js";

const REFRESH_MARGIN_MS = 60_000;
const LOCK_STALE_MS = 30_000;

interface Saved {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  expires_at_ms?: number | undefined;
  redirect_uri?: string;
}

export class SignInRequired extends Error {
  constructor(serverUrl: string) {
    super(`Sign-in needed for ${serverUrl}.`);
  }
}

export class SharedOAuth implements OAuthClientProvider {
  private readonly file: string;
  private verifier = "";
  readonly expectedState = randomBytes(16).toString("hex");

  constructor(
    readonly serverUrl: string,
    authDir: string,
    private redirect?: string,
    private readonly open?: (url: URL) => void,
  ) {
    mkdirSync(authDir, { recursive: true, mode: 0o700 });
    this.file = join(authDir, `${createHash("sha256").update(serverUrl).digest("hex").slice(0, 24)}.json`);
  }

  read(): Saved {
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as Saved;
    } catch {
      return {};
    }
  }

  private write(change: Partial<Saved>): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...this.read(), ...change }), { mode: 0o600 });
    replaceFile(tmp, this.file);
    if (process.platform !== "win32") chmodSync(this.file, 0o600);
  }

  forgetSignIn(): void {
    rmSync(this.file, { force: true });
  }

  get redirectUrl(): string {
    return this.redirect ?? this.read().redirect_uri ?? "http://127.0.0.1/callback";
  }

  get clientMetadata() {
    return {
      client_name: "hungry-agents",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return this.expectedState;
  }
  clientInformation() {
    return this.read().client;
  }
  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.write({ client, redirect_uri: this.redirectUrl });
  }
  tokens() {
    return this.read().tokens;
  }
  saveTokens(tokens: OAuthTokens): void {
    this.write({
      tokens,
      expires_at_ms: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
    });
  }
  redirectToAuthorization(url: URL): void {
    if (!this.open) throw new SignInRequired(this.serverUrl);
    this.open(url);
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier(): string {
    return this.verifier;
  }

  private expiring(): boolean {
    const { tokens, expires_at_ms } = this.read();
    return Boolean(tokens?.refresh_token && expires_at_ms && expires_at_ms - Date.now() < REFRESH_MARGIN_MS);
  }

  /** Refreshes ahead of expiry, once across all processes. */
  async refreshIfExpiring(): Promise<void> {
    if (!this.expiring()) return;
    const lock = `${this.file}.lock`;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch {
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
        } catch {
          // released while we looked
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      // Another process may have refreshed while we waited.
      if (this.expiring()) await auth(this, { serverUrl: this.serverUrl });
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

export function openBrowser(url: URL): void {
  const [cmd, ...args] =
    process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
  spawn(cmd!, [...args, url.toString()], { stdio: "ignore", detached: true }).unref();
}

/** Runs the browser sign-in and stores the result. */
export async function signIn(
  serverUrl: string,
  authDir: string,
  open: (url: URL) => void = openBrowser,
  timeoutMs = 10 * 60_000,
): Promise<void> {
  let done: (code: string) => void;
  let failed: (err: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    done = resolve;
    failed = reject;
  });
  let provider: SharedOAuth;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") return void res.writeHead(404).end();
    const got = url.searchParams.get("code");
    const ok = got && url.searchParams.get("state") === provider.expectedState;
    res.writeHead(ok ? 200 : 400, { "content-type": "text/plain" });
    res.end(ok ? "Signed in. You can close this tab." : "Sign-in failed.");
    if (ok) done(got);
    else failed(new Error(`Sign-in was refused: ${url.searchParams.get("error") ?? "bad callback"}`));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  provider = new SharedOAuth(serverUrl, authDir, redirect, open);
  // The port changes each time, so the app registration cannot be reused.
  provider.forgetSignIn();
  const timer = setTimeout(() => failed(new Error("Timed out waiting for the sign-in.")), timeoutMs);
  try {
    if ((await auth(provider, { serverUrl })) === "AUTHORIZED") return;
    await auth(provider, { serverUrl, authorizationCode: await code });
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
