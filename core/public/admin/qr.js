// QR コードを作る。鍵を外部に渡さないように、部品もサービスも使わず、この画面の中だけで作る。
// 規格 (ISO/IEC 18004) のうち、バイト形式、誤り訂正 L、版 1〜10 (271 バイトまで) だけを扱う
const TOTAL = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346]; // 版ごとの全体の語数
const EC = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18]; // 1 区画あたりの誤り訂正の語数
const BLOCKS = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

/** GF(256) の掛け算 */
function mul(a, b) {
  let r = 0;
  for (; b; b >>= 1, a = (a << 1) ^ (a & 0x80 ? 0x11d : 0)) if (b & 1) r ^= a;
  return r;
}
function errorWords(data, n) {
  let gen = [1];
  for (let i = 0, root = 1; i < n; i++, root = mul(root, 2)) gen = [...gen, 0].map((c, j) => c ^ (j ? mul(gen[j - 1], root) : 0));
  const rest = [...data, ...Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) { const f = rest[i]; if (f) gen.forEach((g, j) => { rest[i + j] ^= mul(g, f); }); }
  return rest.slice(data.length);
}
function bch(value, poly, bits) {
  let r = value << bits;
  for (let i = 31 - Math.clz32(r); i >= bits; i = 31 - Math.clz32(r)) r ^= poly << (i - bits);
  return (value << bits) | r;
}
function words(bytes, v) {
  const size = TOTAL[v] - EC[v] * BLOCKS[v], bits = [];
  const put = (value, n) => { for (let i = n - 1; i >= 0; i--) bits.push((value >> i) & 1); };
  put(4, 4); put(bytes.length, v >= 9 ? 16 : 8); bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, size * 8 - bits.length)); while (bits.length % 8) bits.push(0);
  const data = []; for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < size; pad ^= 0xec ^ 0x11) data.push(pad);
  const short = Math.floor(size / BLOCKS[v]), long = size % BLOCKS[v], blocks = [];
  for (let i = 0, at = 0; i < BLOCKS[v]; i++) { const n = short + (i >= BLOCKS[v] - long ? 1 : 0); blocks.push(data.slice(at, at += n)); }
  const errors = blocks.map((b) => errorWords(b, EC[v])), out = [];
  for (const group of [blocks, errors]) for (let i = 0; i <= short || i < EC[v]; i++) for (const b of group) if (i < b.length) out.push(b[i]);
  return out;
}

/** 文字を QR コードの点の並び (true が黒) にする */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const v = TOTAL.findIndex((t, i) => bytes.length + (i >= 9 ? 3 : 2) <= t - EC[i] * BLOCKS[i]);
  if (v < 0) throw new Error("長すぎます");
  const n = 21 + v * 4, m = Array.from({ length: n }, () => Array(n).fill(null));
  const square = (cy, cx, r, on) => { for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) if (m[cy + y]?.[cx + x] !== undefined) m[cy + y][cx + x] = on(Math.max(Math.abs(y), Math.abs(x))); };
  for (const [y, x] of [[3, 3], [3, n - 4], [n - 4, 3]]) square(y, x, 4, (d) => d !== 2 && d !== 4);
  for (let i = 8; i < n - 8; i++) m[6][i] = m[i][6] = i % 2 === 0;
  for (const y of ALIGN[v]) for (const x of ALIGN[v]) if (!((y === 6 && (x === 6 || x === n - 7)) || (x === 6 && y === n - 7))) square(y, x, 2, (d) => d !== 1);
  const format = bch(0b01000, 0x537, 10) ^ 0x5412; // 誤り訂正 L、模様 0
  for (let i = 0; i < 15; i++) {
    const on = !!((format >> i) & 1);
    m[i < 6 ? i : i < 8 ? i + 1 : n - 15 + i][8] = on;
    m[8][i < 8 ? n - 1 - i : i < 9 ? 7 : 14 - i] = on;
  }
  m[n - 8][8] = true;
  if (v >= 6) { const info = bch(v + 1, 0x1f25, 12); for (let i = 0; i < 18; i++) m[Math.floor(i / 3)][n - 11 + (i % 3)] = m[n - 11 + (i % 3)][Math.floor(i / 3)] = !!((info >> i) & 1); }
  const stream = words(bytes, v).flatMap((w) => [7, 6, 5, 4, 3, 2, 1, 0].map((b) => (w >> b) & 1));
  let k = 0, up = true;
  for (let right = n - 1; right > 0; right -= 2, up = !up) {
    if (right === 6) right--; // 縦の目盛りの列は飛ばす
    for (let i = 0; i < n; i++) for (const x of [right, right - 1]) {
      const y = up ? n - 1 - i : i;
      if (m[y][x] === null) m[y][x] = !!((stream[k++] ?? 0) ^ ((y + x) % 2 === 0 ? 1 : 0));
    }
  }
  return m;
}

/** 読み取りに必要な余白を付けた SVG の要素にする */
export function qrImage(text, label) {
  const m = qrMatrix(text), size = m.length + 8, ns = "http://www.w3.org/2000/svg";
  const make = (tag, props) => { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(props)) e.setAttribute(k, v); return e; };
  const svg = make("svg", { viewBox: `0 0 ${size} ${size}`, class: "qr", role: "img", "aria-label": label, "shape-rendering": "crispEdges" });
  svg.append(make("rect", { width: size, height: size, fill: "#fff" }),
    make("path", { fill: "#000", d: m.flatMap((row, y) => row.map((on, x) => on ? `M${x + 4} ${y + 4}h1v1h-1z` : "")).join("") }));
  return svg;
}
