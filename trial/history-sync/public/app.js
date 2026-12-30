import { QUESTIONS, render } from "./view.js";

const POLL_MS = 1500;
const root = document.getElementById("app");
const small = matchMedia("(max-width: 760px), (hover: none) and (pointer: coarse)");

const ui = { answers: {}, picks: {}, phone: null, version: "", name: "", error: null, busy: false, smallScreen: small.matches };
let state = null;
let shown = "";
let draftFor = null;

// Unsaved answers survive a reload. They are fixed choices; the account name is never stored.
const DRAFT = "trial-answers";
try {
  const saved = JSON.parse(sessionStorage.getItem(DRAFT) ?? "null");
  if (saved) {
    ui.answers = saved.answers;
    draftFor = saved.step;
  }
} catch {
  // no draft
}
const saveDraft = () => sessionStorage.setItem(DRAFT, JSON.stringify({ step: draftFor, answers: ui.answers }));

function build(node) {
  if (typeof node !== "object") return document.createTextNode(String(node));
  const element = document.createElement(node.tag);
  if (node.class) element.className = node.class;
  for (const [name, value] of Object.entries(node.props)) {
    if (value === null || value === undefined || value === false) continue;
    if (name === "action") element.addEventListener("click", () => run(node.props));
    else if (name === "init") element.value = value;
    else if (name === "checked" || name === "disabled") element[name] = true;
    else if (name !== "step" && name !== "reason") element.setAttribute(name, String(value));
  }
  if (node.tag === "img") element.referrerPolicy = "no-referrer";
  element.append(...node.children.map(build));
  return element;
}

function draw() {
  const tree = render(state, ui);
  // `init` is left out: typing must not rebuild the field, that breaks Vietnamese input methods.
  const key = JSON.stringify(tree, (name, value) => (name === "init" ? undefined : value));
  if (key === shown) return;
  shown = key;
  const focused = document.activeElement?.id;
  const open = [...root.querySelectorAll("details")].map((d) => d.open);
  root.replaceChildren(build(tree));
  root.querySelectorAll("details").forEach((d, i) => (d.open = open[i] ?? false));
  if (focused) document.getElementById(focused)?.focus();
}

root.addEventListener("input", (event) => {
  const { name, value, type } = event.target;
  if (type === "radio") {
    if (name === "phone") ui.phone = value;
    else if (QUESTIONS.some((q) => q.id === name)) {
      ui.answers = { ...ui.answers, [name]: value };
      saveDraft();
    }
    else ui.picks = { ...ui.picks, [name]: value };
    draw();
  } else if (name === "version" || name === "name") ui[name] = value;
});

function accept(next) {
  const step = next.trial?.step ?? null;
  // Each step starts with empty answers.
  if (step && step !== draftFor) {
    ui.answers = {};
    ui.picks = {};
    draftFor = step;
    saveDraft();
  }
  if (next.trial && step === "setup" && state?.trial?.step !== "setup") {
    ui.phone ??= next.trial.phone;
    ui.version ||= next.trial.zaloVersion ?? "";
  }
  state = next;
}

async function call(path, body) {
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body && JSON.stringify(body),
    cache: "no-store",
  });
  const answer = await response.json();
  if (!response.ok) throw Object.assign(new Error("refused"), { code: answer.error });
  return answer;
}

let latest = 0;
async function refresh() {
  const mine = ++latest;
  try {
    const next = await call("/api/state");
    if (mine !== latest) return;
    accept(next);
    if (ui.error === "offline") ui.error = null;
  } catch (error) {
    if (mine !== latest) return;
    ui.error = error.code ?? "offline";
  }
  draw();
}

const BODIES = {
  pair: () => ({}),
  setup: () => ({ type: "setup", phone: ui.phone, version: ui.version, name: ui.name }),
  answer: () => ({ type: "answer", answers: ui.answers }),
  goto: (props) => ({ type: "goto", step: props.step }),
  checks: () => ({ type: "checks", answers: state.trial.shown.map((_, i) => ui.picks[`check-${i}`]) }),
  finish: () => ({ type: "finish", gone: ui.picks.gone }),
  report: (props) => ({ type: "report", reason: props.reason }),
};

async function run(props) {
  if (ui.busy) return;
  ui.error = null;
  if (props.action === "setup" && !ui.phone) {
    ui.error = "choose_phone";
    return draw();
  }
  ui.busy = true;
  latest++; // an answer still on its way is older than this action
  draw();
  try {
    const body = BODIES[props.action]?.(props) ?? { type: props.action };
    const next = await call(props.action === "pair" ? "/api/pair" : "/api/action", body);
    if (props.action === "start") {
      ui.answers = {};
      saveDraft();
    }
    if (props.action === "check") ui.picks = {};
    if (props.action === "answer") draftFor = null;
    if (props.action === "setup") ui.name = "";
    accept(next);
    scrollTo({ top: 0 });
  } catch (error) {
    ui.error = error.code ?? "offline";
  }
  ui.busy = false;
  draw();
  if (ui.error) {
    const kept = ui.error;
    await refresh();
    ui.error = kept;
    draw();
  }
}

small.addEventListener("change", () => {
  ui.smallScreen = small.matches;
  draw();
});

async function poll() {
  if (!ui.busy) await refresh();
  setTimeout(poll, POLL_MS);
}
void poll();
