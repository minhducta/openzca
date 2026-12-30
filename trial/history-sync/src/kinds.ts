/** The QR kinds of part A. They share one login function (login.ts); only these switches differ. */

/** What openzca sends today: the default of zca-js, in 2.2.0 and at the pin. */
export const FIREFOX_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
/** Same browser version as the `sec-ch-ua` headers zca-js sends. */
export const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

export const CHAT_URL = "https://chat.zalo.me/";
export const PC_URL = "https://zalo.me/pc";

export type QrKindId = "K1" | "K2" | "K3" | "K4";

export type QrKind = {
  id: QrKindId;
  /** `continue` of logininfo, verify-client and qr/generate, and of their `Referer`. */
  continueUrl: string;
  /** Call `verify-client`, which zca-js 2.2.0 does and the pin does not. */
  verifyClient: boolean;
  /** `cliGenQR` of qr/generate; null = not sent. */
  cliGenQR: "0" | "1" | null;
  /** Send `gToken` and `gAction` with waiting-confirm. */
  sendGToken: boolean;
  userAgent: string;
};

const K1: QrKind = {
  id: "K1",
  continueUrl: PC_URL,
  verifyClient: true,
  cliGenQR: null,
  sendGToken: true,
  userAgent: FIREFOX_UA,
};
const K3: QrKind = {
  id: "K3",
  continueUrl: CHAT_URL,
  verifyClient: false,
  cliGenQR: "0",
  sendGToken: false,
  userAgent: FIREFOX_UA,
};

export const QR_KINDS: Record<QrKindId, QrKind> = {
  K1,
  K2: { ...K1, id: "K2", continueUrl: CHAT_URL },
  K3,
  K4: { ...K3, id: "K4", cliGenQR: "1", userAgent: CHROME_UA },
};
