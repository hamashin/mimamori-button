// LINE、管理者用 Webhook、Cloudflare Access の代役を付けて、本物のコアを手元で動かす。
//   POST /demo/setup                      端末と連絡先を用意し、仮想 M5 と仮想の発信スマホの鍵を返す
//   POST /demo/reply {"label","number"}   親族グループからの返答をまねる
//   POST /demo/say {"text"}               親族グループでの発言をまねる (登録番号など)
//   POST /demo/line  {"down": true}       LINE の障害をまねる
// 検証は省かない。その場で作った鍵で Access の証明に署名し、本物と同じ検査を通す。
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import core from "../src/index";
import type { Env } from "../src/types";

export { Core } from "../src/index";

const LINE_API = "https://api.line.me/v2/bot";
const demo = { lineDown: false, keys: generateKeyPair("RS256") };

async function fakeInternet(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input as RequestInfo, init);
  if (req.url === "https://team.example.com/cdn-cgi/access/certs") {
    return Response.json({ keys: [{ ...(await exportJWK((await demo.keys).publicKey)), kid: "demo", alg: "RS256", use: "sig" }] });
  }
  if (req.url.startsWith("https://admin.example.com/")) { console.log("[管理者へ]", ((await req.json()) as any).text); return new Response("ok"); }
  if (new URL(req.url).hostname.endsWith(".example.net")) { console.log("[外部連携]", req.method, await req.text()); return new Response("", { status: req.url.includes("down") ? 503 : 200 }); }
  if (!req.url.startsWith(LINE_API)) throw new Error("デモでは外部に接続しません");
  if (demo.lineDown) return new Response("", { status: 503 });
  const path = req.url.slice(LINE_API.length);
  if (path === "/message/push") { const m = ((await req.json()) as any).messages[0]; console.log("[LINE 通知]", m.altText ?? m.text); return Response.json({}); }
  if (path === "/message/reply") { console.log("[LINE 応答]", ((await req.json()) as any).messages[0].text); return Response.json({}); }
  return Response.json(path.includes("/member/") ? { displayName: "太郎" } : { totalUsage: 12 });
}
globalThis.fetch = fakeInternet as typeof fetch;

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!["localhost", "127.0.0.1"].includes(url.hostname)) return new Response("手元専用です", { status: 403 });
    const jwt = async () => new SignJWT({ email: "demo@example.com" }).setProtectedHeader({ alg: "RS256", kid: "demo" })
      .setIssuer("https://team.example.com").setAudience("demo").setIssuedAt().setExpirationTime("5m").sign((await demo.keys).privateKey);
    const run = (path: string, init: RequestInit = {}) => core.fetch(new Request(`${url.origin}${path}`, init), env, ctx);
    const admin = async (path: string, body?: unknown, method = body ? "POST" : "GET") => (await run(`/admin/api${path}`, {
      method, body: body ? JSON.stringify(body) : undefined, headers: { origin: url.origin, "cf-access-jwt-assertion": await jwt() },
    })).json() as Promise<any>;
    const say = async (text: string) => {
      const enc = new TextEncoder();
      const raw = JSON.stringify({ events: [{ type: "message", webhookEventId: crypto.randomUUID(), replyToken: "x",
        source: { type: "group", groupId: "demo-group", userId: "U1" }, message: { type: "text", text } }] });
      const key = await crypto.subtle.importKey("raw", enc.encode(env.LINE_CHANNEL_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const signature = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(raw)))));
      return run("/line/webhook", { method: "POST", body: raw, headers: { "x-line-signature": signature } });
    };

    if (url.pathname === "/demo/setup") {
      await say(`登録 ${(await admin("/enroll-codes", { name: "親族グループ" })).code}`);
      const { id, bearer } = await admin("/devices", { name: "実家の居間" });
      const { contacts } = await admin("/state");
      await admin(`/devices/${id}/routes`, [{ contact_id: contacts[0].id, tier: "primary" }], "PUT");
      const phones: string[] = [];
      for (const [name, number] of [["太郎", "090-0000-0001"], ["花子", "090-0000-0002"]]) phones.push((await admin("/phones", { name, number })).id);
      await admin(`/devices/${id}/phones`, phones, "PUT");
      const caller = (await admin("/callers", { name: "発信スマホ" })).bearer;
      return Response.json({ bearer, caller });
    }
    if (url.pathname === "/demo/reply") { const b = (await req.json()) as any; return say(`${b.label} #${b.number}`); }
    if (url.pathname === "/demo/say") return say(((await req.json()) as any).text);
    if (url.pathname === "/demo/line") { demo.lineDown = !!((await req.json()) as any).down; return Response.json(demo.lineDown); }

    const forwarded = new Request(req);
    if (url.pathname.startsWith("/admin")) forwarded.headers.set("cf-access-jwt-assertion", await jwt());
    return core.fetch(forwarded, env, ctx);
  },
};
