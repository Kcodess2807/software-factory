import type { VoiceCaptureAdapter } from "./controller.ts";

type Transcript = { id: number; kind: "partial" | "final" | "error"; text: string };

export interface NativeVoice {
  supportsLocale(): boolean;
  isAvailable(): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  start(id: number): Promise<void>;
  stop(id: number): Promise<void>;
  cancel(id: number): Promise<void>;
  addListener(event: "transcript", listener: (event: Transcript) => void): { remove(): void };
}

let sequence = 0;

export function deviceVoiceAdapters(native: NativeVoice | null): readonly VoiceCaptureAdapter[] {
  if (!native?.supportsLocale()) return [];
  return [
    {
      engine: "on_device",
      isAvailable: () => native.isAvailable(),
      requestPermission: () => native.requestPermission(),
      async start(events) {
        const id = ++sequence;
        const listener = native.addListener("transcript", (event) => {
          if (event.id !== id) return;
          if (event.kind === "partial") return events.onPartial(event.text);
          listener.remove();
          if (event.kind === "final") events.onFinal(event.text);
          else events.onError("Dictation was interrupted. Try again or type your prompt.");
        });
        try {
          await native.start(id);
        } catch (error) {
          listener.remove();
          throw error;
        }
        return {
          stop: () => native.stop(id),
          cancel() {
            listener.remove();
            void native.cancel(id).catch(() => {});
          },
        };
      },
    },
  ];
}
