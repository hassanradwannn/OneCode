import AVFoundation
import Darwin
import Foundation
import Speech

private func send(_ fields: [String: String]) {
    guard let data = try? JSONEncoder().encode(fields) else { return }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
}

private final class Dictation {
    let parent: pid_t
    let stopFile: String
    let audio = AVAudioEngine()
    var monitor: Timer?
    var recognizer: SFSpeechRecognizer?
    var request: SFSpeechAudioBufferRecognitionRequest?
    var task: SFSpeechRecognitionTask?
    var tapInstalled = false
    var stopping = false
    var finished = false
    var interim = ""

    init(parent: pid_t, stopFile: String) {
        self.parent = parent
        self.stopFile = stopFile
    }

    func start() {
        monitor = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            self?.checkOwner()
        }
        checkOwner()
        guard !finished else { return }
        AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
            DispatchQueue.main.async {
                guard let self, !self.stopping else { return }
                guard granted else {
                    self.finish(error: "Allow OneCode microphone access in macOS System Settings.")
                    return
                }
                SFSpeechRecognizer.requestAuthorization { [weak self] status in
                    DispatchQueue.main.async {
                        guard let self, !self.stopping else { return }
                        guard status == .authorized else {
                            self.finish(error: "Allow OneCode speech recognition in macOS System Settings.")
                            return
                        }
                        self.listen()
                    }
                }
            }
        }
    }

    private func checkOwner() {
        if getppid() != parent {
            finish()
        } else if !stopping && FileManager.default.fileExists(atPath: stopFile) {
            stopping = true
            stopAudio()
            guard let request else { finish(); return }
            request.endAudio()
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                self?.complete()
            }
        }
    }

    private func listen() {
        guard let recognizer = SFSpeechRecognizer(), recognizer.supportsOnDeviceRecognition,
              recognizer.isAvailable else {
            finish(error: "On-device dictation is unavailable for the current macOS speech language.")
            return
        }
        self.recognizer = recognizer
        let input = audio.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 && format.channelCount > 0 else {
            finish(error: "No microphone is available for macOS dictation.")
            return
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        self.request = request
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
        tapInstalled = true
        do { try audio.start() } catch {
            finish(error: "Could not start the macOS microphone.")
            return
        }
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self, !self.finished else { return }
                if let result {
                    self.interim = String(result.bestTranscription.formattedString.suffix(3_200))
                    if result.isFinal { self.complete(); return }
                    send(["type": "partial", "text": self.interim])
                }
                if error != nil {
                    if self.stopping { self.complete() }
                    else { self.finish(error: "The macOS speech recognizer stopped unexpectedly.") }
                }
            }
        }
        send(["type": "status", "status": "listening", "engine": "apple"])
    }

    private func stopAudio() {
        audio.stop()
        if tapInstalled {
            audio.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
    }

    private func complete() {
        guard !finished else { return }
        if !interim.isEmpty { send(["type": "final", "text": interim]) }
        finish()
    }

    private func finish(error: String? = nil) {
        guard !finished else { return }
        finished = true
        stopping = true
        monitor?.invalidate()
        stopAudio()
        task?.cancel()
        if let error { send(["type": "error", "message": error]) }
        send(["type": "status", "status": "stopped"])
        exit(0)
    }
}

let arguments = CommandLine.arguments
if arguments.dropFirst() == ["--check"] {
    print("OneCode macOS dictation helper")
    exit(0)
}
guard arguments.count == 3, let parent = pid_t(arguments[1]), parent > 1,
      arguments[2].hasPrefix("/") else {
    fputs("Usage: macos-dictation <parent-pid> <stop-file>\n", stderr)
    exit(2)
}
private let dictation = Dictation(parent: parent, stopFile: arguments[2])
dictation.start()
RunLoop.main.run()
