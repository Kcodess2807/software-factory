import { requireOptionalNativeModule } from "expo";
import { deviceVoiceAdapters, type NativeVoice } from "./device.ts";

export const voiceAdapters = deviceVoiceAdapters(
  requireOptionalNativeModule<NativeVoice>("AgentRailVoice"),
);
