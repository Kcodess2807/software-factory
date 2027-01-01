// SPDX-License-Identifier: Apache-2.0
/**
 * Screenshots a check recorded, shown only once their bytes are proven to be the recorded ones.
 *
 * The bytes come from the client, are hashed here, and are drawn from those same bytes. There is
 * no other way for a picture to get on screen: no link, no thumbnail and no second request. A
 * matching digest says it is the recorded file. It doesn't say that the picture looks right.
 */
import { type EvidenceCard, type EvidenceLink, isSha256, type Sha256 } from "@agentrail/contracts";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { Select } from "../ui/select.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { HashLine } from "./PatchDiffPane.tsx";
import { type Props as ReviewProps, scopeKeyOf } from "./ReviewProof.ts";
import { Icon, LoadError, Status, useMedia } from "./ThreadWorkspace.tsx";

export type Side = "before" | "after" | "single";
/** One screenshot link with everything needed to say what it shows. */
export type Capture = {
  hash: Sha256;
  side: Side;
  width: number;
  height: number;
  capturedAt: string;
  label: string;
};
export type ImageRead =
  | { ok: true; bytes: ArrayBuffer }
  | { ok: false; reason: "missing" | "denied" | "offline" | "invalid" };
export interface Props extends ReviewProps {
  card: EvidenceCard;
  /** Undefined: this factory can't serve the bytes */
  readImage?: (hash: Sha256, signal: AbortSignal) => Promise<ImageRead>;
}

/* ------------------------------------------------------------------ what belongs together */

const SIZE = /^([1-9][0-9]{0,4})\s*[x×]\s*([1-9][0-9]{0,4})$/;
const SIDES = new Set<unknown>(["before", "after", "single"]);

/** A link whose recorded digest, size, side and time all make sense, or null. */
export function captureOf(link: EvidenceLink): Capture | null {
  const c = link.capture;
  if (link.kind !== "screenshot" || !c || !isSha256(link.hash) || c.sha256 !== link.hash)
    return null;
  const size = SIZE.exec(c.viewport.trim());
  const side = c.side ?? "single";
  if (!size || !SIDES.has(side) || Number.isNaN(Date.parse(c.capturedAt))) return null;
  return {
    hash: link.hash,
    side,
    width: Number(size[1]),
    height: Number(size[2]),
    capturedAt: c.capturedAt,
    label: link.label ?? "Screenshot",
  };
}

export type Group = {
  id: string;
  width: number;
  height: number;
  captures: Capture[];
  /** Exactly one of each side. Anything else isn't compared. */
  pair: { before: Capture; after: Capture } | null;
};
/** One evidence bundle's captures by window size, in the order they were recorded. */
export function groupCaptures(captures: readonly Capture[]): Group[] {
  const groups = new Map<string, Capture[]>();
  for (const c of captures) {
    const id = `${c.width}x${c.height}`;
    groups.set(id, [...(groups.get(id) ?? []), c]);
  }
  return [...groups].map(([id, mine]) => {
    const of = (side: Side) => mine.filter((c) => c.side === side);
    const [before, ...moreBefore] = of("before");
    const [after, ...moreAfter] = of("after");
    const alone = of("single").length === 0 && moreBefore.length === 0 && moreAfter.length === 0;
    return {
      id,
      width: mine[0].width,
      height: mine[0].height,
      captures: mine,
      pair: before && after && alone ? { before, after } : null,
    };
  });
}

/* ------------------------------------------------------------------ is it the recorded file */

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
/** No side longer than this, and no more pixels in all, is drawn. */
const MAX_SIDE = 16_384;
const MAX_PIXELS = 50_000_000;

export type PngCheck =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: "mismatch" | "unsupported" | "unhashed" };

/** Hashes the received bytes and reads the size out of them. Nothing is drawn before it says ok. */
export async function checkPng(bytes: ArrayBuffer, expected: Sha256): Promise<PngCheck> {
  let digest: Uint8Array;
  try {
    digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  } catch {
    return { ok: false, reason: "unhashed" };
  }
  const actual = `sha256:${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  if (!isSha256(expected) || actual !== expected) return { ok: false, reason: "mismatch" };
  const no = { ok: false, reason: "unsupported" } as const;
  const file = new Uint8Array(bytes);
  if (file.length < 45 || !SIGNATURE.every((b, i) => file[i] === b)) return no;
  const view = new DataView(bytes);
  let size: { width: number; height: number } | null = null;
  let drawn = false;
  for (let at = 8; at + 12 <= file.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...file.subarray(at + 4, at + 8));
    if (at + 12 + length > file.length) return no;
    if (at === 8) {
      if (type !== "IHDR" || length !== 13) return no;
      size = { width: view.getUint32(at + 8), height: view.getUint32(at + 12) };
    }
    if (type === "acTL") return no; // It moves, so one look at it isn't all of it
    if (type === "IDAT") drawn = true;
    if (type === "IEND")
      return size &&
        drawn &&
        size.width > 0 &&
        size.height > 0 &&
        size.width <= MAX_SIDE &&
        size.height <= MAX_SIDE &&
        size.width * size.height <= MAX_PIXELS
        ? { ok: true, ...size }
        : no;
    at += 12 + length;
  }
  return no;
}

/** The verified bytes themselves as an address. The page's own policy blocks `blob:` pictures. */
function dataUrl(bytes: ArrayBuffer): string {
  const file = new Uint8Array(bytes);
  let text = "";
  for (let i = 0; i < file.length; i += 0x8000)
    text += String.fromCharCode(...file.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(text)}`;
}

/* ------------------------------------------------------------------ one picture */

type Shot =
  | { at: "loading" }
  | { at: "ready"; src: string; width: number; height: number }
  | { at: "failed"; reason: keyof typeof FAILED };
const FAILED = {
  missing: "This image isn't stored any more, or never was.",
  denied: "You can't open this image.",
  offline: "The image couldn't be loaded. Check the connection and try again.",
  invalid: "The factory didn't send a usable image.",
  mismatch: "Image does not match its SHA-256. It isn't shown.",
  unsupported: "Only still PNG images of a safe size are shown.",
  unhashed: "This browser can't check the image here, so it isn't shown.",
} as const;

/** Reads, checks and decodes one picture. Another hash, or leaving, drops whatever is under way. */
function useShot(hash: Sha256 | null, read: Props["readImage"], turn: number): Shot {
  const key = `${hash} ${turn}`;
  const [now, set] = useState<{ key: string; shot: Shot }>({ key, shot: { at: "loading" } });
  const reader = useRef(read);
  reader.current = read;
  const can = read !== undefined;
  useEffect(() => {
    if (hash === null) return;
    const stop = new AbortController();
    const end = (shot: Shot) => {
      if (!stop.signal.aborted) set({ key, shot });
    };
    const load = async () => {
      if (!can || !reader.current) return end({ at: "failed", reason: "missing" });
      const got = await reader.current(hash, stop.signal);
      if (stop.signal.aborted) return;
      if (!got.ok) return end({ at: "failed", reason: got.reason });
      const check = await checkPng(got.bytes, hash);
      if (stop.signal.aborted) return;
      if (!check.ok) return end({ at: "failed", reason: check.reason });
      const src = dataUrl(got.bytes);
      const image = new Image();
      image.src = src;
      await image.decode();
      if (image.naturalWidth !== check.width || image.naturalHeight !== check.height)
        return end({ at: "failed", reason: "unsupported" });
      end({ at: "ready", src, width: check.width, height: check.height });
    };
    load().catch(() => end({ at: "failed", reason: "invalid" }));
    return () => {
      stop.abort();
      // The old picture goes now, not when the next one is there
      set({ key: "", shot: { at: "loading" } });
    };
  }, [hash, key, can]);
  return now.key === key ? now.shot : { at: "loading" };
}

const SIDE_NAME: Record<Side, string> = { before: "Before", after: "After", single: "Capture" };
const altOf = (c: Capture): string =>
  `${SIDE_NAME[c.side]}: ${c.label}, in a window of ${c.width} by ${c.height}`;

function Figure({
  capture,
  shot,
  onRetry,
  onZoom,
}: {
  capture: Capture;
  shot: Shot;
  onRetry: () => void;
  onZoom: (opener: HTMLElement) => void;
}) {
  return (
    <figure className="sf-rp-shot__figure">
      {shot.at === "ready" ? (
        <button
          type="button"
          className="sf-rp-shot__well"
          aria-label={`Zoom ${SIDE_NAME[capture.side]}`}
          onClick={(e) => onZoom(e.currentTarget)}
        >
          <img src={shot.src} alt={altOf(capture)} width={shot.width} height={shot.height} />
        </button>
      ) : shot.at === "loading" ? (
        <div className="sf-rp-shot__well" aria-busy="true">
          <span className="sf-muted">Checking image</span>
        </div>
      ) : (
        <div className="sf-rp-shot__well" role="alert">
          <p>{FAILED[shot.reason]}</p>
          {shot.reason !== "denied" && shot.reason !== "unsupported" && (
            <Button size="sm" variant="secondary" onClick={onRetry}>
              Load it again
            </Button>
          )}
        </div>
      )}
      <figcaption>
        <Status tone={shot.at === "ready" ? "pass" : shot.at === "failed" ? "fail" : "running"}>
          {SIDE_NAME[capture.side]}
          {shot.at === "ready" ? " · verified" : shot.at === "failed" ? " · not shown" : ""}
        </Status>
        <span>
          Window {capture.width} × {capture.height}
          {shot.at === "ready" && `, image ${shot.width} × ${shot.height} px`}
        </span>
        <span className="sf-muted">
          Captured{" "}
          {new Date(capture.capturedAt).toLocaleString("en-GB", {
            dateStyle: "medium",
            timeStyle: "short",
          })}
        </span>
        <HashLine
          label={shot.at === "ready" ? "Verified SHA-256" : "Expected SHA-256"}
          hash={capture.hash}
        />
      </figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------------ the picture up close */

function Lightbox({
  capture,
  shot,
  onClose,
}: {
  capture: Capture;
  shot: Extract<Shot, { at: "ready" }>;
  onClose: () => void;
}) {
  /** A percentage of the image's own size. Null fits it into the window. */
  const [zoom, setZoom] = useState<number | null>(null);
  const well = useRef<HTMLElement>(null);
  const by = (step: number) => {
    const shown = well.current?.querySelector("img")?.getBoundingClientRect().width;
    const now = zoom ?? ((shown ?? shot.width) / shot.width) * 100;
    setZoom(Math.min(400, Math.max(25, Math.round(now / 25) * 25 + step)));
  };
  return (
    <Dialog
      open
      className="sf-rp-shot__box"
      width="min(1200px, 100vw - 64px)"
      title={`${SIDE_NAME[capture.side]}, ${capture.width} × ${capture.height}`}
      description={capture.hash}
      onOpenChange={(open) => !open && onClose()}
    >
      <fieldset
        className="sf-fv sf-rp-shot__zoom"
        aria-label="Image and zoom"
        onKeyDown={(e) => {
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === "+" || e.key === "=") by(25);
          else if (e.key === "-") by(-25);
          else if (e.key === "0") setZoom(null);
          else return;
          e.preventDefault();
        }}
      >
        <div className="sf-fx-row">
          <Button
            size="sm"
            variant="secondary"
            aria-pressed={zoom === null}
            onClick={() => setZoom(null)}
          >
            Fit
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-pressed={zoom === 100}
            onClick={() => setZoom(100)}
          >
            100%
          </Button>
          <Button size="sm" variant="secondary" onClick={() => by(-25)}>
            Zoom out
          </Button>
          <Button size="sm" variant="secondary" onClick={() => by(25)}>
            Zoom in
          </Button>
          <span className="sf-muted" role="status">
            {zoom === null ? "Fitted" : `${zoom}%`}
          </span>
        </div>
        <section
          ref={well}
          className="sf-rp-shot__pan"
          data-fit={zoom === null || undefined}
          aria-label="Image, scroll to pan"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard has to reach it
          tabIndex={0}
        >
          <img
            src={shot.src}
            alt={altOf(capture)}
            style={zoom === null ? undefined : { width: (shot.width * zoom) / 100 }}
          />
        </section>
      </fieldset>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ the card */

type View = "compare" | "before" | "after";

function GroupView({ group, readImage }: { group: Group; readImage: Props["readImage"] }) {
  const id = useId();
  const narrow = useMedia("(max-width: 900px)");
  const [picked, pick] = useState<View | null>(null);
  const [turn, setTurn] = useState(0);
  const [zoomed, zoom] = useState<Side | null>(null);
  const opener = useRef<HTMLElement>(null);
  const first = group.pair?.before ?? group.captures[0];
  const second = group.pair?.after ?? null;
  const a = useShot(first.hash, readImage, turn);
  const b = useShot(second?.hash ?? null, readImage, turn);
  const both = a.at === "ready" && b.at === "ready";
  const wanted = picked ?? (narrow ? "after" : "compare");
  const view: View = wanted === "compare" && !both ? "after" : wanted;
  const retry = () => setTurn((n) => n + 1);
  const all = [{ capture: first, shot: a }, ...(second ? [{ capture: second, shot: b }] : [])];
  const halves = view === "compare" || (picked === null && !both && !narrow);
  const shown = halves || !second ? all : [view === "before" ? all[0] : all[1]];
  const settled = all.every((x) => x.shot.at !== "loading");
  const verified = all.every((x) => x.shot.at === "ready");
  const big = all.find((x) => x.capture.side === zoomed);

  return (
    <>
      {group.pair && (
        <fieldset className="sf-rp-choice">
          <legend>View</legend>
          {(["compare", "before", "after"] as const).map((v) => (
            <label key={v} data-checked={view === v || undefined}>
              <input
                type="radio"
                name={`${id}-view`}
                checked={view === v}
                disabled={v === "compare" && !both}
                onChange={() => pick(v)}
              />
              <span>{v === "compare" ? "Compare" : SIDE_NAME[v]}</span>
            </label>
          ))}
        </fieldset>
      )}
      <div className="sf-rp-shot__figures" data-pair={shown.length > 1 || undefined}>
        {shown.map((s) => (
          <Figure
            key={s.capture.side}
            capture={s.capture}
            shot={s.shot}
            onRetry={retry}
            onZoom={(el) => {
              opener.current = el;
              zoom(s.capture.side);
            }}
          />
        ))}
      </div>
      <p className="sf-sr" role="status">
        {!settled
          ? ""
          : verified
            ? "What is shown matches its SHA-256"
            : "An image couldn't be verified"}
      </p>
      {big?.shot.at === "ready" && (
        <Lightbox
          capture={big.capture}
          shot={big.shot}
          onClose={() => {
            zoom(null);
            requestAnimationFrame(() => opener.current?.focus());
          }}
        />
      )}
    </>
  );
}

/** One group per choice. Captures that don't make a pair are each a choice of their own. */
const choicesOf = (groups: readonly Group[]): Group[] =>
  groups.flatMap((g) =>
    g.pair || g.captures.length === 1
      ? [g]
      : g.captures.map((c, i) => ({ ...g, id: `${g.id}#${i}`, captures: [c] })),
  );

export function ScreenshotProofCard({ scope, state, card, readImage, onReload }: Props) {
  const id = useId();
  const [chosen, choose] = useState<string | null>(null);
  const links = card.attachments?.filter((a) => a.kind === "screenshot") ?? [];
  const captures = links.flatMap((l) => captureOf(l) ?? []);
  const unnamed = links.filter((l) => captureOf(l) === null);
  const choices = choicesOf(groupCaptures(captures));
  const group = choices.find((g) => g.id === chosen) ?? choices[0];
  let body: ReactNode;
  if (state.kind === "loading") body = <Skeleton height={220} />;
  else if (state.kind === "error") body = <LoadError text={state.message} onReload={onReload} />;
  else if (state.kind === "stale")
    body = (
      <div className="sf-fx-note sf-s sf-fv__lock" data-s="stale" role="status">
        <Icon name="lock" /> <span>{state.reason} These images were of the old version.</span>
        <Button size="sm" onClick={onReload}>
          Load new version
        </Button>
      </div>
    );
  else if (links.length === 0) body = <p className="sf-muted">No screenshots attached.</p>;
  else
    body = (
      <>
        {choices.length > 1 && (
          <Select
            label="Window size"
            value={group.id}
            options={choices.map((g) => ({
              value: g.id,
              label: [
                `${g.width} × ${g.height}`,
                !g.pair &&
                  g.captures[0].side !== "single" &&
                  `${SIDE_NAME[g.captures[0].side]} only`,
                g.id.includes("#") && g.captures[0].label,
              ]
                .filter(Boolean)
                .join(", "),
            }))}
            onChange={choose}
          />
        )}
        {group && (
          <GroupView key={`${scopeKeyOf(scope)}|${group.id}`} group={group} readImage={readImage} />
        )}
        {unnamed.length > 0 && (
          <section aria-label="Captures without details">
            <p className="sf-muted">
              Capture metadata unavailable, so{" "}
              {unnamed.length === 1 ? "this isn't" : "these aren't"} shown.
            </p>
            {unnamed.map((l) => (
              <HashLine key={l.hash} label="Recorded SHA-256" hash={l.hash} />
            ))}
          </section>
        )}
      </>
    );
  return (
    <section
      className="sf-fv sf-rp sf-rp-shot"
      aria-labelledby={`${id}-title`}
      aria-busy={state.kind === "loading" || undefined}
    >
      <h3 id={`${id}-title`}>Screenshot proof</h3>
      {body}
    </section>
  );
}
