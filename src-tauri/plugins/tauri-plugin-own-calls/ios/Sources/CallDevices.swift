/// What the user chose for the microphone, the camera and the sound, and what
/// of it is on. A phone call holds the call: until it is over nothing is on,
/// and then all is as chosen, also what was chosen meanwhile. Off the screen
/// iOS gives no app the camera: it is off for the others too, until the app is
/// back. It knows nothing
/// of connections, so that choice, refusals and hold outlive each of them.
/// The same rules as Android's `CallDevices.kt`, where the camera goes on.
struct CallDevices: Equatable {
    enum Device: String { case microphone, camera }

    /// Why the call does not get a device that is chosen.
    enum Refusal: String { case blocked, unavailable }

    private var chosen: Set<Device> = []
    private(set) var refused: [Device: Refusal] = [:]
    private(set) var soundChosen: Bool

    /// Whether a phone call holds the call.
    private(set) var held: Bool
    /// The system itself has said so, or that none does.
    private var heardOfHolds = false

    /// Whether the app is off the screen.
    var away: Bool

    /// How often the call was muted outside the page.
    private(set) var mutes = 0

    init(sound: Bool, held: Bool, away: Bool = false) {
        soundChosen = sound
        self.held = held
        self.away = away
    }

    /// A hold, or its end. Once the system has said it itself its word alone
    /// counts: the page, which iOS stops off the screen, may say an older one.
    mutating func hold(_ on: Bool, bySystem: Bool) {
        if bySystem { heardOfHolds = true }
        if bySystem || !heardOfHolds { held = on }
    }

    /// Whether the others hear, or see, the user but for a hold.
    func chosen(_ device: Device) -> Bool { chosen.contains(device) && refused[device] == nil }

    func on(_ device: Device) -> Bool { chosen(device) && !held && !(device == .camera && away) }

    /// Whether the others are heard.
    var hears: Bool { soundChosen && !held }

    /// The user's own word, which also asks again for what was refused. Who
    /// speaks hears too.
    mutating func choose(_ device: Device, _ on: Bool) {
        refused[device] = nil
        if on { chosen.insert(device) } else { chosen.remove(device) }
        if on, device == .microphone { soundChosen = true }
    }

    /// Muted outside the page, which may hear of it late.
    mutating func muteOutside() {
        mutes += 1
        choose(.microphone, false)
    }

    /// Whether an unmute of the page counts, which knew of so many mutes
    /// outside it as the user pressed: a later one is the user's last word.
    func counts(knowing known: Int?) -> Bool { known.map { $0 >= mutes } ?? true }

    /// Who hears nobody is not heard either; hearing again leaves the
    /// microphone off.
    mutating func chooseSound(_ on: Bool) {
        soundChosen = on
        if !on {
            chosen.remove(.microphone)
            refused[.microphone] = nil
        }
    }

    /// The system gave no device. What is off by now was not refused; what the
    /// user does not allow the app is, also where a hold has it off.
    mutating func refuse(_ device: Device, _ why: Refusal) {
        if why == .blocked ? chosen.contains(device) : on(device) { refused[device] = why }
    }
}
