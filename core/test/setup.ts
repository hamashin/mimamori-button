import { reset } from "cloudflare:test";
import { afterEach } from "vitest";

// 試験どうしで保存内容が混ざらないようにする
afterEach(async () => { await reset(); });
