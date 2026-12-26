import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { Config } from "./config";
import type { Deps } from "./types";

const CERTS_CACHE_SECONDS = 300;

/** Cloudflare Access の署名を確かめる。Access を通らずに直接来た要求も、設定がない場合も拒否する */
export async function verifyAccess(req: Request, cfg: Config, deps: Deps): Promise<{ email: string } | null> {
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token || !cfg.accessTeamDomain || !cfg.accessAud) return null;
  const issuer = `https://${cfg.accessTeamDomain}`;
  const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), {
    [customFetch]: (url: string, init: RequestInit) => deps.fetch(url, { ...init, cf: { cacheTtl: CERTS_CACHE_SECONDS, cacheEverything: true } } as RequestInit),
  });
  try {
    const { payload } = await jwtVerify(token, keys, { issuer, audience: cfg.accessAud, algorithms: ["RS256"] });
    return typeof payload.email === "string" ? { email: payload.email } : null;
  } catch { return null; }
}
