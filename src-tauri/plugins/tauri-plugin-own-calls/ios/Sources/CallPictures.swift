import LiveKit
import UIKit
import WebKit

/// The pictures of the call, under the page: the page's ground is open where
/// its tiles are, and says where that is each time it changes.
///
/// The page tells `{stage: {x, y, w, h}, ground: "#rrggbb", tiles: [{id, x, y,
/// w, h, radius, whole}]}` in its own pixels, which are the web view's points,
/// the tiles from the lowest up: nothing is seen outside the stage, `whole`
/// leaves nothing of a picture out. `{tiles: []}` without a stage is the end.
/// It hears `{live: [id]}`, the tiles that have a picture now, and draws what
/// it likes in the others. The same as Android's `CallPictures.kt`; the page's
/// side of the way is `PAGE` in `../../src/ios.rs`.
@MainActor
final class CallPictures: NSObject {
    struct Tile: Decodable {
        let id: String
        let x, y, w, h: CGFloat
        let radius: CGFloat?
        let whole: Bool?
    }

    private struct Told: Decodable {
        struct Stage: Decodable { let x, y, w, h: CGFloat }
        let stage: Stage?
        let ground: String?
        let tiles: [Tile]
    }

    /// Where the pictures come from: the call that runs.
    @MainActor
    protocol Source: AnyObject {
        /// The track of the page's `id`.
        func track(_ id: String) -> VideoTrack?
        func mirrored(_ id: String) -> Bool
        /// What is seen, and how large in the screen's pixels: the rest need
        /// not be fetched.
        func seen(_ sizes: [String: Dimensions])
    }

    static let handler = "diracCallPictures"

    private weak var web: WKWebView?
    private let layer = UIView()
    private var pictures: [String: Picture] = [:]
    private var tiles: [Tile] = []
    private var stage: CGRect?
    private var told: Set<String> = []
    private var noted = ""
    private var before: (opaque: Bool, page: UIColor?, scroll: UIColor?)?

    weak var source: Source? {
        didSet {
            guard oldValue !== source else { return }
            drop()
            follow()
        }
    }

    /// The app is not on the screen: nothing need be fetched, and what is
    /// shown stays.
    var away = false {
        didSet { if oldValue != away { follow() } }
    }

    init(under web: WKWebView) {
        self.web = web
        super.init()
        layer.clipsToBounds = true
        layer.isUserInteractionEnabled = false
        web.configuration.userContentController.add(Weakly(self), name: Self.handler)
    }

    private func place(_ news: Told) {
        guard let web, let stage = news.stage else { return clear() }
        tiles = news.tiles
        self.stage = CGRect(x: stage.x, y: stage.y, width: stage.w, height: stage.h)
        if layer.superview !== web.superview { web.superview?.insertSubview(layer, belowSubview: web) }
        layer.frame = web.convert(self.stage!, to: web.superview)
        if before == nil {
            before = (web.isOpaque, web.backgroundColor, web.scrollView.backgroundColor)
            web.isOpaque = false
            web.backgroundColor = .clear
            web.scrollView.backgroundColor = .clear
        }
        layer.backgroundColor = news.ground.flatMap(UIColor.init(hex:))
        follow()
    }

    /// The tracks have changed, or the tiles.
    func follow() {
        guard let source else { return }
        let named = Set(tiles.map(\.id))
        for id in pictures.keys where !named.contains(id) { pictures.removeValue(forKey: id)?.removeFromSuperview() }
        for tile in tiles {
            let track = source.track(tile.id)
            // One that lost its track keeps what it shows until the next
            // comes: the page covers it when the person has the camera off.
            guard track != nil || pictures[tile.id] != nil else { continue }
            let picture = pictures[tile.id] ?? Picture { [weak self] in self?.tell() }
            pictures[tile.id] = picture
            layer.addSubview(picture) // in the page's order
            picture.frame = CGRect(
                x: tile.x - (stage?.minX ?? 0), y: tile.y - (stage?.minY ?? 0), width: tile.w, height: tile.h
            )
            picture.layer.cornerRadius = tile.radius ?? 0
            picture.show(track, whole: tile.whole ?? false, mirrored: source.mirrored(tile.id))
        }
        // Before the page has said where its tiles are, nothing is known.
        if let stage {
            let scale = layer.traitCollection.displayScale
            let seen = tiles.filter {
                // A stage without room shows none of them, and they stay for when it has some again.
                !away && !stage.isEmpty && $0.w > 0 && $0.h > 0 && stage.intersects(CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h))
            }
            note("\(tiles.count), \(seen.count) of them seen", stage.height)
            source.seen(Dictionary(
                seen.map { ($0.id, Dimensions(width: Int32($0.w * scale), height: Int32($0.h * scale))) },
                uniquingKeysWith: { first, _ in first }
            ))
        }
        tell()
    }

    /// Logs how many pictures the page has placed as that changes, and how high it shows them.
    private func note(_ placed: String, _ height: CGFloat) {
        guard placed != noted else { return }
        noted = placed
        log("pictures the page placed: \(placed), in \(Int(height)) points")
    }

    private func drop() {
        pictures.values.forEach { $0.removeFromSuperview() }
        pictures = [:]
        tell()
    }

    private func tell() {
        let live = Set(pictures.filter { $0.value.live }.keys)
        guard live != told else { return }
        told = live
        guard let news = try? JSONSerialization.data(withJSONObject: ["live": Array(live)]),
              // As text within text: a name can hold anything.
              let quoted = try? JSONEncoder().encode(String(decoding: news, as: UTF8.self)) else { return }
        web?.evaluateJavaScript("window.__diracCallPictures?.hear(\(String(decoding: quoted, as: UTF8.self)))")
    }

    /// The call's page is gone, or another one loads: the web view has its
    /// ground back.
    func clear() {
        tiles = []
        if stage != nil {
            note("none", 0)
            source?.seen([:])
        }
        stage = nil
        drop()
        layer.removeFromSuperview()
        if let web, let before {
            web.isOpaque = before.opaque
            web.backgroundColor = before.page
            web.scrollView.backgroundColor = before.scroll
        }
        before = nil
    }

    /// The web view keeps its handlers for good.
    private final class Weakly: NSObject, WKScriptMessageHandler {
        private weak var pictures: CallPictures?

        init(_ pictures: CallPictures) { self.pictures = pictures }

        func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let text = message.body as? String,
                  let news = try? JSONDecoder().decode(Told.self, from: Data(text.utf8)) else { return }
            pictures?.place(news)
        }
    }
}

/// One tile's picture. Another track comes over the one before, which goes
/// once the new one has drawn: so nothing is empty in between.
@MainActor
private final class Picture: UIView {
    private var track: VideoTrack?
    private var views: [VideoView] = []
    private let drawn: () -> Void
    private(set) var live = false

    init(drawn: @escaping () -> Void) {
        self.drawn = drawn
        super.init(frame: .zero)
        clipsToBounds = true
        layer.cornerCurve = .continuous
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) { fatalError("made in code only") }

    func show(_ track: VideoTrack?, whole: Bool, mirrored: Bool) {
        if let track, track !== self.track {
            self.track = track
            let view = VideoView(frame: bounds)
            view.transitionMode = .none
            view.add(delegate: self)
            view.track = track
            views.append(view)
            addSubview(view)
        }
        for view in views {
            view.frame = bounds
            view.layoutMode = whole ? .fit : .fill
            view.mirrorMode = mirrored ? .mirror : .off
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        views.forEach { $0.frame = bounds }
    }

    fileprivate func rendered(_ view: VideoView) {
        guard let at = views.firstIndex(where: { $0 === view }) else { return }
        views[..<at].forEach { $0.removeFromSuperview() }
        views.removeFirst(at)
        live = true
        drawn()
    }
}

extension Picture: VideoViewDelegate {
    nonisolated func videoView(_ videoView: VideoView, didUpdate isRendering: Bool) {
        guard isRendering else { return }
        Task { @MainActor in self.rendered(videoView) }
    }
}

extension UIColor {
    /// `#rrggbb`, as the page writes its colors.
    convenience init?(hex: String) {
        guard hex.count == 7, hex.hasPrefix("#"), let all = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        self.init(
            red: CGFloat(all >> 16 & 0xFF) / 255, green: CGFloat(all >> 8 & 0xFF) / 255,
            blue: CGFloat(all & 0xFF) / 255, alpha: 1
        )
    }
}
