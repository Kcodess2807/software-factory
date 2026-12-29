import { describe, expect, it, vi } from "vitest";
import { createVoiceController } from "../src/voice/controller.ts";
import { deviceVoiceAdapters, type NativeVoice } from "../src/voice/device.ts";

function fixture(allowed = true) {
  let listener: Parameters<NativeVoice["addListener"]>[1] | undefined;
  let current = 0;
  const native: NativeVoice = {
    supportsLocale: () => true,
    isAvailable: async () => true,
    requestPermission: async () => allowed,
    addListener(_, cb) {
      listener = cb;
      return {
        remove() {
          if (cb === listener) listener = undefined;
        },
      };
    },
    start: vi.fn(async (id) => {
      current = id;
    }),
    stop: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  };
  const heard = vi.fn();
  const voice = createVoiceController({
    adapters: deviceVoiceAdapters(native),
    onTranscript: heard,
  });
  return { native, voice, heard, id: () => current, listener: () => listener };
}

describe("native on-device dictation", () => {
  it("hides Dictate without a module or supported locale", () => {
    expect(deviceVoiceAdapters(null)).toEqual([]);
    expect(deviceVoiceAdapters({ ...fixture().native, supportsLocale: () => false })).toEqual([]);
  });
  it("never starts the microphone after denial", async () => {
    const f = fixture(false);
    await f.voice.start();
    expect(f.native.start).not.toHaveBeenCalled();
    expect(f.voice.getSnapshot().status).toBe("error");
  });
  it("delivers the stopped session's final transcript once and releases the listener", async () => {
    const f = fixture();
    await f.voice.start();
    const id = f.id();
    const cb = f.listener();
    cb?.({ id, kind: "partial", text: "stage" });
    expect(f.voice.getSnapshot().partial).toBe("stage");
    await f.voice.stop();
    expect(f.native.stop).toHaveBeenCalledWith(id);
    cb?.({ id, kind: "final", text: "stage two" });
    expect(f.heard).toHaveBeenCalledWith("stage two");
    expect(f.listener()).toBeUndefined();
  });
  it("releases the listener when the native recognizer fails to start", async () => {
    const f = fixture();
    f.native.start = vi.fn(async () => {
      throw new Error("recognizer unavailable");
    });
    await f.voice.start();
    // The adapter re-throws, so the controller surfaces the error and the transcript
    // listener registered before start() is removed rather than left dangling.
    expect(f.native.start).toHaveBeenCalled();
    expect(f.voice.getSnapshot().status).toBe("error");
    expect(f.listener()).toBeUndefined();
  });
  it("discards cancelled audio and ignores old events after restart", async () => {
    const f = fixture();
    await f.voice.start();
    const old = f.id();
    f.voice.cancel();
    expect(f.native.cancel).toHaveBeenCalledWith(old);
    await f.voice.start();
    f.listener()?.({ id: old, kind: "final", text: "old" });
    expect(f.heard).not.toHaveBeenCalled();
    f.listener()?.({ id: f.id(), kind: "error", text: "" });
    expect(f.voice.getSnapshot().status).toBe("error");
    expect(f.listener()).toBeUndefined();
  });
});
