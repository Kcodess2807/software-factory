/**
 * Inline diff annotations: the review component.
 *
 * Click any line in a file diff to anchor a Markdown comment, collect comments across multiple
 * files, and submit the entire batch in one shot as either a formal `request_changes` approval
 * decision (with structured `PlanComment[]`) or live agent guidance.
 */
import { useId, useMemo, useState } from "react";
import { useCaps, useFactory } from "../../data/react.tsx";
import {
  type DiffAnnotation,
  formatAnnotationsGuidance,
  formatAnnotationsSummary,
  parseUnifiedDiff,
  toPlanComments,
} from "../../model/diff-annotations.ts";
import type { FileChange, RunDetail } from "../../model/types.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { toast } from "../ui/toaster.tsx";

type DraftTarget = {
  path: string;
  line: number;
  snippet: string;
  editingId?: string;
};

export function AnnotatableDiffView({
  run,
  files,
}: {
  run: RunDetail;
  files: readonly FileChange[];
}) {
  const { client } = useFactory();
  const caps = useCaps(run.requesterId);
  const composerId = useId();
  const [annotations, setAnnotations] = useState<DiffAnnotation[]>([]);
  const [target, setTarget] = useState<DraftTarget | null>(null);
  const [draftText, setDraftText] = useState("");
  const [busy, setBusy] = useState<"changes" | "guide" | null>(null);

  const openApproval = useMemo(
    () => run.approvalViews?.findLast((a) => a.status === "open"),
    [run.approvalViews],
  );
  const canRequestChanges =
    caps.decide &&
    Boolean(run.artifact?.hash) &&
    (openApproval ? openApproval.viewer.canDecide : run.state === "awaiting_approval");
  const canGuide = caps.actions.has("guide");

  const startComposer = (
    path: string,
    line: number,
    snippet: string,
    existing?: DiffAnnotation,
  ) => {
    setTarget({
      path,
      line,
      snippet,
      ...(existing ? { editingId: existing.id } : {}),
    });
    setDraftText(existing?.text ?? "");
  };

  const saveDraft = () => {
    if (!target) return;
    const text = draftText.trim();
    if (!text) return;
    if (target.editingId) {
      setAnnotations((prev) => prev.map((a) => (a.id === target.editingId ? { ...a, text } : a)));
    } else {
      const id = `${target.path}:${target.line}:${Date.now()}`;
      setAnnotations((prev) => [
        ...prev,
        { id, path: target.path, line: target.line, text, snippet: target.snippet },
      ]);
    }
    setTarget(null);
    setDraftText("");
  };

  const removeAnnotation = (id: string) => {
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
  };

  const submitRequestChanges = async () => {
    if (annotations.length === 0 || !run.artifact?.hash) return;
    setBusy("changes");
    const comments = toPlanComments(annotations);
    const reason = formatAnnotationsSummary(annotations);
    const res = await client.decide({
      runId: run.id,
      decision: "request_changes",
      artifactHash: run.artifact.hash,
      reason,
      comments,
      ...(openApproval
        ? { approvalId: openApproval.approvalId, bindsTo: openApproval.bindsTo }
        : {}),
    });
    setBusy(null);
    if (!res.ok) {
      toast.error("Couldn't send change request", { description: res.error });
      return;
    }
    setAnnotations([]);
    setTarget(null);
    toast.success("Change request sent", {
      description: `Attached ${comments.length} inline diff ${comments.length === 1 ? "comment" : "comments"}.`,
    });
  };

  const submitGuidance = async () => {
    if (annotations.length === 0) return;
    setBusy("guide");
    const text = formatAnnotationsGuidance(annotations);
    const res = await client.act(run.id, { kind: "guide", text });
    setBusy(null);
    if (!res.ok) {
      toast.error("Couldn't send guidance", { description: res.error });
      return;
    }
    setAnnotations([]);
    setTarget(null);
    toast.success("Guidance sent to agent", {
      description: `Dispatched ${annotations.length} inline diff ${annotations.length === 1 ? "annotation" : "annotations"}.`,
    });
  };

  return (
    <div className="sf-stack" data-annotatable-diffs>
      <div
        className="sf-ops-strip"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.75rem",
        }}
      >
        <div>
          <strong>Inline diff review</strong>{" "}
          <span className="sf-muted">
            Click any line number to add a comment, then send them as a batch.
          </span>
        </div>
        {annotations.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.5rem" }}>
            <Badge tone="info">{annotations.length} queued</Badge>
            {canRequestChanges && (
              <Button
                size="sm"
                variant="primary"
                disabled={busy !== null}
                onClick={() => void submitRequestChanges()}
              >
                {busy === "changes" ? "Sending…" : `Request changes (${annotations.length})`}
              </Button>
            )}
            {canGuide && (
              <Button
                size="sm"
                variant={canRequestChanges ? "secondary" : "primary"}
                disabled={busy !== null}
                onClick={() => void submitGuidance()}
              >
                {busy === "guide" ? "Sending…" : `Send as guidance (${annotations.length})`}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => {
                setAnnotations([]);
                setTarget(null);
              }}
            >
              Clear
            </Button>
          </div>
        )}
      </div>

      {files.map((file) => {
        const parsed = parseUnifiedDiff(file.diff ?? "");
        const fileAnns = annotations.filter((a) => a.path === file.path);
        return (
          <figure key={file.path} className="sf-diff" data-diff-file={file.path}>
            <figcaption
              className="sf-diff__head"
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
            >
              <span>{file.path}</span>
              {fileAnns.length > 0 && (
                <Badge tone="info">
                  {fileAnns.length} {fileAnns.length === 1 ? "comment" : "comments"}
                </Badge>
              )}
            </figcaption>
            <div className="sf-diff__code" style={{ padding: 0 }}>
              {parsed.map((line) => {
                const lineAnns =
                  line.anchorLine !== undefined
                    ? fileAnns.filter((a) => a.line === line.anchorLine)
                    : [];
                const isComposingHere =
                  target !== null &&
                  target.path === file.path &&
                  line.anchorLine !== undefined &&
                  target.line === line.anchorLine;
                const dataKind = line.kind === "ctx" ? undefined : line.kind;

                return (
                  <div key={line.key}>
                    <div
                      className="sf-diff__line"
                      data-kind={dataKind}
                      style={{ display: "flex", alignItems: "baseline", gap: "0.5rem" }}
                    >
                      {line.anchorLine !== undefined ? (
                        <button
                          type="button"
                          aria-label={`Comment on ${file.path} line ${line.anchorLine}`}
                          onClick={() =>
                            startComposer(
                              file.path,
                              line.anchorLine as number,
                              line.text.replace(/^[+-]/, ""),
                            )
                          }
                          style={{
                            minWidth: "3.5rem",
                            textAlign: "right",
                            background: "transparent",
                            border: "none",
                            color: "var(--sf-muted)",
                            cursor: "pointer",
                            fontFamily: "var(--sf-mono)",
                            fontSize: "0.75rem",
                            padding: "0 0.25rem",
                            flexShrink: 0,
                          }}
                          title={`Add inline comment on line ${line.anchorLine}`}
                        >
                          +{line.anchorLine}
                        </button>
                      ) : (
                        <span
                          style={{
                            minWidth: "3.5rem",
                            display: "inline-block",
                            flexShrink: 0,
                          }}
                        />
                      )}
                      <span
                        style={{
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                          flex: 1,
                        }}
                      >
                        {line.text || " "}
                      </span>
                    </div>

                    {lineAnns.map((ann) => (
                      <div
                        key={ann.id}
                        data-diff-annotation={ann.id}
                        style={{
                          margin: "0.25rem 0.75rem 0.5rem 4rem",
                          padding: "0.5rem 0.75rem",
                          borderRadius: "var(--sf-radius)",
                          border: "1px solid var(--sf-border)",
                          background: "var(--sf-surface)",
                          fontFamily: "var(--sf-font)",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "flex-start",
                          gap: "0.75rem",
                        }}
                      >
                        <div>
                          <div className="sf-muted" style={{ fontSize: "0.75rem" }}>
                            <code>
                              {ann.path}:{ann.line}
                            </code>
                          </div>
                          <p style={{ margin: "0.25rem 0 0", whiteSpace: "pre-wrap" }}>
                            {ann.text}
                          </p>
                        </div>
                        <div style={{ display: "flex", gap: "0.25rem", flexShrink: 0 }}>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              startComposer(ann.path, ann.line, ann.snippet ?? "", ann)
                            }
                          >
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => removeAnnotation(ann.id)}
                          >
                            Remove
                          </Button>
                        </div>
                      </div>
                    ))}

                    {isComposingHere && (
                      <div
                        style={{
                          margin: "0.25rem 0.75rem 0.5rem 4rem",
                          padding: "0.75rem",
                          borderRadius: "var(--sf-radius)",
                          border: "1px solid var(--sf-focus)",
                          background: "var(--sf-surface)",
                          fontFamily: "var(--sf-font)",
                        }}
                      >
                        <label
                          htmlFor={composerId}
                          style={{
                            display: "block",
                            fontSize: "0.8rem",
                            fontWeight: 600,
                            marginBottom: "0.35rem",
                          }}
                        >
                          Comment on{" "}
                          <code>
                            {target.path}:{target.line}
                          </code>
                        </label>
                        <textarea
                          id={composerId}
                          rows={3}
                          value={draftText}
                          onChange={(e) => setDraftText(e.target.value)}
                          placeholder="Describe the change you want on this line…"
                          style={{
                            width: "100%",
                            fontFamily: "var(--sf-font)",
                            fontSize: "0.875rem",
                            padding: "0.5rem",
                            borderRadius: "var(--sf-radius)",
                            border: "1px solid var(--sf-border)",
                            background: "var(--sf-tray)",
                            color: "var(--sf-ink)",
                          }}
                        />
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "flex-end",
                            gap: "0.5rem",
                            marginTop: "0.5rem",
                          }}
                        >
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setTarget(null);
                              setDraftText("");
                            }}
                          >
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={draftText.trim().length === 0}
                            onClick={saveDraft}
                          >
                            {target.editingId ? "Update comment" : "Add comment"}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </figure>
        );
      })}
    </div>
  );
}
