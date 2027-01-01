import type { AgentrailDesktop } from "../src/bridge.ts";

type Picker = {
  recent(): Promise<string[]>;
  browse(): Promise<string | undefined>;
  pathForFile(file: File): string;
  addRepoPath: AgentrailDesktop["repos"]["addRepoPath"];
};

const picker = (window as unknown as { agentrailPicker: Picker }).agentrailPicker;
const path = document.getElementById("path") as HTMLInputElement;
const recent = document.getElementById("recent") as HTMLSelectElement;
const error = document.getElementById("status") as HTMLElement;

function choose(value?: string) {
  if (value) path.value = value;
  error.textContent = "";
  path.focus();
}

choose(new URLSearchParams(location.search).get("path") ?? "");
void picker.recent().then((paths) => {
  for (const root of paths) recent.add(new Option(root, root));
  if (!paths.length) {
    recent.disabled = true;
    recent.replaceChildren(new Option("No recent worktrees", ""));
  }
});
recent.addEventListener("change", () => choose(recent.value));
document
  .getElementById("browse")
  ?.addEventListener("click", async () => choose(await picker.browse()));
document.getElementById("cancel")?.addEventListener("click", () => window.close());
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => {
  event.preventDefault();
  const file = event.dataTransfer?.files[0];
  if (file) choose(picker.pathForFile(file));
});
document.getElementById("repository")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const result = await picker.addRepoPath(path.value);
  if (!result.ok) error.textContent = result.error;
});
