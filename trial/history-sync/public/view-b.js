// Part B of the page: fetch the old messages. Same rules as view.js: a plain tree, one main button at a time.
import { b, bullets, button, checkDevices, h, list, minor, note } from "./ui.js";
import { ERRORS, OUTCOMES, setupForm, stopBar, STOP_TEXTS } from "./view.js";

export const STEP_NAMES_B = {
  B1: "Đồng bộ có chọn ô",
  B2: "Tin nhắn mới",
  B3: "So với điện thoại",
  B4: "Đồng bộ không chọn ô",
  B5: "Kết thúc",
};

/** Part A left no box to tick: nothing on the page may speak of one as if it were there. */
const noBox = (state) => state.fallback === "no_box";
const stepName = (state, step) => (step === "B4" && noBox(state) ? "Đồng bộ tin nhắn cũ" : STEP_NAMES_B[step]);

/** Without any history the steps in between have nothing to look at, and leaving B4 ends the trial. */
const leadsToEnd = (state) => state.step === "B4" && state.fallback !== null && !state.fetched;
const skipLabel = (state) => (leadsToEnd(state) ? "Bỏ qua, sang bước kết thúc" : "Bỏ qua bước này");

export const SYNC_ERRORS = {
  refused: "Zalo từ chối yêu cầu đồng bộ.",
  no_answer: "Điện thoại không trả lời. Hãy mở Zalo trên điện thoại, kiểm tra mạng, rồi thử lại.",
  phone_asleep: "Zalo trên điện thoại đang ngủ. Hãy mở Zalo trên điện thoại rồi thử lại.",
  not_confirmed: "Chưa thấy điện thoại đồng ý. Hãy thử lại, rồi bấm Đồng ý trên điện thoại trong vòng 2 phút.",
  stalled: "Điện thoại ngừng gửi dữ liệu giữa chừng. Hãy để yên điện thoại, mở sẵn Zalo, rồi thử lại.",
  rejected: "Điện thoại đã từ chối đồng bộ. Hãy thử lại và bấm Đồng ý.",
  cancelled: "Đồng bộ đã bị huỷ trên điện thoại. Hãy thử lại.",
  phone_busy: "Điện thoại đang đồng bộ với thiết bị khác. Hãy đợi vài phút rồi thử lại.",
  low_storage: "Điện thoại không đủ chỗ trống để đồng bộ.",
  phone_logged_out: "Điện thoại đã đăng xuất khỏi Zalo.",
  download: "Không tải được dữ liệu đồng bộ. Hãy thử lại.",
  decode: "Trang không đọc được dữ liệu nhận về. Hãy thử lại; nếu vẫn lỗi, báo cho đội.",
  connection: "Mất kết nối tới Zalo. Hãy thử lại sau ít phút.",
  stopped: "Đồng bộ đã dừng.",
};

const number = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const date = (day) => day.split("-").reverse().join("/");
const minutes = (seconds) => (seconds >= 90 ? `${Math.ceil(seconds / 60)} phút` : `${seconds} giây`);

const radios = (name, choices, ui) =>
  h(
    "div.choices",
    null,
    Object.entries(choices).map(([value, label]) =>
      h(
        "label",
        null,
        h("input", { type: "radio", name, id: `${name}-${value}`, value, checked: ui.picks[name] === value }),
        label,
      ),
    ),
  );

const doNotDisturb = "Mở sẵn Zalo trên điện thoại, cắm sạc nếu được, và không dùng Zalo trong lúc đồng bộ.";

const troubles = (state) =>
  h(
    "details",
    null,
    h("summary", null, "Gặp trục trặc?"),
    bullets(
      [b("Mã hết hạn: "), "bấm “Lấy mã mới”. Mỗi mã dùng được khoảng 100 giây."],
      !noBox(state) && [b("Quên chọn ô, hoặc chọn nhầm: "), "quét lại bằng mã mới; phiên cũ được đăng xuất trước."],
      [b("Lỡ từ chối đồng bộ: "), "bấm “Đồng bộ lại”, điện thoại sẽ hỏi lần nữa."],
      [b("Điện thoại mất mạng: "), "nối mạng lại, mở Zalo, rồi bấm “Đồng bộ lại”."],
      [b("Tải lại hoặc lỡ đóng trang: "), "mở lại trên cùng trình duyệt, việc đang chạy không bị mất."],
      [b("Đổi máy hoặc mất quyền vào: "), "lấy mã vào trang mới và gửi lại cho đội."],
    ),
  );

function setupView(ui) {
  return [
    h("h2", null, "Chuẩn bị"),
    h("p", null, "Phần này thử lấy tin nhắn cũ từ điện thoại. Khác với lần trước, ở đây anh/chị ", b("bấm Đồng ý"), " trên điện thoại."),
    h("h3", null, "Biết trước để yên tâm"),
    bullets(
      "Trang chỉ giữ tin nhắn trong bộ nhớ để đếm và so sánh, và xoá khi dừng. Kết quả lưu lại chỉ là số lượng.",
      "Nếu tài khoản thử đang mở Zalo Web ở đâu đó, phiên đó sẽ bị đăng xuất.",
      ["Điện thoại có thể hiện ", b("cảnh báo đỏ về thiết bị lạ"), ". Đây là điều dự kiến, cứ làm tiếp."],
      "Chỉ dùng tài khoản thử, không dùng tài khoản đang nối với hub.",
      "Để yên 30 phút, trang tự đăng xuất. Kết quả đã lưu và bước đang làm vẫn còn.",
    ),
    setupForm(ui),
  ];
}

/** Everything that runs by itself. */
function working(state) {
  const { job } = state;
  if (job.phoneAsks) {
    return [
      note("warn", b("Điện thoại đang hỏi. "), "Hãy mở Zalo trên điện thoại và bấm ", b("Đồng ý"), " để đồng bộ, trong vòng 2 phút."),
      h("p.hint", null, "Trang tự đi tiếp khi điện thoại đồng ý."),
    ];
  }
  switch (job.phase) {
    case "qr":
      return [
        job.layer > 1 &&
          note("warn", b("Zalo yêu cầu quét thêm một lần. "), "Mã đã đổi: hãy quét mã mới dưới đây bằng cùng điện thoại."),
        job.image && h("img.qr", { src: job.image, alt: "Mã QR đăng nhập Zalo", width: 264, height: 264 }),
        h("p.waiting", null, `Mã còn dùng được ${job.secondsLeft ?? 0} giây.`),
        scanSteps(state),
        troubles(state),
      ];
    case "scanned":
      return [
        h(
          "div.who",
          null,
          job.avatar && h("img", { src: job.avatar, alt: "", width: 48, height: 48 }),
          h("p", null, "Đã quét bằng tài khoản ", b(job.name ?? ""), ". Nếu không phải tài khoản thử, hãy bấm Từ chối ngay."),
        ),
        note("warn", boxAdvice(state), " Sau đó bấm ", b("Đồng ý"), " đăng nhập."),
      ];
    case "waiting":
      return [
        note("info", `Điện thoại đã gửi danh sách ${number(job.total)} cuộc trò chuyện.`),
        h("p.waiting", null, `Trang đợi thêm ${minutes(job.secondsLeft ?? 0)} rồi mới tải tin, để xem điện thoại có hỏi lại không.`),
        h("p", null, doNotDisturb),
      ];
    case "fetching":
      return [
        h("p.waiting", null, `Đang tải tin: ${number(job.done)}/${number(job.total)} cuộc trò chuyện, ${number(job.messages)} tin.`),
        h("p", null, doNotDisturb),
        h("p.hint", null, "Trong lúc giải mã, trang có thể phản hồi chậm, kể cả nút Dừng."),
      ];
    case "key":
      return [h("p.waiting", null, noBox(state) ? KEY_WAIT_NO_BOX : PHASES.key)];
    default:
      return [h("p.waiting", null, PHASES[job.phase]), job.phase === "listing" && h("p", null, doNotDisturb)];
  }
}

export const PHASES = {
  decoder: "Đang chuẩn bị bộ giải mã…",
  preparing: "Đang lấy mã QR từ Zalo…",
  opening: "Đang đăng nhập…",
  key: "Đã đăng nhập. Đang đợi điện thoại cho phép đồng bộ, tối đa 30 giây…",
  listing: "Đang hỏi điện thoại danh sách cuộc trò chuyện…",
  resolving: "Đang ghép tin với từng cuộc trò chuyện…",
  comparing: "Đang so sánh với tin còn trên máy chủ Zalo và thử mở ảnh cũ. Việc này có thể mất vài phút…",
  logout: "Đang đăng xuất phiên cũ…",
};

const KEY_WAIT_NO_BOX = "Đã đăng nhập. Trang đợi tối đa 30 giây rồi mới hỏi điện thoại; lúc này chưa cần bấm gì.";

function boxAdvice(state) {
  const { step } = state;
  if (noBox(state)) return "Kiểu mã này thường không hiện ô đồng bộ. Nếu điện thoại vẫn hiện, hãy bỏ chọn ô đó.";
  if (step === "B1") return ["Trên điện thoại, ", b("chọn ô “Đồng bộ tin nhắn sang thiết bị này”"), "."];
  if (step === "B4") return ["Trên điện thoại, ", b("bỏ chọn ô đồng bộ"), " nếu có."];
  return "Trên điện thoại, chọn ô đồng bộ nếu có.";
}

const scanSteps = (state) =>
  list(
    "Mở Zalo trên điện thoại bằng tài khoản thử.",
    "Quét mã trên trang này.",
    boxAdvice(state),
    ["Bấm ", b("Đồng ý"), " đăng nhập."],
  );

/** What went wrong, in words that say what to do. */
export function problemNote(problem) {
  if (problem.type === "sync") return note("bad", b("Đồng bộ chưa xong. "), SYNC_ERRORS[problem.error]);
  if (problem.type === "decoder") {
    return note(
      "bad",
      b("Không nạp được bộ giải mã của Zalo. "),
      problem.codegen ? "Hãy dừng ở đây và báo cho đội." : "Hãy thử lại sau ít phút; nếu vẫn lỗi, báo cho đội.",
    );
  }
  const loggedOut = problem.logout === "ok";
  if (problem.outcome === "hub_account_logged_in") {
    return note(
      "bad",
      h("p", null, b("Đây là tài khoản đang nối với hub. "), loggedOut ? "Trang đã đăng xuất ngay, chưa lấy tin nào." : "Trang chưa lấy tin nào, nhưng chưa đăng xuất được."),
      h("p", null, "Kênh Zalo đó trong hub có thể đã bị đăng xuất: hãy quét lại mã QR của kênh trong hub và báo cho đội."),
      !loggedOut && h("p", null, checkDevices("Hãy tự xoá phiên vừa tạo.")),
      h("p", null, "Sau đó chuyển điện thoại sang tài khoản thử rồi lấy mã mới."),
    );
  }
  if (problem.outcome === "login_failed") {
    return note(
      "bad",
      h("p", null, b("Điện thoại đã đồng ý nhưng đăng nhập chưa xong. "), "Hãy lấy mã mới và thử lại."),
      !loggedOut && h("p", null, checkDevices("Có thể còn một phiên dở dang.")),
    );
  }
  if (problem.outcome === "declined") return note("warn", b("Điện thoại đã bấm Từ chối. "), "Phần này cần bấm Đồng ý. Hãy lấy mã mới.");
  if (problem.outcome === "confirm_timeout") return note("warn", b("Đã hết thời gian chờ điện thoại. "), "Hãy lấy mã mới và quét lại.");
  if (problem.outcome === "not_testable") {
    return note("warn", b("Zalo đòi một cách xác minh thiết bị mới mà bản thử chưa làm. "), "Nếu điện thoại còn hỏi, hãy bấm Từ chối.");
  }
  if (problem.outcome === "failed") {
    return note("bad", b("Lần quét bị lỗi. "), "Nếu điện thoại còn hỏi, hãy bấm Từ chối. Kiểm tra mạng của điện thoại rồi lấy mã mới.");
  }
  if (problem.outcome === "wrong_account") {
    return note(
      "bad",
      h("p", null, b("Không đúng tài khoản thử. "), "Hãy bấm ", b("Từ chối"), " trên điện thoại."),
      problem.name && h("p", null, "Zalo báo tài khoản vừa quét là: ", b(problem.name), "."),
      h("p", null, "Trên điện thoại, chuyển sang tài khoản thử rồi lấy mã mới. Nếu tên đã nhập bị sai, bấm “Dừng và đăng xuất” rồi “Làm tiếp” để nhập lại."),
      h("p", null, checkDevices("Nếu lỡ bấm đồng ý:")),
    );
  }
  return OUTCOMES[problem.outcome]({ logout: problem.logout, name: problem.name });
}

const FALLBACK_TEXTS = {
  no_box: "Trang dùng kiểu mã như openzca hiện nay. Ở phần trước, kiểu mã này không hiện ô đồng bộ, nên anh/chị không cần chọn ô nào.",
  cannot_log_in: "Kiểu mã mới không đăng nhập được với tài khoản này, nên trang chuyển sang kiểu mã hiện nay và đồng bộ không chọn ô.",
  b1_failed: "Đồng bộ có chọn ô chưa lấy được tin, nên trang thử cách không chọn ô.",
};

/** Failures that say something about the login itself, not about what the user did. */
const LOGIN_FAILURES = ["not_testable", "failed", "login_failed"];

const stuckNote = (state) =>
  note(
    "bad",
    h("p", null, b("Kiểu mã này không đăng nhập được, và trang không còn kiểu mã nào khác để thử. ")),
    h(
      "p",
      null,
      state.scansLeft > 0 && "Anh/chị có thể lấy mã mới để thử lại. ",
      `Nếu không muốn thử nữa, hãy bấm “${skipLabel(state)}” và báo cho đội; kết quả này cũng có ích.`,
    ),
  );

function loginPanel(state, ui) {
  const { step } = state;
  const again =
    (state.listenerEnded && "Zalo đã ngắt phiên này, có thể vì tài khoản vừa mở Zalo Web ở nơi khác. Hãy đóng Zalo Web rồi đăng nhập lại.") ||
    ((step === "B2" || step === "B3") && "Phiên trước đã đăng xuất. Hãy đăng nhập lại để làm tiếp bước này.");
  const stuck = state.loginStuck && LOGIN_FAILURES.includes(state.problem?.outcome);
  return [
    step === "B4" && state.fallback && note("info", FALLBACK_TEXTS[state.fallback]),
    state.problem && problemNote(state.problem),
    stuck && stuckNote(state),
    again && note("info", again),
    !state.problem && scanSteps(state),
    !state.problem && step !== "B4" && h("p", null, doNotDisturb),
    step === "B4" && !state.problem && h("p", null, noBox(state) ? "Đăng nhập xong, điện thoại" : "Lần này điện thoại", " sẽ hỏi có đồng bộ không. Hãy bấm Đồng ý. ", doNotDisturb),
    state.scansLeft > 0
      ? button(state.problem ? "Lấy mã mới" : state.loggedIn ? "Đăng xuất và lấy mã mới" : "Lấy mã QR", "start", { disabled: ui.busy })
      : note("warn", `Đã quét quá nhiều lần ở bước này. Hãy bấm “${skipLabel(state)}” và báo cho đội.`),
    minor(skipLabel(state), "skip", { disabled: ui.busy }),
    troubles(state),
  ];
}

const fetchedNote = ({ conversations, messages }) =>
  note("good", b("Đã lấy được tin. "), `${number(messages)} tin trong ${number(conversations)} cuộc trò chuyện, 30 ngày gần đây.`);

function syncFailed(state, ui) {
  if (state.v2Silent) {
    return [
      note("bad", b("Điện thoại không trả lời sau hai lần thử. "), "Phần thử lấy tin cũ dừng ở đây; kết quả này cũng có ích."),
      button("Sang bước kết thúc", "next", { disabled: ui.busy }),
    ];
  }
  const leave = state.step === "B1" ? "Chuyển sang cách không chọn ô" : leadsToEnd(state) ? skipLabel(state) : "Bỏ qua, làm tiếp";
  return [
    problemNote(state.problem),
    state.syncsLeft > 0
      ? [button("Đồng bộ lại", "resync", { disabled: ui.busy }), minor(leave, "next", { disabled: ui.busy })]
      : button(leave, "next", { disabled: ui.busy }),
    troubles(state),
  ];
}

function syncStep(state, ui) {
  if (state.keyMissing) {
    return [
      note("warn", b("Điện thoại chưa gửi phép đồng bộ. "), "Thường là do ô “Đồng bộ tin nhắn” chưa được chọn."),
      h("p", null, "Nếu quên chọn ô, hãy quét lại. Nếu chắc chắn đã chọn, cứ đồng bộ tiếp: điện thoại sẽ hỏi thêm một lần."),
      button("Tôi quên chọn ô, quét lại", "start", { disabled: ui.busy }),
      minor("Tôi đã chọn ô, đồng bộ tiếp", "resync", { disabled: ui.busy }),
    ];
  }
  if (state.problem?.type === "sync" && state.loggedIn) return syncFailed(state, ui);
  const done = state.steps.find((s) => s.id === state.step)?.done;
  if (done && state.fetched) {
    return [
      fetchedNote(state.fetched),
      button("Tiếp tục", "next", { disabled: ui.busy }),
      minor("Làm lại bước này", "start", { disabled: ui.busy }),
    ];
  }
  return loginPanel(state, ui);
}

function liveStep(state, ui) {
  if (!state.loggedIn) return loginPanel(state, ui);
  if (state.problem?.type === "sync") return syncFailed(state, ui);
  if (!state.hasHistory) return [note("info", "Cần đồng bộ lại trước khi làm bước này."), button("Lấy mã mới", "start"), minor("Bỏ qua bước này", "skip")];
  const done = state.steps.find((s) => s.id === "B2")?.done;
  return [
    done && note("good", "Đã so sánh xong tin nhắn mới."),
    h("p", null, "Bước này xem tin vừa gửi có khớp với tin lấy từ điện thoại không."),
    note(
      "warn",
      b("Không để tin thử lọt vào hub. "),
      "Người gửi, người anh/chị trả lời và mọi thành viên của nhóm thử đều không được là tài khoản đang nối với hub.",
    ),
    list(
      ["Trên điện thoại, trả lời ", b("hai tin"), " cho người quen, bằng tài khoản thử."],
      [
        "Nếu có một tài khoản Zalo khác: gửi cho tài khoản thử 3 tin chữ, 1 ảnh, 1 sticker, 1 file, và 1 tin chữ trong một nhóm chung. ",
        "Không có thì bỏ qua.",
      ],
      ["Bấm nút dưới đây, rồi bấm ", b("Đồng ý"), " trên điện thoại trong vòng 2 phút."],
    ),
    h("p.waiting", null, `Trang đã nhận: ${number(state.live.out)} tin gửi đi, ${number(state.live.in)} tin đến.`),
    done
      ? [button("Tiếp tục", "next", { disabled: ui.busy }), minor("Đồng bộ lại", "resync", { disabled: ui.busy })]
      : [
          state.syncsLeft > 0 ? button("Đồng bộ lại", "resync", { disabled: ui.busy }) : note("warn", ERRORS.too_many_syncs),
          minor("Bỏ qua bước này", "skip", { disabled: ui.busy }),
        ],
  ];
}

function checkStep(state, ui) {
  if (!state.loggedIn) return loginPanel(state, ui);
  if (state.problem?.type === "sync") {
    return [problemNote(state.problem), button("Thử lại", "check", { disabled: ui.busy }), minor("Bỏ qua bước này", "skip", { disabled: ui.busy })];
  }
  const { shown } = state;
  if (!shown) {
    return [
      h("p", null, "Trang sẽ so tin lấy từ điện thoại với tin còn trên máy chủ Zalo, rồi hiện ba cuộc trò chuyện để anh/chị so với điện thoại."),
      button("Bắt đầu so sánh", "check", { disabled: ui.busy }),
      minor("Bỏ qua bước này", "skip", { disabled: ui.busy }),
    ];
  }
  const complete = shown.every((_, i) => ui.picks[`check-${i}`]);
  return [
    shown.length > 0
      ? h("p", null, "Mở từng cuộc trò chuyện trên điện thoại và đếm số tin của ", b("đúng một ngày"), " được ghi bên dưới.")
      : note("info", "Không có cuộc trò chuyện nào đủ thông tin để so. Hãy bấm tiếp tục."),
    shown.length > 0 && shown.length < 3 && note("info", `Tài khoản này chỉ có ${shown.length} cuộc trò chuyện để so.`),
    shown.map((c, i) =>
      h(
        "fieldset.conversation",
        null,
        h("legend", null, c.name, c.chat === "group" && " (nhóm)"),
        h("p", null, `Ngày ${date(c.day)}: `, b(`${number(c.dayMessages)} tin`), "."),
        h("p.hint", null, `Tất cả ${number(c.messages)} tin, tin cũ nhất ngày ${date(c.oldest)} (chỉ lấy 30 ngày).`),
        radios(`check-${i}`, { match: "Khớp", mismatch: "Không khớp" }, ui),
      ),
    ),
    shown.length > 0 && h("p.hint", null, "Không đếm tin đã thu hồi và dòng thông báo của Zalo. Ảnh gửi cùng lúc: mỗi ảnh tính là một tin."),
    button(shown.length > 0 ? "Lưu và tiếp tục" : "Tiếp tục", "checks", { disabled: !complete || ui.busy }),
    minor("So sánh lại từ đầu", "check", { disabled: ui.busy }),
  ];
}

const logoutNote = (result) =>
  result === null || result === "ok"
    ? note("good", "Trang đã đăng xuất và xoá mọi tin nhắn khỏi bộ nhớ.")
    : note("bad", h("p", null, b("Trang chưa đăng xuất được. "), "Tin nhắn đã xoá khỏi bộ nhớ."), h("p", null, checkDevices("Hãy tự xoá phiên này.")));

function endStep(state, ui) {
  if (state.finished) {
    return [note("good", b("Cảm ơn anh/chị. "), "Kết quả đã được lưu, đội sẽ báo cáo trên Puck. Có thể đóng trang này.")];
  }
  if (!state.loggedOut) {
    const missing = state.steps.filter((s) => !s.done && s.id !== "B5");
    return [
      missing.length > 0 && note("info", "Chưa có kết quả: ", missing.map((s) => stepName(state, s.id)).join(", "), "."),
      h("p", null, "Trang sẽ đăng xuất khỏi tài khoản thử và xoá mọi tin nhắn khỏi bộ nhớ."),
      button("Đăng xuất", "logout", { disabled: ui.busy }),
    ];
  }
  return [
    logoutNote(state.lastLogout),
    h("p", null, checkDevices("Hãy kiểm tra lần cuối.")),
    h(
      "fieldset",
      null,
      h("legend", null, "Danh sách thiết bị đăng nhập đã hết phiên thử chưa?"),
      radios("gone", { yes: "Đã hết", no: "Vẫn còn", unsure: "Không chắc" }, ui),
    ),
    button("Kết thúc", "finish", { disabled: !ui.picks.gone || ui.busy }),
  ];
}

function stoppedView(state, ui) {
  if (state.closing) {
    return [
      h("h2", null, "Đang dừng"),
      note("warn", "Trang đang đăng xuất. Nếu điện thoại còn hỏi điều gì, hãy bấm ", b("Từ chối"), "."),
    ];
  }
  const logout = state.lastLogout && logoutNote(state.lastLogout);
  if (state.finalStop) {
    return [
      h("h2", null, "Đã dừng hẳn"),
      logout,
      note("bad", h("p", null, b(STOP_TEXTS[state.stopped])), h("p", null, "Không thử tiếp với tài khoản này. Hãy báo cho đội trên Puck.")),
    ];
  }
  return [
    h("h2", null, "Đã dừng"),
    logout,
    note("info", STOP_TEXTS[state.stopped], " Các kết quả đã lưu và bước đang làm vẫn còn; tên tài khoản thử cần nhập lại."),
    button("Làm tiếp", "resume", { disabled: ui.busy }),
  ];
}

const VIEWS = { B1: syncStep, B4: syncStep, B2: liveStep, B3: checkStep, B5: endStep };

function stepsList(state, ui) {
  const locked = Boolean(state.job || state.stopped || state.finished || state.loggedOut || state.accountName === null || ui.busy);
  return h(
    "nav.steps",
    { "aria-label": "Các bước" },
    h(
      "ol",
      null,
      state.steps.map((s) => {
        const current = s.id === state.step;
        return h(
          `li${current ? ".current" : ""}${s.done ? ".done" : ""}`,
          null,
          h(
            "button",
            { type: "button", action: "goto", step: s.id, disabled: locked, "aria-current": current ? "step" : null },
            stepName(state, s.id),
            s.done && h("span.tick", null, " ✓"),
          ),
        );
      }),
    ),
  );
}

export function renderPartB(state, ui, error) {
  let body;
  if (state.stopped) body = stoppedView(state, ui);
  else if (state.step === "setup") body = setupView(ui);
  else body = [h("h2", null, stepName(state, state.step)), state.job ? working(state) : VIEWS[state.step](state, ui)];
  return h("div.layout", null, stepsList(state, ui), h("main", null, error, body, !state.stopped && !state.finished && stopBar(ui)));
}
