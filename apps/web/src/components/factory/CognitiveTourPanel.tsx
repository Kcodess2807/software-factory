// SPDX-License-Identifier: Apache-2.0
/**
 * A guided order to read one change in: why it was made, its lines, its proof, its risk.
 *
 * A mark on a stop is this person's own note that they are done with it. It says nothing to
 * anybody else, and reading a stop here never counts as having opened the change.
 */
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useId,
  useRef,
} from "react";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Kbd } from "../ui/kbd.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { isTypingIn } from "./ApprovalHashDrawer.tsx";
import {
  type Props as ReviewProps,
  type Stop,
  type Target,
  type Tour,
  tourGaps,
} from "./ReviewProof.ts";
import { Icon, type KeyPress, LoadError, pressOf } from "./ThreadWorkspace.tsx";

export interface Props extends ReviewProps {
  tour: Tour | null;
  /** Why there is no tour although one was sent */
  problem: string | null;
  activeId: string | null;
  reviewedIds: ReadonlySet<string>;
  open: boolean;
  /** Changes when the person came back from a stop, which then takes the focus again */
  returned: string | null;
  onOpen: (open: boolean) => void;
  onActivate: (stopId: string) => void;
  onReviewed: (tourHash: Tour["hash"], stopId: string, reviewed: boolean) => void;
  targetFor: (stop: Stop) => Target;
  hrefFor: (stop: Stop) => string | null;
  onNavigate: (tourHash: Tour["hash"], stop: Stop) => void;
  /** Opens the whole diff, where there is one */
  onFullDiff?: () => void;
}

/** The stop one step away, or undefined at either end. It never wraps. */
export function stepStop(
  stops: readonly Pick<Stop, "id">[],
  activeId: string,
  by: 1 | -1,
): string | undefined {
  const at = stops.findIndex((s) => s.id === activeId);
  return at < 0 ? undefined : stops[at + by]?.id;
}

/** J goes on and K goes back, for someone who isn't typing. */
export function tourKey(e: KeyPress, typing: boolean): 1 | -1 | undefined {
  if (typing || e.repeat || e.isComposing) return undefined;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return undefined;
  const key = e.key.toLowerCase();
  return key === "j" ? 1 : key === "k" ? -1 : undefined;
}

/** How many stops of exactly this tour carry a mark. */
export const marksOf = (tour: Tour, reviewed: ReadonlySet<string>): number =>
  tour.stops.filter((s) => reviewed.has(s.id)).length;

const SOURCE = { verifier: "Verifier", policy: "Policy", agent: "Unverified" } as const;
const KIND = { intent: "Intent", hunk: "Change", proof: "Proof", risk: "Risk" } as const;
const GO = { plan: "Read the plan", hunk: "Open these lines", gate: "Open the check" } as const;

export function CognitiveTourPanel(props: Props) {
  const { state, tour, problem, reviewedIds, onReload } = props;
  const id = useId();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const live = state.kind === "active" && tour !== null;
  const activeId =
    live && tour.stops.some((s) => s.id === props.activeId)
      ? props.activeId
      : live
        ? tour.stops[0].id
        : null;
  const { returned } = props;
  const back = useRef<string | null>(null);
  useEffect(() => {
    // Away at the stop's evidence. The next time this page names a stop is the way back.
    if (!returned) back.current = null;
    if (!returned || back.current === returned || !activeId || !props.open) return;
    back.current = returned;
    buttons.current.get(activeId)?.focus();
  });

  const frame = (body: React.ReactNode, busy = false) => (
    <section
      className="sf-fv sf-rp sf-rp-tour"
      aria-labelledby={`${id}-title`}
      aria-busy={busy || undefined}
    >
      {body}
    </section>
  );
  const title = (
    <h3 id={`${id}-title`} className="sf-rp-tour__title">
      Proof of work
    </h3>
  );
  const fullDiff = props.onFullDiff && (
    <Button size="sm" variant="ghost" onClick={props.onFullDiff}>
      Full diff
    </Button>
  );
  if (state.kind === "loading")
    return frame(
      <>
        {title}
        <Skeleton height={48} />
        <Skeleton height={48} />
      </>,
      true,
    );
  if (state.kind === "error")
    return frame(
      <>
        {title}
        <LoadError text={state.message} onReload={onReload} />
      </>,
    );
  if (state.kind === "stale")
    return frame(
      <>
        {title}
        <div className="sf-fx-note sf-s sf-fv__lock" data-s="stale" role="status">
          <Icon name="lock" />
          <span>{state.reason} The walkthrough and your marks were for the old version.</span>
          <Button size="sm" onClick={onReload}>
            Load new version
          </Button>
        </div>
      </>,
    );
  if (!tour || !activeId)
    return frame(
      <>
        {title}
        {problem ? (
          <LoadError text={problem} onReload={onReload} />
        ) : (
          <p className="sf-muted">No walkthrough supplied.</p>
        )}
        {fullDiff && <div className="sf-fx-row">{fullDiff}</div>}
      </>,
    );

  const { stops } = tour;
  const step = (by: 1 | -1) => {
    const to = stepStop(stops, activeId, by);
    if (to === undefined) return;
    props.onActivate(to);
    buttons.current.get(to)?.focus();
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.defaultPrevented) return;
    const by = tourKey(pressOf(e), isTypingIn(e.target instanceof Element ? e.target : null));
    if (by === undefined) return;
    e.preventDefault();
    step(by);
  };
  const follow = (e: ReactMouseEvent, stop: Stop) => {
    // A modified click opens the link itself, in a new tab or window
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    props.onNavigate(tour.hash, stop);
  };
  const gaps = tourGaps(tour);
  const at = stops.findIndex((s) => s.id === activeId);

  return frame(
    <>
      <div className="sf-fx-row">
        {title}
        <span className="sf-muted" role="status">
          {marksOf(tour, reviewedIds)} of {stops.length} stops reviewed
        </span>
        <span className="sf-fv__push" />
        {fullDiff}
        <Button
          size="sm"
          variant="secondary"
          aria-expanded={props.open}
          aria-controls={`${id}-stops`}
          onClick={() => props.onOpen(!props.open)}
        >
          {props.open ? "Hide tour" : "Show tour"}
        </Button>
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: J and K work on the controls inside it */}
      <div
        id={`${id}-stops`}
        hidden={!props.open}
        className="sf-rp-tour__body"
        onKeyDown={onKeyDown}
      >
        {props.open && (
          <>
            {gaps.length > 0 && (
              <p className="sf-fx-note sf-s" data-s="waiting">
                <Icon name="warn" /> <span>This tour is incomplete. {gaps.join(" ")}</span>
              </p>
            )}
            <ol className="sf-rp-tour__stops">
              {stops.map((s, n) => {
                const active = s.id === activeId;
                const target = props.targetFor(s);
                const href = target.to === null ? null : props.hrefFor(s);
                return (
                  <li key={s.id} data-active={active || undefined}>
                    <button
                      ref={(el) => {
                        if (el) buttons.current.set(s.id, el);
                        else buttons.current.delete(s.id);
                      }}
                      type="button"
                      className="sf-rp-tour__stop"
                      aria-current={active ? "step" : undefined}
                      aria-expanded={active}
                      aria-controls={active ? `${id}-stop` : undefined}
                      onClick={() => props.onActivate(s.id)}
                    >
                      <span className="sf-rp-tour__n">{n + 1}</span>
                      <span>
                        <span className="sf-muted">{KIND[s.kind]}</span>
                        {s.kind === "hunk" ? <code>{s.title}</code> : <strong>{s.title}</strong>}
                      </span>
                      {reviewedIds.has(s.id) && (
                        <span className="sf-rp-tour__done">
                          <Icon name="check" size={12} />
                          <span className="sf-sr">Reviewed</span>
                        </span>
                      )}
                    </button>
                    {active && (
                      <div id={`${id}-stop`} className="sf-rp-tour__detail">
                        <p>
                          <Badge>{SOURCE[s.source]}</Badge> {s.summary}
                        </p>
                        {href ? (
                          <a href={href} onClick={(e) => follow(e, s)}>
                            {GO[target.to as keyof typeof GO]}
                            {target.to === "hunk" && ` in ${target.path}`}
                          </a>
                        ) : (
                          <p className="sf-muted">
                            {target.to === null ? target.why : "This can't be opened from here."}
                          </p>
                        )}
                        <Checkbox
                          label="Mark reviewed"
                          checked={reviewedIds.has(s.id)}
                          onChange={(e) => props.onReviewed(tour.hash, s.id, e.target.checked)}
                        />
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            <div className="sf-rp-tour__steps">
              <Button
                size="sm"
                variant="secondary"
                aria-keyshortcuts="K"
                iconRight={<Kbd keys="K" />}
                disabled={at <= 0}
                onClick={() => step(-1)}
              >
                Previous
              </Button>
              <Button
                size="sm"
                variant="secondary"
                aria-keyshortcuts="J"
                iconRight={<Kbd keys="J" />}
                disabled={at >= stops.length - 1}
                onClick={() => step(1)}
              >
                Next
              </Button>
              <span className="sf-muted">
                Marks are for you only. Approving still needs the change itself opened.
              </span>
            </div>
          </>
        )}
      </div>
    </>,
  );
}
