// 見えない部品。Rust から届く回数（count）が増えるたびに、短い通知音を 1 回鳴らす。
// 注文ボードで、新しい注文が入ったことを知らせるために使う。
// 置かれたときに届く最初の回数では鳴らさない。

#if canImport(UIKit)
import AVFoundation
import UIKit
import WhiskerModule

@objc(FieldChimeView)
public final class FieldChimeView: WhiskerUI<UIView> {
    private var last: Int?
    private var player: AVAudioPlayer?

    @objc public override func createView() -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func setCount(_ count: Int) {
        defer { last = count }
        guard let last, count > last else { return }
        play()
    }

    private func play() {
        // 消音スイッチが入っていても鳴らす。ほかのアプリの音は止めない。
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, options: [.mixWithOthers])
        try? session.setActive(true)
        if player == nil {
            player = try? AVAudioPlayer(data: Self.tone, fileTypeHint: AVFileType.wav.rawValue)
        }
        player?.currentTime = 0
        player?.play()
    }

    /// 880Hz が 0.6 秒で消えていく音（desktop の注文一覧の通知音と同じ高さ・長さ）を WAV にしたもの。
    private static let tone: Data = {
        let rate = 44_100
        let count = rate * 6 / 10
        var samples = Data(capacity: count * 2)
        for i in 0..<count {
            let t = Double(i) / Double(rate)
            let level = 0.6 * exp(-t * 8.0)
            let value = Int16(sin(2 * Double.pi * 880 * t) * level * Double(Int16.max))
            withUnsafeBytes(of: value.littleEndian) { samples.append(contentsOf: $0) }
        }
        func bytes<T: FixedWidthInteger>(_ value: T) -> Data {
            withUnsafeBytes(of: value.littleEndian) { Data($0) }
        }
        var wav = Data()
        wav.append(contentsOf: Array("RIFF".utf8))
        wav.append(bytes(UInt32(36 + samples.count)))
        wav.append(contentsOf: Array("WAVEfmt ".utf8))
        wav.append(bytes(UInt32(16)))  // fmt の長さ
        wav.append(bytes(UInt16(1)))  // PCM
        wav.append(bytes(UInt16(1)))  // モノラル
        wav.append(bytes(UInt32(rate)))
        wav.append(bytes(UInt32(rate * 2)))  // 1 秒あたりのバイト数
        wav.append(bytes(UInt16(2)))  // 1 サンプルのバイト数
        wav.append(bytes(UInt16(16)))  // ビット数
        wav.append(contentsOf: Array("data".utf8))
        wav.append(bytes(UInt32(samples.count)))
        wav.append(samples)
        return wav
    }()
}
#endif
