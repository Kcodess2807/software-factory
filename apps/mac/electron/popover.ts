/** The menu bar popover's page: draws the model from ../src/tray-popover.ts. */
import type { AgentrailPopover } from "../src/bridge.ts";
import type { PopoverModel } from "../src/tray-popover.ts";

const api = (window as unknown as { agentrailPopover: AgentrailPopover }).agentrailPopover;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Text only, never markup: titles come from issues, branches and terminals. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { text?: string; className?: string; tone?: string } = {},
  ...children: Node[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.text !== undefined) node.textContent = props.text;
  if (props.className) node.className = props.className;
  if (props.tone) node.dataset.tone = props.tone;
  node.append(...children);
  return node;
}

type Row = { id: string; title: string; detail: string; tag: string; tone: string; route: string };

function list(into: HTMLElement, rows: Row[], more: number, empty: string, allRoute: string) {
  const focused = into.contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset.row
    : undefined;
  if (rows.length === 0) {
    into.replaceChildren(el("p", { text: empty, className: "muted" }));
    return;
  }
  const items = rows.map((row) => {
    const button = el(
      "button",
      {},
      el("span", { className: "dot", tone: row.tone }),
      el("strong", { text: row.title }),
      el("span", { text: row.tag, className: "tag" }),
      el("small", { text: row.detail }),
    );
    button.type = "button";
    button.dataset.row = row.id;
    button.addEventListener("click", () => void api.open(row.route));
    return el("li", {}, button);
  });
  if (more > 0) {
    const button = el("button", {}, el("span"), el("strong", { text: `${more} more…` }));
    button.type = "button";
    button.addEventListener("click", () => void api.open(allRoute));
    items.push(el("li", {}, button));
  }
  into.replaceChildren(el("ul", {}, ...items));
  // An update must not throw the keyboard user back to the top.
  if (focused) into.querySelector<HTMLElement>(`[data-row="${CSS.escape(focused)}"]`)?.focus();
}

const health = (into: HTMLElement, { tone, text }: { tone: string; text: string }) =>
  into.replaceChildren(el("span", { className: "dot", tone }), el("span", { text }));

let canLaunch = false;
let activeHostId = "local";

function render(model: PopoverModel) {
  const { count } = model.needsYou;
  $("needs-title").textContent = count ? `Needs you (${count})` : "Needs you";
  list(
    $("needs"),
    model.needsYou.items.map((i) => ({ ...i, tag: i.kind, tone: "attention" })),
    model.needsYou.more,
    count === undefined ? "Not connected" : "Nothing needs you",
    "/",
  );
  const { active } = model.sessions;
  $("sessions-title").textContent = active ? `Running sessions (${active})` : "Running sessions";
  list(
    $("sessions"),
    model.sessions.items.map((s) => ({
      id: s.id,
      title: s.title,
      detail: [
        s.detail,
        s.modeLabel,
        s.unread > 0 ? `${s.unread} unread` : "",
        s.queued > 0 ? `${s.queued} queued` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      tag: s.status,
      tone: s.tone,
      route: s.route,
    })),
    model.sessions.more,
    "No terminals are running",
    "/workspace",
  );

  const hosts = $<HTMLSelectElement>("hosts");
  activeHostId = model.hosts.find((h) => h.active)?.id ?? activeHostId;
  if (document.activeElement !== hosts) {
    const groups = [...new Set(model.hosts.map((h) => h.group))].map((name) => {
      const group = el("optgroup");
      group.label = name;
      for (const host of model.hosts.filter((h) => h.group === name)) {
        const option = el("option", { text: host.label });
        option.value = host.id;
        option.selected = host.active;
        if (host.detail) option.title = host.detail;
        group.append(option);
      }
      return group;
    });
    hosts.replaceChildren(...groups);
  }
  const signInBtn = $<HTMLButtonElement>("sign-in");
  signInBtn.hidden = model.hosted?.signedIn === true;

  canLaunch = model.quickLaunch.enabled;
  const task = $<HTMLTextAreaElement>("task");
  task.placeholder = model.quickLaunch.hint;
  task.disabled = !canLaunch;
  $<HTMLButtonElement>("start").disabled = !canLaunch;
  health($("engine"), model.health.engine);
  health($("daemon"), model.health.daemon);
  $("keeps").textContent = model.keepsRunning ?? "";
}

$("launch").addEventListener("submit", async (event) => {
  event.preventDefault();
  const task = $<HTMLTextAreaElement>("task");
  const start = $<HTMLButtonElement>("start");
  const status = $("launch-status");
  if (!canLaunch || !task.value.trim()) return;
  start.disabled = true;
  status.className = "muted";
  status.textContent = "Starting…";
  const result = await api.launch(task.value);
  start.disabled = !canLaunch;
  status.className = result.ok ? "muted" : "error";
  status.textContent = result.ok ? "Task started" : result.error;
  if (result.ok) task.value = "";
});
$("task").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $<HTMLFormElement>("launch").requestSubmit();
  }
});
$("hosts").addEventListener("change", (event) => {
  const select = event.target as HTMLSelectElement;
  const chosen = select.value;
  if (chosen === "connect:hosted") select.value = activeHostId;
  void api.switchHost(chosen);
  select.blur();
});
$("sign-in").addEventListener("click", () => void api.signIn());
$("open").addEventListener("click", () => void api.open());
$("quit").addEventListener("click", () => void api.quit());
window.addEventListener("focus", () => $("task").focus());

api.onModel(render);
void api.model().then(render);
