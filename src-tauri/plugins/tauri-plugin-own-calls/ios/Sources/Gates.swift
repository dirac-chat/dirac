import CoreVideo
import Foundation
import LiveKit
import os

/// The gate in the way of the microphone's sound, on WebRTC's own thread:
/// silence goes on where it is closed.
final class VoiceGate: NSObject, AudioCustomProcessingDelegate, @unchecked Sendable {
    static let shared = VoiceGate()

    let one = OneVoice()

    private let lock = NSLock()
    /// A test's voice, which is there before the gate as a real one is.
    private var voice: (any AudioCustomProcessingDelegate)?

    /// When the microphone last gave something, be it silence.
    private var last: TimeInterval?

    /// When a piece of it last went on as it was, and not as silence.
    private var wentOn: TimeInterval?
    var lastSound: TimeInterval? { lock.withLock { wentOn } }

    /// Whether the microphone gave anything in the last seconds.
    func gave(within seconds: TimeInterval) -> Bool {
        guard let last = lock.withLock({ last }) else { return false }
        return ProcessInfo.processInfo.systemUptime - last < seconds
    }

    func set(voice: any AudioCustomProcessingDelegate) { lock.withLock { self.voice = voice } }

    func audioProcessingInitialize(sampleRate: Int, channels: Int) {
        lock.withLock { voice }?.audioProcessingInitialize(sampleRate: sampleRate, channels: channels)
    }

    func audioProcessingProcess(audioBuffer: LKAudioBuffer) {
        let voice = lock.withLock {
            last = ProcessInfo.processInfo.systemUptime
            return self.voice
        }
        voice?.audioProcessingProcess(audioBuffer: audioBuffer)
        guard !one.isOpen else { return lock.withLock { wentOn = ProcessInfo.processInfo.systemUptime } }
        for channel in 0 ..< audioBuffer.channels {
            audioBuffer.rawBuffer(forChannel: channel).update(repeating: 0, count: audioBuffer.frames)
        }
    }

    func audioProcessingRelease() { lock.withLock { voice }?.audioProcessingRelease() }
}

/// The gate in the way of the camera's pictures: black ones go on where it is
/// closed.
final class PictureGate: NSObject, VideoProcessor, @unchecked Sendable {
    private static let went = OSAllocatedUnfairLock<TimeInterval?>(initialState: nil)
    /// When one of any connection last went on as it was, and not black.
    static var lastPicture: TimeInterval? { went.withLock { $0 } }

    /// Whether a camera that is on gave anything in the last seconds.
    static func gave(within seconds: TimeInterval) -> Bool {
        guard let last = lastPicture else { return false }
        return ProcessInfo.processInfo.systemUptime - last < seconds
    }

    private static let place = malloc(1)!
    private let gate: Gate
    private let lock = NSLock()
    private var black: (width: Int32, height: Int32, buffer: CVPixelVideoBuffer)?

    init(_ gate: Gate) { self.gate = gate }

    /// Stands in the way of `track` for as long as that is there: LiveKit
    /// itself holds what stands there weakly.
    func guards(_ track: LocalVideoTrack) {
        objc_setAssociatedObject(track, Self.place, self, .OBJC_ASSOCIATION_RETAIN)
        track.processor = self
    }

    func process(frame: VideoFrame) -> VideoFrame? {
        if gate.isOpen(.picture) {
            Self.went.withLock { $0 = ProcessInfo.processInfo.systemUptime }
            return frame
        }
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
