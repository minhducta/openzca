// What the page shows, as plain data: `render(state, ui)` returns a tree that app.js puts on screen and
// the tests read. No DOM here, and no text from outside is ever treated as HTML.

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

const button = (label, action, extra = {}) => h("button.main", { type: "button", action, ...extra }, label);
const minor = (label, action, extra = {}) => h("button.minor", { type: "button", action, ...extra }, label);
const list = (...items) => h("ol", null, items.filter(Boolean).map((item) => h("li", null, item)));
const bullets = (...items) => h("ul", null, items.filter(Boolean).map((item) => h("li", null, item)));
const b = (text) => h("strong", null, text);
const note = (kind, ...children) => h(`div.note.${kind}`, { role: kind === "bad" ? "alert" : "status" }, children);

const DEVICES_PATH =
  "Trên điện thoại, mở Zalo → Cá nhân → Cài đặt → Tài khoản và bảo mật → Thiết bị đăng nhập.";

export const STEP_NAMES = {
  setup: "Chuẩn bị",
  K0: "Mã của Zalo Web thật",
  K1: "Mã kiểu hiện nay",
  K3: "Mã kiểu mới",
  K2: "Mã chỉ đổi địa chỉ",
  K4: "Mã dự phòng",
  finish: "Kết thúc",
};

export const QUESTIONS = [
  {
    id: "box",
    text: "Có ô “Đồng bộ tin nhắn sang thiết bị này” không?",
    choices: { yes: "Có", no: "Không có", unsure: "Không chắc" },
  },
  {
    id: "app",
    text: "Dòng “Ứng dụng” ghi gì?",
    choices: { zalo_web: "Zalo Web", zalo_me: "zalo.me", other: "Chữ khác", unsure: "Không chắc" },
  },
  {
    id: "device",
    text: "Dòng tên thiết bị hoặc trình duyệt ghi gì?",
    choices: {
      firefox_windows: "Firefox - Windows",
      chrome_windows: "Chrome - Windows",
      other: "Chữ khác",
      unsure: "Không chắc",
    },
  },
  {
    id: "warning",
    text: "Có cảnh báo màu đỏ (ví dụ “thiết bị lạ”) không?",
    choices: { yes: "Có", no: "Không có", unsure: "Không chắc" },
  },
  {
    id: "second_scan",
    text: "Lần này Zalo có bắt quét thêm mã thứ hai không?",
    choices: { yes: "Có", no: "Không", unsure: "Không chắc" },
  },
];

/** Every refusal of the server, in words that say what to do. */
export const ERRORS = {
  bad_request: "Trang gửi thiếu thông tin. Hãy tải lại trang rồi thử lại.",
  choose_phone: "Hãy chọn loại điện thoại dùng để thử.",
  bad_name: "Hãy nhập tên hiển thị của tài khoản thử.",
  hub_account: "Tên này trùng với một tài khoản đang nối với hub. Hãy dùng tài khoản thử khác.",
  bad_version: "Phiên bản chỉ gồm số và dấu chấm, ví dụ 25.12.1. Nếu không tìm thấy, hãy để trống.",
  not_now: "Chưa làm được việc này ở bước hiện tại. Trang đã cập nhật lại, hãy xem lại hướng dẫn.",
  still_closing: "Lần quét trước chưa kết thúc. Hãy bấm Từ chối trên điện thoại rồi thử lại sau ít phút.",
  too_many_scans: "Đã thử kiểu mã này quá nhiều lần. Hãy bấm “Bỏ qua kiểu này” và báo cho đội.",
  answers_missing: "Còn câu chưa trả lời. Câu nào không rõ, hãy chọn “Không chắc”.",
  too_many_requests: "Trang nhận quá nhiều yêu cầu. Hãy đợi vài phút rồi thử lại.",
  too_many_codes: "Đang có quá nhiều mã chờ duyệt. Hãy đợi vài phút rồi thử lại, hoặc báo cho đội.",
  not_paired: "Trình duyệt này chưa được duyệt, hoặc một trình duyệt khác vừa được duyệt thay.",
  bad_origin: "Hãy mở trang bằng đúng địa chỉ đội đã gửi.",
  not_found: "Trang vừa được cập nhật. Hãy tải lại trang.",
  internal: "Trang gặp lỗi. Hãy thử lại; nếu vẫn lỗi, báo cho đội.",
  offline: "Không kết nối được tới trang. Hãy kiểm tra mạng của máy tính; trang sẽ tự thử lại.",
};

const checkDevices = (reason) => [
  reason,
  " ",
  DEVICES_PATH,
  " Nếu thấy một phiên web vừa tạo lúc này, hãy bấm đăng xuất phiên đó.",
];

/** What a finished scan means, and what to do. */
export const OUTCOMES = {
  declined: () => note("good", "Điện thoại đã bấm Từ chối. Hãy trả lời các câu hỏi rồi lưu."),
  qr_expired: () => note("warn", b("Mã đã hết hạn. "), "Không sao cả, hãy lấy mã mới và quét lại."),
  confirm_timeout: () =>
    note(
      "warn",
      b("Đã hết thời gian chờ điện thoại. "),
      "Nếu màn hình xác nhận còn mở, hãy bấm Từ chối. Nếu đã đọc được màn hình đó, hãy trả lời các câu hỏi; nếu chưa, hãy lấy mã mới.",
    ),
  confirmed_by_mistake: (ended) =>
    ended.logout === "ok"
      ? note(
          "warn",
          h("p", null, b("Điện thoại đã bấm đồng ý thay vì Từ chối. "), "Trang đã đăng xuất ngay phiên vừa tạo."),
          h("p", null, checkDevices("Để chắc chắn, hãy kiểm tra lại.")),
          h("p", null, "Sau đó trả lời các câu hỏi như bình thường."),
        )
      : note(
          "bad",
          h("p", null, b("Điện thoại đã bấm đồng ý, và trang chưa đăng xuất được phiên vừa tạo.")),
          h("p", null, checkDevices("Hãy tự xoá phiên đó.")),
          h("p", null, "Xoá xong, hãy trả lời các câu hỏi như bình thường."),
        ),
  wrong_account: (ended) =>
    note(
      "bad",
      h("p", null, b("Không đúng tài khoản thử. "), "Hãy bấm ", b("Từ chối"), " trên điện thoại."),
      ended.name && h("p", null, "Zalo báo tài khoản vừa quét là: ", b(ended.name), "."),
      h("p", null, "Trên điện thoại, chuyển sang tài khoản thử rồi lấy mã mới. Nếu tên đã nhập bị sai, bấm “Chuẩn bị” ở danh sách bước để sửa."),
      h("p", null, checkDevices("Nếu lỡ bấm đồng ý:")),
    ),
  hub_account: () =>
    note(
      "bad",
      h("p", null, b("Đây là tài khoản đang nối với hub. "), "Hãy bấm ", b("Từ chối"), " trên điện thoại ngay."),
      h("p", null, "Nếu lỡ bấm đồng ý, kênh Zalo trong hub có thể bị đăng xuất: hãy quét lại mã QR của kênh đó trong hub và báo cho đội."),
      h("p", null, "Sau đó chuyển điện thoại sang tài khoản thử rồi lấy mã mới."),
    ),
  not_testable: () =>
    note(
      "warn",
      h("p", null, b("Kiểu mã này dừng ở đây. "), "Zalo đòi một cách xác minh thiết bị mới mà bản thử chưa làm."),
      h("p", null, "Kết quả ghi là “không thử được”, không phải “không có ô”. Nếu điện thoại còn hỏi, hãy bấm Từ chối."),
    ),
  failed: () =>
    note(
      "bad",
      b("Lần quét bị lỗi. "),
      "Nếu điện thoại còn hỏi, hãy bấm Từ chối. Kiểm tra mạng của điện thoại rồi lấy mã mới. Lỗi lặp lại thì bỏ qua kiểu này và làm tiếp.",
    ),
  stopped: () => note("warn", "Lần quét đã dừng. Hãy lấy mã mới khi sẵn sàng."),
};

function questionForm(ui, canSave) {
  const complete = QUESTIONS.every((q) => ui.answers[q.id]);
  return [
    h("h3", null, "Trên màn hình xác nhận của điện thoại:"),
    QUESTIONS.map((q) =>
      h(
        "fieldset",
        null,
        h("legend", null, q.text),
        h(
          "div.choices",
          null,
          Object.entries(q.choices).map(([value, label]) =>
            h(
              "label",
              null,
              h("input", {
                type: "radio",
                name: q.id,
                id: `${q.id}-${value}`,
                value,
                checked: ui.answers[q.id] === value,
              }),
              label,
            ),
          ),
        ),
      ),
    ),
    button("Lưu và tiếp tục", "answer", { disabled: !canSave || !complete || ui.busy }),
    canSave
      ? !complete && h("p.hint", null, "Trả lời đủ năm câu để lưu.")
      : h("p.hint", null, "Nút này bật sau khi điện thoại bấm Từ chối."),
  ];
}

const askDecline = () =>
  note("warn", "Đọc xong màn hình xác nhận, hãy bấm ", b("Từ chối"), " trên điện thoại. Không bấm đồng ý.");

const troubles = () =>
  h(
    "details",
    null,
    h("summary", null, "Gặp trục trặc?"),
    bullets(
      [b("Mã hết hạn: "), "bấm “Lấy mã mới”. Mỗi mã dùng được khoảng 100 giây."],
      [b("Quét xong mà trang không đổi: "), "kiểm tra điện thoại có mạng, mở lại Zalo, rồi lấy mã mới."],
      [b("Điện thoại báo mã không hợp lệ: "), "đợi trang báo hết hạn rồi lấy mã mới."],
      [b("Lỡ bấm đồng ý: "), "trang tự đăng xuất phiên đó và báo kết quả. Làm theo hướng dẫn hiện ra."],
      [b("Tải lại hoặc lỡ đóng trang: "), "mở lại trên cùng trình duyệt, trang tiếp tục từ bước đang dở."],
      [b("Đổi máy hoặc mất quyền vào: "), "lấy mã vào trang mới và gửi lại cho đội."],
    ),
  );

function setupStep(state, ui) {
  return [
    h("h2", null, "Chuẩn bị"),
    h("p", null, "Phần này xem kiểu mã QR nào làm điện thoại hiện ô “Đồng bộ tin nhắn”. Anh/chị quét ba hoặc bốn mã, xem màn hình xác nhận, rồi luôn bấm ", b("Từ chối"), "."),
    h("h3", null, "Biết trước để yên tâm"),
    bullets(
      ["Điện thoại có thể hiện ", b("cảnh báo đỏ về thiết bị lạ"), ". Đây là điều dự kiến: ghi lại và làm tiếp."],
      "Nếu tài khoản thử đang mở Zalo Web ở đâu đó, phiên đó có thể bị đăng xuất.",
      "Chỉ dùng tài khoản thử, không dùng tài khoản đang nối với hub.",
      "Để yên 30 phút, trang tự dừng và quên tên tài khoản. Kết quả đã lưu vẫn còn.",
    ),
    h(
      "fieldset",
      null,
      h("legend", null, "Điện thoại dùng để thử"),
      h(
        "div.choices",
        null,
        [["android", "Android"], ["iphone", "iPhone"]].map(([value, label]) =>
          h(
            "label",
            null,
            h("input", { type: "radio", name: "phone", id: `phone-${value}`, value, checked: ui.phone === value }),
            label,
          ),
        ),
      ),
    ),
    h(
      "label.field",
      { for: "version" },
      "Phiên bản Zalo",
      h("input", { type: "text", id: "version", name: "version", autocomplete: "off", inputmode: "decimal", placeholder: "ví dụ 25.12.1", init: ui.version }),
      h("span.hint", null, "Xem trong Zalo → Cá nhân → Cài đặt → Thông tin về Zalo, hoặc trang Zalo trên CH Play/App Store. Không thấy thì để trống."),
    ),
    h(
      "label.field",
      { for: "name" },
      "Tên hiển thị của tài khoản thử",
      h("input", { type: "text", id: "name", name: "name", autocomplete: "off", maxlength: 100, init: ui.name }),
      h("span.hint", null, "Gõ đúng như trong Zalo, kể cả dấu và chữ hoa. Trang dùng tên này để tự dừng nếu quét nhầm tài khoản."),
    ),
    button("Bắt đầu", "setup", { disabled: ui.busy }),
  ];
}

function realPageStep(ui) {
  return [
    h("h2", null, "Mã của Zalo Web thật"),
    h("p", null, "Bước này để so sánh: xem trang Zalo thật có hiện ô đồng bộ với tài khoản và điện thoại này không."),
    list(
      ["Mở một cửa sổ ẩn danh trên máy tính, vào ", h("code", null, "chat.zalo.me"), "."],
      "Trên điện thoại, mở Zalo bằng tài khoản thử và quét mã trên trang đó.",
      "Nếu trang đổi sang mã thứ hai, quét tiếp mã đó.",
      ["Xem kỹ màn hình xác nhận, rồi bấm ", b("Từ chối"), "."],
    ),
    note("info", "Lỡ bấm đồng ý? Hãy đăng xuất ngay trong cửa sổ ẩn danh đó, rồi trả lời như bình thường."),
    questionForm(ui, true),
  ];
}

function scanStep(state, ui) {
  const { step, run, ended } = state;
  const title = h("h2", null, STEP_NAMES[step]);
  const skip = minor("Bỏ qua kiểu này", "skip", { disabled: ui.busy });

  if (run?.phase === "preparing") return [title, h("p.waiting", null, "Đang lấy mã QR từ Zalo…")];

  if (run?.phase === "qr") {
    return [
      title,
      run.layer > 1 &&
        note("warn", b("Zalo yêu cầu quét thêm một lần. "), "Mã đã đổi: hãy quét mã mới dưới đây bằng cùng điện thoại."),
      h("img.qr", { src: run.image, alt: "Mã QR đăng nhập Zalo", width: 264, height: 264 }),
      h("p.waiting", null, `Mã còn dùng được ${run.secondsLeft} giây.`),
      list("Mở Zalo trên điện thoại bằng tài khoản thử.", "Quét mã này.", ["Chưa bấm gì ở màn hình xác nhận. Trang sẽ hiện các câu cần xem."]),
      troubles(),
    ];
  }

  if (run?.phase === "scanned") {
    return [
      title,
      h(
        "div.who",
        null,
        run.avatar && h("img", { src: run.avatar, alt: "", width: 48, height: 48 }),
        h("p", null, "Đã quét bằng tài khoản ", b(run.name), ". Nếu không phải tài khoản thử, hãy bấm Từ chối ngay."),
      ),
      askDecline(),
      questionForm(ui, false),
      troubles(),
    ];
  }

  if (ended) {
    const again = state.attemptsLeft > 0;
    const result = OUTCOMES[ended.outcome](ended);
    if (state.canAnswer) {
      return [
        title,
        result,
        questionForm(ui, true),
        again && minor("Chưa kịp đọc, lấy mã mới", "start", { disabled: ui.busy }),
      ];
    }
    if (ended.outcome === "not_testable") return [title, result, button("Tiếp tục", "next", { disabled: ui.busy })];
    return [
      title,
      result,
      again
        ? button("Lấy mã mới", "start", { disabled: ui.busy })
        : note("warn", ERRORS.too_many_scans),
      skip,
      troubles(),
    ];
  }

  const done = state.steps.find((s) => s.id === step)?.done;
  return [
    title,
    done && note("good", "Bước này đã có kết quả. Làm lại thì kết quả mới thay kết quả cũ."),
    list(
      "Mở Zalo trên điện thoại bằng tài khoản thử.",
      "Bấm nút dưới đây rồi quét mã hiện ra. Mã dùng được khoảng 100 giây.",
      ["Xem màn hình xác nhận, rồi bấm ", b("Từ chối"), "."],
    ),
    state.attemptsLeft > 0
      ? button("Lấy mã QR", "start", { disabled: ui.busy })
      : note("warn", ERRORS.too_many_scans),
    done ? minor("Tiếp tục", "next", { disabled: ui.busy }) : skip,
    troubles(),
  ];
}

function finishStep(state, ui) {
  if (state.finished) {
    return [
      h("h2", null, "Đã xong"),
      note("good", b("Cảm ơn anh/chị. "), "Kết quả đã được lưu, đội sẽ báo cáo trên Puck. Có thể đóng trang này."),
    ];
  }
  const missing = state.steps.filter((s) => !s.done && s.id !== "finish" && s.id !== "setup");
  return [
    h("h2", null, "Kết thúc"),
    missing.length > 0 &&
      note("info", "Chưa có kết quả: ", missing.map((s) => STEP_NAMES[s.id]).join(", "), ". Bấm tên bước ở danh sách nếu muốn làm nốt."),
    h("p", null, checkDevices("Trước khi kết thúc, hãy kiểm tra lần cuối.")),
    button("Kết thúc", "finish", { disabled: ui.busy }),
  ];
}

const STOP_TEXTS = {
  user: "Anh/chị đã dừng thử nghiệm.",
  idle: "Trang tự dừng vì 30 phút không có thao tác.",
  shutdown: "Đội đang khởi động lại trang.",
  account_restricted: "Zalo báo tài khoản bị hạn chế hoặc khoá.",
  account_verify: "Zalo bắt xác minh lại tài khoản.",
  phone_logged_out: "Điện thoại bị đăng xuất khỏi Zalo.",
};

function stoppedView(state, ui) {
  const late = state.lateLogout && OUTCOMES.confirmed_by_mistake({ logout: state.lateLogout });
  if (state.run) {
    return [
      h("h2", null, "Đang dừng"),
      note("warn", "Nếu điện thoại còn màn hình xác nhận, hãy bấm ", b("Từ chối"), ". Trang đợi thêm vài phút để đăng xuất nếu điện thoại lỡ bấm đồng ý."),
    ];
  }
  if (state.finalStop) {
    return [
      h("h2", null, "Đã dừng hẳn"),
      late,
      note("bad", h("p", null, b(STOP_TEXTS[state.stopped])), h("p", null, "Không thử tiếp với tài khoản này. Hãy báo cho đội trên Puck.")),
    ];
  }
  return [
    h("h2", null, "Đã dừng"),
    late,
    note("info", STOP_TEXTS[state.stopped], (!state.lateLogout || state.lateLogout === "ok") && " Trang không giữ phiên đăng nhập nào.", " Các kết quả đã lưu vẫn còn, tên tài khoản thử cần nhập lại."),
    button("Làm tiếp", "resume", { disabled: ui.busy }),
  ];
}

function stepsList(state, ui) {
  const locked = Boolean(state.run || state.stopped || state.finished || state.accountName === null || ui.busy);
  return h(
    "nav.steps",
    { "aria-label": "Các bước" },
    h(
      "ol",
      null,
      state.steps.map((s) =>
        h(
          `li${s.id === state.step ? ".current" : ""}${s.done ? ".done" : ""}`,
          null,
          h(
            "button",
            { type: "button", action: "goto", step: s.id, disabled: locked, "aria-current": s.id === state.step ? "step" : null },
            STEP_NAMES[s.id],
            s.done && h("span.tick", null, " ✓"),
          ),
        ),
      ),
    ),
  );
}

const stopBar = (ui) =>
  h(
    "footer",
    null,
    minor("Dừng và đăng xuất", "stop", { disabled: ui.busy }),
    h(
      "details",
      null,
      h("summary", null, "Zalo báo tài khoản có vấn đề?"),
      h("p", null, "Chỉ bấm khi điều này thật sự xảy ra. Thử nghiệm sẽ dừng hẳn. Cảnh báo đỏ về thiết bị lạ không tính."),
      minor("Tài khoản bị hạn chế hoặc khoá", "report", { reason: "account_restricted", disabled: ui.busy }),
      minor("Zalo bắt xác minh lại", "report", { reason: "account_verify", disabled: ui.busy }),
      minor("Điện thoại bị đăng xuất", "report", { reason: "phone_logged_out", disabled: ui.busy }),
    ),
  );

function accessView(access, ui) {
  if (ui.smallScreen) {
    return [
      h("h1", null, "Hãy mở trên máy tính"),
      h("p", null, "Trang này hiện mã QR để điện thoại quét, nên cần mở trên máy tính. Mở ở đây không làm mất gì cả."),
    ];
  }
  if (access.state === "waiting") {
    return [
      h("h1", null, "Mã vào trang của anh/chị"),
      h("p.code", null, access.code),
      list(
        "Viết mã này vào task trên Puck mà đội đã gửi.",
        "Giữ trang này mở. Khi đội duyệt, trang tự chuyển sang bước tiếp theo.",
      ),
      h("p.hint", null, `Mã còn hạn ${Math.max(1, Math.ceil(access.secondsLeft / 60))} phút. Mã không phải mật khẩu: chỉ trình duyệt này dùng được.`),
    ];
  }
  return [
    h("h1", null, "Thử ô đồng bộ tin nhắn Zalo"),
    h("p", null, "Để vào, trình duyệt này cần được đội duyệt. Bấm nút dưới đây để lấy một mã ngắn, rồi gửi mã đó cho đội trên Puck."),
    button("Lấy mã vào trang", "pair", { disabled: ui.busy }),
  ];
}

const VIEWS = { setup: setupStep, K0: (_state, ui) => realPageStep(ui), finish: finishStep };

/**
 * @param state answer of /api/state, or null before the first one
 * @param ui what only the browser knows: drafts, the last error, busy, smallScreen
 */
export function render(state, ui) {
  const error = ui.error && note("bad", ERRORS[ui.error] ?? ERRORS.internal);
  if (!state) return h("main.single", null, error ?? h("p.loading", null, "Đang tải…"));
  const trial = state.trial;
  if (!trial || ui.smallScreen) return h("main.single", null, error, accessView(state.access, ui));
  const body = trial.stopped ? stoppedView(trial, ui) : (VIEWS[trial.step] ?? scanStep)(trial, ui);
  return h(
    "div.layout",
    null,
    stepsList(trial, ui),
    h("main", null, error, body, !trial.stopped && !trial.finished && stopBar(ui)),
  );
}
