import AVFoundation
import ExpoModulesCore
import Speech
import UIKit

public final class AgentRailVoiceModule: Module {
  // The main queue owns capture state. Audio buffers go straight from the tap to Speech.
  private var sessionID: Int?
  private var engine: AVAudioEngine?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var timeout: DispatchWorkItem?

  public func definition() -> ModuleDefinition {
    Name("AgentRailVoice")
    Events("transcript")

    Function("supportsLocale") {
      SFSpeechRecognizer()?.supportsOnDeviceRecognition == true
    }
    AsyncFunction("isAvailable") {
      guard let recognizer = SFSpeechRecognizer() else { return false }
      return recognizer.supportsOnDeviceRecognition && recognizer.isAvailable
    }
    AsyncFunction("requestPermission") { (promise: Promise) in
      SFSpeechRecognizer.requestAuthorization { status in
        guard status == .authorized else { promise.resolve(false); return }
        DispatchQueue.main.async {
          AVAudioSession.sharedInstance().requestRecordPermission { allowed in promise.resolve(allowed) }
        }
      }
    }.runOnQueue(.main)
    AsyncFunction("start") { (id: Int) in try self.start(id) }.runOnQueue(.main)
    AsyncFunction("stop") { (id: Int) in
      guard self.sessionID == id else { return }
      self.endAudio()
      let timeout = DispatchWorkItem { [weak self] in self?.finish(id, "error", "") }
      self.timeout = timeout
      DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: timeout)
    }.runOnQueue(.main)
    AsyncFunction("cancel") { (id: Int) in
      if self.sessionID == id { self.clear() }
    }.runOnQueue(.main)
    OnAppEntersBackground {
      DispatchQueue.main.async {
        if let id = self.sessionID { self.finish(id, "error", "") }
      }
    }
    OnDestroy { DispatchQueue.main.async { self.clear() } }
  }

  private func start(_ id: Int) throws {
    guard sessionID == nil, UIApplication.shared.applicationState == .active,
          let recognizer = SFSpeechRecognizer(), recognizer.isAvailable,
          recognizer.supportsOnDeviceRecognition,
          SFSpeechRecognizer.authorizationStatus() == .authorized,
          AVAudioSession.sharedInstance().recordPermission == .granted else {
      throw NSError(domain: "AgentRailVoice", code: 1)
    }
    let audio = AVAudioSession.sharedInstance()
    let engine = AVAudioEngine()
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    sessionID = id
    do {
      try audio.setCategory(.record, mode: .measurement)
      try audio.setActive(true)
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.channelCount > 0, format.sampleRate > 0 else {
        throw NSError(domain: "AgentRailVoice", code: 2)
      }
      input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        request.append(buffer)
      }
      self.engine = engine
      self.request = request
      engine.prepare()
      try engine.start()
      task = recognizer.recognitionTask(with: request) { [weak self] result, error in
        DispatchQueue.main.async {
          guard let self, self.sessionID == id else { return }
          if let result, result.isFinal {
            self.finish(id, "final", result.bestTranscription.formattedString)
          } else if error != nil {
            self.finish(id, "error", "")
          } else if let result {
            self.emit(id, "partial", result.bestTranscription.formattedString)
          }
        }
      }
    } catch {
      clear()
      throw error
    }
  }

  private func emit(_ id: Int, _ kind: String, _ text: String) {
    sendEvent("transcript", ["id": id, "kind": kind, "text": text])
  }

  private func finish(_ id: Int, _ kind: String, _ text: String) {
    guard sessionID == id else { return }
    clear()
    emit(id, kind, text)
  }

  private func endAudio() {
    if let engine {
      engine.stop()
      engine.inputNode.removeTap(onBus: 0)
      self.engine = nil
    }
    request?.endAudio()
    request = nil
  }

  private func clear() {
    guard sessionID != nil else { return }
    sessionID = nil
    timeout?.cancel()
    timeout = nil
    endAudio()
    task?.cancel()
    task = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}
