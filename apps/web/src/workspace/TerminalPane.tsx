/**
 * One session of the workspace daemon: its terminal, the same session as a conversation, or both.
 * The prompt box works in every view; while the agent is busy it fills the session's queue.
 */
import type { DaemonPtySessionView } from "@agentrail/contracts";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { SegmentedControl } from "../components/ui/segmented-control.tsx";
import { type ChatEntry, chatTrail } from "./chat.ts";
import type { StreamState } from "./desktop.ts";
import { inputSender, sendFrame, type WorkspaceHost } from "./host.ts";
import { composer, type PaneMode, STATUS_TEXT, sessionTrust, toggledMode } from "./model.ts";
import {
  type CreateTerminalRenderer,
  domRenderer,
  type TerminalRenderer,
} from "./terminal-renderer.ts";

const MODE_OPTIONS: { value: PaneMode; label: string }[] = [
  { value: "chat", label: "Chat" },
  { value: "terminal", label: "Terminal" },
  { value: "split", label: "Both" },
];
const STATUS_TONE = {
  starting: "info",
  running: "info",
  waiting_input: "warning",
  idle: "neutral",
  exited: "neutral",
} as const;

export type TerminalPaneProps = {
  host: WorkspaceHost;
  session: DaemonPtySessionView;
  mode: PaneMode;
  onMode: (mode: PaneMode) => void;
  /** The pane with the keyboard: its terminal takes the focus. */
  active?: boolean;
  onChanged?: () => void;
  /** Draws the terminal. The default needs no packages; see terminal-renderer.ts. */
  createRenderer?: CreateTerminalRenderer;
};

export function TerminalPane({
  host,
  session,
  mode,
  onMode,
  active = false,
  onChanged,
  createRenderer = domRenderer,
}: TerminalPaneProps) {
  const { id, title } = session;
  const surface = useRef<HTMLDivElement>(null);
  const renderer = useRef<TerminalRenderer>(undefined);
  const [stream, setStream] = useState<StreamState>("connecting");
  const [problem, setProblem] = useState("");
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [fullScreen, setFullScreen] = useState(false);
  const [finding, setFinding] = useState(false);
  // A new trail for each session, kept while the view changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: the session is what it is for
  const trail = useMemo(() => chatTrail(), [id]);
  const ended = session.status === "exited";

  const printedAt = { cols: session.cols, rows: session.rows };
  const latest = useRef({ title, onChanged, printedAt });
  latest.current = { title, onChanged, printedAt };

  // One stream for both views. It starts again with the pane, and the daemon sends a snapshot.
  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    let waiting = 0;
    const read = () => {
      waiting = 0;
      setEntries(trail.entries());
      setFullScreen(trail.fullScreen);
    };
    let size = "";
    let first: typeof printedAt | undefined = latest.current.printedAt;
    const view = createRenderer(
      element,
      {
        onInput: inputSender(host, id, (error) => setProblem(error ?? "")),
        onResize(next) {
          trail.resize(next);
          if (size === `${next.cols}x${next.rows}`) return;
          size = `${next.cols}x${next.rows}`;
          void sendFrame(host, { kind: "resize", sessionId: id, ...next });
        },
      },
      `Terminal input for ${latest.current.title}`,
    );
    renderer.current = view;
    const stop = host.daemon.stream(id, {
      onState: setStream,
      onFrame(frame) {
        if (frame.kind === "snapshot") {
          // This pane may already have changed the size the text was printed for
          const printed = first ?? { cols: frame.session.cols, rows: frame.session.rows };
          first = undefined;
          view.replay(frame.data, printed);
          trail.replay(frame.data, printed);
        } else if (frame.kind === "output") {
          view.write(frame.data);
          trail.write(frame.data);
        } else if (frame.kind === "error") setProblem(frame.message);
        else if (frame.kind === "status" || frame.kind === "exit") latest.current.onChanged?.();
        if (!waiting) waiting = window.setTimeout(read, 80);
      },
    });
    return () => {
      stop();
      clearTimeout(waiting);
      view.dispose();
      renderer.current = undefined;
    };
  }, [host, id, trail, createRenderer]);

  const shown = mode !== "chat";
  useEffect(() => {
    if (active && shown) renderer.current?.focus();
  }, [active, shown]);

  const interrupt = async () => {
    const result = await sendFrame(host, { kind: "interrupt", sessionId: id });
    setProblem(result.ok ? "" : result.error);
  };

  return (
    <section className="ws-session" aria-label={title} data-mode={mode}>
      <header className="ws-session__bar">
        <Badge tone={STATUS_TONE[session.status]} dot live={session.status === "running"}>
          {STATUS_TEXT[session.status]}
        </Badge>
        <span
          className="ws-mode"
          data-mode={session.mode}
          data-trust={session.trustTier}
          title={sessionTrust(session).detail}
        >
          {sessionTrust(session).label}
        </span>
        <span className="ws-session__path" title={session.worktreePath}>
          {session.branch ?? session.worktreePath}
        </span>
        {stream === "reconnecting" && <span className="sf-muted">Reconnecting…</span>}
        <span className="ws-grow" />
        {shown && (
          <Button size="sm" variant="ghost" onClick={() => setFinding(!finding)}>
            Find
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={ended}
          title="Stops what is running, like Ctrl+C. The next queued prompt is sent then."
          onClick={() => void interrupt()}
        >
          Interrupt
        </Button>
        <SegmentedControl<PaneMode>
          size="sm"
          options={MODE_OPTIONS}
          value={mode}
          onChange={onMode}
          aria-label="Session view"
        />
      </header>
      {finding && shown && (
        <FindBar
          search={(query, step) => renderer.current?.search(query, step) ?? { index: 0, total: 0 }}
          onClose={() => {
            renderer.current?.search("");
            setFinding(false);
            renderer.current?.focus();
          }}
        />
      )}
      <div className="ws-session__views">
        {mode !== "terminal" && (
          <ChatTrail
            entries={entries}
            fullScreen={fullScreen}
            onTerminal={() => onMode(toggledMode("chat"))}
          />
        )}
        {/* Stays mounted in the chat view, so going back shows everything at once */}
        <div className="ws-term" ref={surface} hidden={!shown} data-testid="terminal" />
      </div>
      {problem && (
        <p className="ws-problem" role="alert">
          {problem}
        </p>
      )}
      <PromptBar
        session={session}
        onSend={async (prompt) => {
          const result = await sendFrame(host, { kind: "queue_prompt", sessionId: id, prompt });
          setProblem(result.ok ? "" : result.error);
          if (result.ok) {
            trail.prompt(prompt);
            setEntries(trail.entries());
            onChanged?.();
          }
          return result.ok;
        }}
      />
    </section>
  );
}

export function ChatTrail({
  entries,
  fullScreen,
  onTerminal,
}: {
  entries: readonly ChatEntry[];
  fullScreen: boolean;
  onTerminal: () => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const size = entries.length + (entries.at(-1)?.text.length ?? 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new text scrolls into view
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [size]);
  return (
    <div className="ws-chat">
      {fullScreen ? (
        <p className="sf-muted">
          This program draws its own full-screen interface.{" "}
          <button type="button" className="ws-link" onClick={onTerminal}>
            Show the terminal
          </button>
        </p>
      ) : entries.length === 0 ? (
        <p className="sf-muted">No output yet.</p>
      ) : (
        <ol className="ws-chat__entries">
          {entries.map((entry) => (
            <li key={entry.id} data-from={entry.from}>
              <span className="ws-chat__from">{entry.from === "you" ? "You" : "Output"}</span>
              <pre>{entry.text}</pre>
            </li>
          ))}
        </ol>
      )}
      <div ref={end} />
    </div>
  );
}

export function PromptBar({
  session,
  onSend,
}: {
  session: Pick<DaemonPtySessionView, "status" | "queuedPrompts" | "harness">;
  onSend: (prompt: string) => Promise<boolean>;
}) {
  const field = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const { action, button, hint } = composer(session);
  const submit = async () => {
    const prompt = text.trim();
    if (!prompt || busy || action === "none") return;
    setBusy(true);
    const sent = await onSend(prompt);
    setBusy(false);
    if (sent) setText("");
  };
  return (
    <form
      className="ws-prompt"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={field} className="ws-sr">
        {session.harness ? "Prompt for the agent" : "Command"}
      </label>
      <textarea
        id={field}
        rows={1}
        value={text}
        maxLength={16_384}
        disabled={action === "none"}
        placeholder={session.harness ? "Tell the agent what to do next" : "Run a command"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <Button type="submit" size="sm" disabled={busy || action === "none" || !text.trim()}>
        {button}
      </Button>
      <p className="ws-prompt__hint" aria-live="polite">
        {hint}
      </p>
    </form>
  );
}

function FindBar({
  search,
  onClose,
}: {
  search: (query: string, step?: 1 | -1) => { index: number; total: number };
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState({ index: 0, total: 0 });
  return (
    <search className="ws-find">
      <input
        // The bar opens on request, to type into
        // biome-ignore lint/a11y/noAutofocus: as above
        autoFocus
        aria-label="Find in terminal"
        placeholder="Find in terminal"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setAt(search(e.target.value));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") setAt(search(query, e.shiftKey ? 1 : -1));
          else if (e.key === "Escape") onClose();
        }}
      />
      <span className="sf-muted" aria-live="polite">
        {query ? `${at.index} of ${at.total}` : ""}
      </span>
      <Button size="sm" variant="ghost" onClick={() => setAt(search(query, -1))}>
        Previous
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setAt(search(query, 1))}>
        Next
      </Button>
      <Button size="sm" variant="ghost" onClick={onClose}>
        Close
      </Button>
    </search>
  );
}
