/** QR images for the page, always as `data:` URLs. */
import qrcode from "qrcode-generator";

/**
 * The text of the second QR in the older trusted-device flow. The pin shows only the server's `image`,
 * which is not the code to scan. Read (never run) in the public zalo-agent-cli, commit
 * 0c45171d48fd20710e8ddd68986f397b3993dc52, src/zalo/qr-login.js: lines 20-23 (description), 76 (prefix),
 * 177-189 (`wantsPlainSecondQr`, `plainQrText`) and 453-468 (token first, `image` as fallback, new code,
 * asked again as often as the server wants).
 */
const PLAIN_QR_PREFIX = "http://zaloapp.com/qr/l?tk=";

export const secondQrText = (token: string) => `${PLAIN_QR_PREFIX}${token}`;

/** The modules of a QR code, `true` = dark, without the quiet zone. */
export function qrModules(text: string): boolean[][] {
  const code = qrcode(0, "M");
  code.addData(text, "Byte");
  code.make();
  const size = code.getModuleCount();
  return Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, col) => code.isDark(row, col)),
  );
}

export function drawQr(text: string): string {
  const modules = qrModules(text);
  const quiet = 4;
  const size = modules.length + quiet * 2;
  const path = modules
    .flatMap((cells, y) => cells.map((dark, x) => (dark ? `M${x + quiet} ${y + quiet}h1v1h-1z` : "")))
    .join("");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">` +
    `<rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

/** The PNG the server drew, or null when the answer holds something else. */
export function serverQr(image: unknown): string | null {
  if (typeof image !== "string") return null;
  const base64 = image.replace(/^data:image\/png;base64,/, "");
  return /^[A-Za-z0-9+/]{16,400000}={0,2}$/.test(base64) ? `data:image/png;base64,${base64}` : null;
}
