/**
 * A run's previews (ADR-0020 §1–§4): the app its agent is building, served from the worker while
 * the attempt's lease lives. Each opens in a new tab, never in a frame (the preview gate sends
 * `frame-ancestors 'none'`), and without an opener or a referrer: the preview is the sandbox's
 * page, not the factory's.
 *
 * Includes "Design Mode" visual element feedback: copy a one-line DOM picker snippet
 * into the preview tab, click any element to capture its selector/bounds/computed CSS, and send
 * structured visual feedback straight to the agent as guidance.
 */
import type { PreviewView } from "@agentrail/contracts";
import { useId, useMemo, useState } from "react";
import { useOptionalFactory } from "../../data/react.tsx";
import { relative } from "../../lib/format.ts";
import {
  DESIGN_MODE_PICKER_SNIPPET,
  formatDesignFeedbackMarkdown,
  parseDesignCapture,
} from "../../model/design-mode.ts";
import { safePreviewUrl } from "../../model/session.ts";
import { Section } from "../bits.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { toast } from "../ui/toaster.tsx";

const stageName = (s: PreviewView["stage"]) =>
  `${s.id}${s.branch ? ` · branch ${s.branch}` : ""}${s.attempt > 1 ? ` · attempt ${s.attempt}` : ""}`;

export function Previews({
  previews,
  running,
  now,
  error,
  runId,
  canGuide = false,
}: {
  previews: readonly PreviewView[];
  /** An agent attempt runs now (a preview lives only as long as its lease) */
  running: boolean;
  now: number;
  error?: string | undefined;
  /** Optional run id enabling Design Mode visual feedback dispatch. */
  runId?: string;
  /** True when the viewer is permitted to send guidance to this run. */
  canGuide?: boolean;
}) {
  const client = useOptionalFactory()?.client;
  const [designOpen, setDesignOpen] = useState(false);
  const [captureInput, setCaptureInput] = useState("");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const captureId = useId();
  const noteId = useId();

  const open = previews
    .map((p) => ({ p, href: safePreviewUrl(p.url) }))
    .filter((x): x is { p: PreviewView; href: string } => x.href !== undefined);

  const parsedCapture = useMemo(
    () => (captureInput.trim() ? parseDesignCapture(captureInput) : null),
    [captureInput],
  );

  const copyPicker = async () => {
    try {
      await navigator.clipboard.writeText(DESIGN_MODE_PICKER_SNIPPET);
      toast.success("Design Mode picker copied", {
        description:
          "Open the preview tab's DevTools console, paste and press Enter, then click any element.",
      });
    } catch {
      toast.info("Copy manually from the snippet preview", {
        description: "Clipboard access was blocked by the browser.",
      });
    }
  };

  const sendFeedback = async () => {
    if (!client || !runId || !parsedCapture?.ok || !note.trim()) return;
    setSending(true);
    const text = formatDesignFeedbackMarkdown(parsedCapture.value, note, open[0]?.href);
    const res = await client.act(runId, {
      kind: "guide",
      text,
      ...(running ? { live: "next_turn" as const } : {}),
    });
    setSending(false);
    if (!res.ok) {
      toast.error("Couldn't send visual feedback", { description: res.error });
      return;
    }
    setCaptureInput("");
    setNote("");
    setDesignOpen(false);
    toast.success("Visual feedback sent to agent", {
      description: `Targeted ${parsedCapture.value.selector}`,
    });
  };

  return (
    <Section
      title="Preview"
      aside={
        open.length > 0 && client && runId && canGuide ? (
          <Button
            size="sm"
            variant={designOpen ? "secondary" : "ghost"}
            onClick={() => setDesignOpen((v) => !v)}
          >
            {designOpen ? "Close Design Mode" : "Design Mode"}
          </Button>
        ) : undefined
      }
    >
      {open.length > 0 ? (
        <ul className="sf-plain sf-previews" data-previews>
          {open.map(({ p, href }) => (
            <li key={p.previewId} data-preview={p.previewId}>
              <a href={href} target="_blank" rel="noopener noreferrer" data-preview-link>
                Open the preview
              </a>{" "}
              <span className="sf-muted">
                of {stageName(p.stage)} · port {p.port} · opened{" "}
                <time dateTime={p.openedAt}>{relative(Date.parse(p.openedAt), now)}</time>
              </span>
              <br />
              <code className="sf-muted">{href}</code>
            </li>
          ))}
        </ul>
      ) : (
        <p className="sf-muted" data-no-preview>
          {error
            ? `Couldn't read the previews: ${error}`
            : running
              ? "No preview is open. A run gets one when its runner declares a preview port and its sandbox can expose it."
              : "No preview: a preview lives only while an agent attempt runs."}
        </p>
      )}
      {open.length > 0 && (
        <p className="sf-muted">
          It opens in a new tab, for people who may read this run, and closes when the attempt ends.
          What you do in it changes the sandbox, not the change: only what the agent pushes is
          checked and approved.
        </p>
      )}

      {designOpen && open.length > 0 && runId && canGuide && (
        <div
          data-design-mode
          style={{
            marginTop: "0.75rem",
            padding: "0.85rem",
            borderRadius: "var(--sf-radius)",
            border: "1px solid var(--sf-border)",
            background: "var(--sf-surface)",
          }}
          className="sf-stack"
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.5rem",
            }}
          >
            <div>
              <strong>Design Mode · Visual Element Feedback</strong>
              <p className="sf-muted" style={{ margin: "0.15rem 0 0", fontSize: "0.85rem" }}>
                1. Copy the element picker snippet and run it in the preview tab&apos;s DevTools
                console. 2. Click any UI element to copy its DOM/CSS capture, then paste it below.
              </p>
            </div>
            <Button size="sm" variant="secondary" onClick={() => void copyPicker()}>
              Copy picker snippet
            </Button>
          </div>

          <div>
            <label
              htmlFor={captureId}
              style={{ display: "block", fontSize: "0.8rem", fontWeight: 600 }}
            >
              Captured element JSON (or CSS selector)
            </label>
            <textarea
              id={captureId}
              rows={3}
              value={captureInput}
              onChange={(e) => setCaptureInput(e.target.value)}
              placeholder='Paste Design Mode JSON capture or a selector like button[data-testid="submit"]'
              style={{
                width: "100%",
                marginTop: "0.3rem",
                padding: "0.5rem",
                fontFamily: "var(--sf-mono)",
                fontSize: "0.8rem",
                borderRadius: "var(--sf-radius)",
                border: "1px solid var(--sf-border)",
                background: "var(--sf-tray)",
                color: "var(--sf-ink)",
              }}
            />
            {parsedCapture && !parsedCapture.ok && (
              <p role="alert" className="sf-ops-warning" style={{ margin: "0.25rem 0 0" }}>
                {parsedCapture.error}
              </p>
            )}
            {parsedCapture?.ok && (
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: "0.35rem",
                  marginTop: "0.35rem",
                  alignItems: "center",
                }}
              >
                <Badge tone="info">{parsedCapture.value.selector}</Badge>
                {parsedCapture.value.tagName && (
                  <Badge tone="neutral">&lt;{parsedCapture.value.tagName}&gt;</Badge>
                )}
                {parsedCapture.value.rect && (
                  <Badge tone="neutral">
                    {parsedCapture.value.rect.width}×{parsedCapture.value.rect.height}px
                  </Badge>
                )}
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor={noteId}
              style={{ display: "block", fontSize: "0.8rem", fontWeight: 600 }}
            >
              What should the agent change?
            </label>
            <textarea
              id={noteId}
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Increase padding to 12px and align the primary CTA with the card header."
              style={{
                width: "100%",
                marginTop: "0.3rem",
                padding: "0.5rem",
                fontFamily: "var(--sf-font)",
                fontSize: "0.875rem",
                borderRadius: "var(--sf-radius)",
                border: "1px solid var(--sf-border)",
                background: "var(--sf-tray)",
                color: "var(--sf-ink)",
              }}
            />
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
            <Button size="sm" variant="ghost" onClick={() => setDesignOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={sending || !parsedCapture?.ok || note.trim().length === 0}
              onClick={() => void sendFeedback()}
            >
              {sending ? "Sending…" : "Send visual feedback to agent"}
            </Button>
          </div>
        </div>
      )}
    </Section>
  );
}
