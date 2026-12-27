import CoreVideo
import Foundation
import LiveKit

/// The gate in the way of the microphone's sound, on WebRTC's own thread:
/// silence goes on where it is closed. There is one microphone for all
/// connections, and one of them publishes.
final class VoiceGate: NSObject, AudioCustomProcessingDelegate, @unchecked Sendable {
    static let shared = VoiceGate()

    private let lock = NSLock()
    private var gate: Gate?
    /// A test's voice, which is there before the gate as a real one is.
    private var voice: (any AudioCustomProcessingDelegate)?

    func set(_ gate: Gate) { lock.withLock { self.gate = gate } }
    func set(voice: any AudioCustomProcessingDelegate) { lock.withLock { self.voice = voice } }

    func audioProcessingInitialize(sampleRate: Int, channels: Int) {
        lock.withLock { voice }?.audioProcessingInitialize(sampleRate: sampleRate, channels: channels)
    }

    func audioProcessingProcess(audioBuffer: LKAudioBuffer) {
        let (gate, voice) = lock.withLock { (gate, voice) }
        voice?.audioProcessingProcess(audioBuffer: audioBuffer)
        guard gate?.isOpen(.voice) != true, !TestSignals.ungated else { return }
        for channel in 0 ..< audioBuffer.channels {
            audioBuffer.rawBuffer(forChannel: channel).update(repeating: 0, count: audioBuffer.frames)
        }
    }

    func audioProcessingRelease() { lock.withLock { voice }?.audioProcessingRelease() }
}

/// The gate in the way of the camera's pictures: black ones go on where it is
/// closed, as the encryption begins to work only with something to encrypt.
final class PictureGate: NSObject, VideoProcessor, @unchecked Sendable {
    private let gate: Gate
    private let lock = NSLock()
    private var black: (width: Int32, height: Int32, buffer: CVPixelVideoBuffer)?

    init(_ gate: Gate) { self.gate = gate }

    func process(frame: VideoFrame) -> VideoFrame? {
        if gate.isOpen(.picture) || TestSignals.ungated { return frame }
        guard let buffer = nothing(of: frame.dimensions) else { return nil }
        return VideoFrame(
            dimensions: frame.dimensions, rotation: frame.rotation, timeStampNs: frame.timeStampNs, buffer: buffer
        )
    }

    private func nothing(of size: Dimensions) -> CVPixelVideoBuffer? {
        lock.withLock {
            if let black, black.width == size.width, black.height == size.height { return black.buffer }
            var made: CVPixelBuffer?
            CVPixelBufferCreate(
                nil, Int(size.width), Int(size.height), kCVPixelFormatType_32BGRA,
                [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &made
            )
            guard let made, CVPixelBufferLockBaseAddress(made, []) == kCVReturnSuccess else { return nil }
            defer { CVPixelBufferUnlockBaseAddress(made, []) }
            guard let base = CVPixelBufferGetBaseAddress(made) else { return nil }
            memset(base, 0, CVPixelBufferGetBytesPerRow(made) * CVPixelBufferGetHeight(made))
            let buffer = CVPixelVideoBuffer(pixelBuffer: made)
            black = (size.width, size.height, buffer)
            return buffer
        }
    }
}
