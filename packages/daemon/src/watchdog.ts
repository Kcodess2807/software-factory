import type { DaemonPtySessionView } from "@agentrail/contracts";
import { redactCredentials } from "./redact.ts";
import { stripTerminal } from "./text.ts";

/** One deadline per active terminal. lastActivityAt covers both input and output.
 * A quiet job becomes idle well before the stall deadline. Prompts are expected silence. */
export function stallWatchdog(view: DaemonPtySessionView, tail: () => string, delay: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    clearTimeout(timer);
    delete view.stall;
  }
  return {
    stop,
    touch() {
      stop();
      timer = setTimeout(() => {
        if (view.status === "exited" || view.status === "waiting_input") return;
        view.stall = {
          since: view.lastActivityAt,
          tail: redactCredentials(stripTerminal(tail())).slice(-1024),
        };
      }, delay);
      timer.unref?.();
    },
  };
}
