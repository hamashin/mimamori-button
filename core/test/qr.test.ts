import { expect, it } from "vitest";
// @ts-expect-error 管理画面の JavaScript をそのまま試す
import { qrMatrix } from "../public/admin/qr.js";

it("QR コードは、長さに合う大きさになり、長すぎれば断る", () => {
  const size = (n: number) => qrMatrix("a".repeat(n)).length;
  expect([size(1), size(17), size(18), size(134), size(135), size(271)]).toEqual([21, 21, 25, 41, 45, 57]);
  expect(() => qrMatrix("a".repeat(272))).toThrow();
  expect(qrMatrix("a".repeat(100)).flat().every((x: unknown) => typeof x === "boolean")).toBe(true);
});

it("仕上がりは、macOS の読み取り機能で確かめたときから変わらない", () => {
  const text = qrMatrix("mimamori").map((r: boolean[]) => r.map(Number).join("")).join("\n");
  expect(text).toMatchSnapshot();
});
