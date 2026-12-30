// The building blocks of both parts of the page.

/** h("p.note", {attributes}, ...children) */
export function h(tag, props, ...children) {
  const [name, ...classes] = tag.split(".");
  return {
    tag: name,
    class: classes.join(" "),
    props: props ?? {},
    children: children.flat(3).filter((c) => c !== null && c !== undefined && c !== false && c !== ""),
  };
}

export const button = (label, action, extra = {}) => h("button.main", { type: "button", action, ...extra }, label);
export const minor = (label, action, extra = {}) => h("button.minor", { type: "button", action, ...extra }, label);
export const list = (...items) => h("ol", null, items.filter(Boolean).map((item) => h("li", null, item)));
export const bullets = (...items) => h("ul", null, items.filter(Boolean).map((item) => h("li", null, item)));
export const b = (text) => h("strong", null, text);
export const note = (kind, ...children) => h(`div.note.${kind}`, { role: kind === "bad" ? "alert" : "status" }, children);

export const DEVICES_PATH =
  "Trên điện thoại, mở Zalo → Cá nhân → Cài đặt → Tài khoản và bảo mật → Thiết bị đăng nhập.";

/** Where to end a session by hand. */
export const checkDevices = (reason) => [
  reason,
  " ",
  DEVICES_PATH,
  " Nếu thấy một phiên web vừa tạo lúc này, hãy bấm đăng xuất phiên đó.",
];
