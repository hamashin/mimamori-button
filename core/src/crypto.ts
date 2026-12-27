const encoder = new TextEncoder();
const SALT_BYTES = 16;
const TOKEN_BYTES = 32;
const ID_BYTES = 9;
const IV_BYTES = 12;

const toB64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromB64Url = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (ch) => ch.charCodeAt(0));
const random = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));

/** 推測できない 43 文字の値 */
export const randomToken = (): string => toB64Url(random(TOKEN_BYTES));

async function saltedHash(token: string, salt: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${salt}:${token}`)));
}

/** 端末、ホームラボ、発信スマホの鍵を作る。bearer は発行時に 1 回だけ見せ、保存するのは salt と hash だけ */
export async function issueCredential(prefix: "dev" | "agt" | "cal"): Promise<{ id: string; bearer: string; salt: string; hash: string }> {
  const id = `${prefix}_${toB64Url(random(ID_BYTES))}`;
  const token = randomToken();
  const salt = toB64Url(random(SALT_BYTES));
  return { id, bearer: `${id}.${token}`, salt, hash: toB64Url(await saltedHash(token, salt)) };
}

export async function verifyToken(token: string, salt: string, hash: string): Promise<boolean> {
  const [actual, expected] = [await saltedHash(token, salt), fromB64Url(hash)];
  return actual.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(actual, expected);
}

export function parseBearer(header: string | null): { id: string; token: string } | null {
  const m = /^Bearer ((?:dev|agt|cal)_[\w-]+)\.([\w-]+)$/.exec(header ?? "");
  return m ? { id: m[1]!, token: m[2]! } : null;
}

const aesKey = (keyB64: string, usage: "encrypt" | "decrypt") =>
  crypto.subtle.importKey("raw", fromB64Url(keyB64), "AES-GCM", false, [usage]);

/** 形式は "v1.<iv>.<暗号文>" */
export async function encrypt(plain: string, keyB64: string): Promise<string> {
  const iv = random(IV_BYTES);
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(keyB64, "encrypt"), encoder.encode(plain));
  return `v1.${toB64Url(iv)}.${toB64Url(new Uint8Array(body))}`;
}

export async function decrypt(enc: string, keyB64: string): Promise<string> {
  const [version, iv, body] = enc.split(".");
  if (version !== "v1" || !iv || !body) throw new Error("暗号文の形式が不正です");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64Url(iv) }, await aesKey(keyB64, "decrypt"), fromB64Url(body));
  return new TextDecoder().decode(plain);
}

/** 暗号化した宛先を探すための値。鍵がなければ元の宛先を推測できない */
export async function lookupHash(value: string, keyB64: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", fromB64Url(keyB64), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toB64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value))));
}
