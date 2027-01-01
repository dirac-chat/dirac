// The rules of a call that need neither LiveKit nor a phone, the same as in
// Android's `CallDevicesTest.kt` and `GivenTest.kt`. On a Mac:
//
//   swiftc ios/Sources/{CallDevices,Gate,Given,HalfBack,InTurn,Torn,Turns}.swift ios/Tests/main.swift -o rules && ./rules

import Foundation

var failed = 0

func check(_ what: String, _ holds: Bool, line: Int = #line) {
    if !holds {
        failed += 1
        print("not ok, line \(line): \(what)")
    }
}

func devices(microphone: Bool = true, camera: Bool = false) -> CallDevices {
    var all = CallDevices(sound: true, held: false)
    if microphone { all.choose(.microphone, true) }
    if camera { all.choose(.camera, true) }
    return all
}

/// Microphone, camera, sound: what is on.
func are(_ all: CallDevices, _ microphone: Bool, _ camera: Bool, _ sound: Bool) -> Bool {
    all.on(.microphone) == microphone && all.on(.camera) == camera && all.hears == sound
}

do {
    var one = devices()
    one.hold(true, bySystem: false)
    check("the page says that a phone call holds it", are(one, false, false, false))
    one.hold(false, bySystem: false)
    check("and that none does", are(one, true, false, true))
    one.hold(true, bySystem: true)
    one.hold(false, bySystem: false)
    check("an older word of the page ends no hold of the system's", are(one, false, false, false))
    one.choose(.microphone, false)
    one.hold(false, bySystem: true)
    check("muted while held is muted after it", are(one, false, false, true))
    one.hold(true, bySystem: false)
    check("nor does it begin one", are(one, false, false, true))
}

do {
    var one = devices(camera: true)
    one.hold(true, bySystem: true)
    check("a hold turns all off", are(one, false, false, false))
    check("a hold changes no choice", one.chosen(.microphone) && one.chosen(.camera) && one.soundChosen)
    one.hold(false, bySystem: true)
    check("a hold brings back what was chosen", are(one, true, true, true))
}

do {
    var before = devices(camera: true)
    before.choose(.microphone, false)
    before.hold(true, bySystem: true)
    before.hold(false, bySystem: true)
    check("what is chosen right before a hold counts after it", are(before, false, true, true))

    var within = devices()
    within.hold(true, bySystem: true)
    within.choose(.microphone, false)
    within.choose(.camera, true)
    check("nothing turns on in a hold", are(within, false, false, false))
    within.hold(false, bySystem: true)
    check("what is chosen in a hold counts after it", are(within, false, true, true))
}

do {
    var one = devices(camera: true)
    one.away = true
    check("off the screen the camera alone is off", are(one, true, false, true) && one.chosen(.camera))
    one.hold(true, bySystem: true)
    one.away = false
    check("a hold goes on when the app is back", are(one, false, false, false))
    one.hold(false, bySystem: true)
    check("and then all is as chosen", are(one, true, true, true))
}

do {
    var one = devices(camera: true)
    one.choose(.camera, false)
    one.refuse(.camera, .unavailable)
    check("what is off is not refused", one.refused.isEmpty)
}

do {
    var one = devices(camera: true)
    one.refuse(.camera, .blocked)
    check("a refusal is told", one.refused == [.camera: .blocked])
    one.hold(true, bySystem: true)
    one.hold(false, bySystem: true)
    check("a refused device stays off", are(one, true, false, true) && !one.chosen(.camera))
    one.choose(.camera, true)
    check("the user's word asks again", one.refused.isEmpty && one.on(.camera))
}

do {
    var one = devices()
    one.chooseSound(false)
    check("who hears nobody is not heard", are(one, false, false, false))
    one.chooseSound(true)
    check("hearing again leaves the microphone off", are(one, false, false, true))
    one.chooseSound(false)
    one.choose(.microphone, true)
    check("who speaks hears", are(one, true, false, true))
}

final class Picture {}

do {
    var given = Given<Picture>()
    let (old, new, third) = (Picture(), Picture(), Picture())
    check("a first picture is news", given.give("bob", by: 1, old))
    check("a server takes nobody away who is at another", !given.give("bob", by: 2, nil) && !given.drop(2))
    check("who moves is seen at the new server", given.give("bob", by: 2, new))
    check("the old server's end is no news", !given.give("bob", by: 1, nil) && given["bob"] === new)
    check("the end at the last one is", given.give("bob", by: 2, nil) && given["bob"] == nil)
    check("and they can come again", given.give("bob", by: 3, third) && given["bob"] === third)
}

do {
    var given = Given<Picture>()
    let one = Picture()
    given.give("bob", by: 1, one)
    given.give("bob", by: 2, Picture())
    given.give("eve", by: 2, Picture())
    check("a connection that ends takes its own along", given.drop(2) && given["eve"] == nil && given["bob"] === one)
}

do {
    let gate = Gate()
    check("what is off is closed", Gate.Kind.allCases.allSatisfy { !gate.isOpen($0) })
    gate.turn(.voice, true)
    check("what is on is open, and nothing else", gate.isOpen(.voice) && !gate.isOpen(.picture))
    gate.turn(.picture, true)
    gate.turn(.voice, false)
    check("off counts at once, for that one", !gate.isOpen(.voice) && gate.isOpen(.picture))
    gate.close()
    gate.turn(.voice, true)
    check("after the end it never opens", Gate.Kind.allCases.allSatisfy { !gate.isOpen($0) })
}

do {
    let (all, old, new) = (OneVoice(), Gate(), Gate())
    check("a microphone nobody asked for is silent", !all.isOpen)
    all.enter(old)
    check("also for one that has it off", !all.isOpen)
    old.turn(.voice, true)
    check("one that has it on is heard", all.isOpen)
    all.enter(new)
    new.turn(.voice, true)
    check("two at once are not", !all.isOpen)
    old.close()
    check("nor while the old one ends, which would carry the voice too", !all.isOpen)
    check("once it is gone the new one is", all.leave(old) && all.isOpen)
    check("which is told once", !all.leave(old))
    new.turn(.voice, false)
    check("and it alone says when", !all.isOpen)
}

do {
    var one = Torn()
    check("a call torn before anything got out is given up", (0 ..< 3).allSatisfy { _ in one.givesUp() })
    check("not without end", !one.givesUp() && !one.givesUp())
    one.anew()
    check("what got out begins it anew", one.givesUp())
}

do {
    func looks(_ told: inout Told, _ times: Int, signals: Bool = true, on: Bool = true, differs: Bool = true) -> [Told.Then] {
        (0 ..< times).map { _ in told.look(signals: signals, on: on, differs: differs) }.filter { $0 != .nothing }
    }
    var one = Told()
    check("an answer on its way is waited for", looks(&one, Told.first - 1).isEmpty && looks(&one, 1, differs: false).isEmpty)
    check("nothing is told while the line is away", looks(&one, 50, signals: false).isEmpty)
    check("at once when it is back", looks(&one, 1) == [.tellAgain])
    check("nothing where the server knows", looks(&one, 500, differs: false).isEmpty)
    check("it is told three times", looks(&one, Told.last) == [.tellAgain, .tellAgain, .tellAgain] && !one.stubborn)
    check("then it is stubborn", looks(&one, 1).isEmpty && one.stubborn)
    check("and given up, once", looks(&one, Told.over - Told.last - 1) == [.giveUp])
    check("then told every ten seconds", looks(&one, 2 * Told.later) == [.tellAgain, .tellAgain])
    check("what the user does begins it anew", looks(&one, Told.first - 1, on: false).isEmpty && !one.stubborn)
    check("also where it is then told again", looks(&one, 1, on: false) == [.tellAgain])
    check("what helps ends it", looks(&one, 1, differs: false).isEmpty && !one.stubborn)
}

do {
    var one = KeptBack()
    one.look(whole: false, out: false)
    one.look(whole: true, out: false)
    check("a call that begins keeps nothing back", !one.on)
    one.look(whole: false, out: true)
    check("nor one whose sound goes on, or who has nothing on", !one.on)
    one.look(whole: false, out: false)
    check("what does not get out since the line is away is kept back", one.on)
    one.look(whole: true, out: false)
    check("also once the line is back", one.on)
    one.look(whole: true, out: true)
    check("until it gets out", !one.on)
    one.look(whole: true, out: false)
    check("what is only being turned on is not", !one.on)
}

do {
    var one = Arrival()
    one.look(connected: false, on: false, out: false)
    check("a call without its server has not arrived", !one.yes)
    one.look(connected: true, on: true, out: false)
    check("nor one that only hears, as long as what is on never got out", !one.yes)
    one.look(connected: false, on: true, out: true)
    check("nor by what got out on a connection that is gone", !one.yes)
    one.look(connected: true, on: true, out: true)
    check("it has once something got out", one.yes)
    one.look(connected: false, on: true, out: false)
    check("and for good: what comes after is a loss", one.yes)
    var silent = Arrival()
    silent.look(connected: true, on: false, out: false)
    check("who has nothing on needs the connection alone", silent.yes)
}

/// A call over a whole line whose way out does not stand, a second at a time, as `CallMedia` and
/// `OwnCall` look: whether its page is told that it has arrived, and that something is kept back.
struct WayOut {
    var arrival = Arrival()
    var kept = KeptBack()
    var stuck = Stuck()
    var out: Set<Gate.Kind> = []
    var another = Another()
    var connections = 1
    var now: TimeInterval = 1000

    mutating func goes(seconds: Int = 1, on: Set<Gate.Kind>, giving: Set<Gate.Kind>? = nil, whole: Bool = true) {
        for kind in Gate.Kind.allCases where !on.contains(kind) || out.contains(kind) { stuck.ends(kind) }
        for _ in 0 ..< seconds {
            stuck.look(on.subtracting(out).intersection(giving ?? on), whole: whole)
            if stuck.isForGood { if another.isDue(now) { connections += 1; stuck = Stuck() } else { stuck.isKept() } }
            now += 1
            kept.look(whole: whole, out: on.isSubset(of: out))
            arrival.look(connected: whole, on: !on.isEmpty, out: !on.isDisjoint(with: out))
        }
    }

    var tells: Bool { arrival.yes && (kept.on || stuck.on) }
}

do {
    var muted = WayOut()
    muted.goes(seconds: 30, on: [])
    check("who joins with nothing on is told nothing", !muted.tells)
    muted.goes(seconds: 5, on: [.voice])
    check("nor at once as they unmute", !muted.tells)
    muted.goes(on: [.voice])
    check("but when that has not got out for a while", muted.tells)
    muted.out = [.voice]
    muted.goes(on: [.voice])
    check("until it does", !muted.tells)
    muted.goes(seconds: 6, on: [.voice, .picture])
    check("so it is with the camera while the voice gets out", muted.tells)
    muted.goes(on: [.voice])
    check("until that is off", !muted.tells)

    var again = WayOut()
    again.goes(seconds: 3, on: [.voice])
    check("the first wait is none of it", !again.arrival.yes)
    again.goes(on: [])
    again.goes(seconds: 5, on: [.voice])
    check("who mutes and unmutes in it has their time again", again.arrival.yes && !again.tells)
    again.goes(on: [.voice])
    check("and is told then", again.tells)

    // While iOS asks, the microphone counts as off.
    var asked = WayOut()
    asked.goes(seconds: 8, on: [])
    asked.goes(seconds: 5, on: [.voice])
    check("so has who answers iOS after the connection", !asked.tells)
    asked.goes(on: [.voice])
    check("and is told then, too", asked.tells)

    var silent = WayOut()
    silent.goes(on: [])
    silent.goes(seconds: 30, on: [.voice], giving: [])
    check("a microphone that gives nothing is no fault of the way out", !silent.tells)
    silent.goes(seconds: 6, on: [.voice])
    check("its time begins as it gives something", silent.tells)
    check("nor does it cost a connection", silent.connections == 1)

    var never = WayOut()
    never.goes(seconds: 19, on: [.voice])
    check("what does not get out is given its time", never.connections == 1)
    never.goes(on: [.voice])
    check("and then another connection", never.connections == 2)
    never.goes(seconds: 40, on: [.voice])
    check("and two more", never.connections == 4)
    never.goes(seconds: 119, on: [.voice])
    check("of which the last is kept for two minutes", never.connections == 4)
    check("and still told of", never.stuck.on)
    never.goes(on: [.voice])
    check("then there is one more", never.connections == 5)
    never.goes(seconds: 119, on: [.voice])
    check("and no more than that", never.connections == 5)
    never.goes(seconds: 1, on: [.voice])
    check("every two minutes", never.connections == 6)
    // The server answers again: without a press.
    never.out = [.voice]
    never.another.anew()
    never.goes(on: [.voice])
    check("until it gets out by itself", !never.stuck.on && never.connections == 6)
    never.out = []
    never.goes(seconds: 60, on: [.voice])
    check("after which it has all three again", never.connections == 9)

    var away = WayOut()
    away.goes(seconds: 15, on: [.voice])
    away.goes(seconds: 15, on: [.voice], whole: false)
    away.goes(seconds: 19, on: [.voice])
    check("a line that comes back is given its time again", away.connections == 1)
    away.goes(on: [.voice])
    check("once", away.connections == 2)

    var late = WayOut()
    late.out = [.voice]
    late.goes(seconds: 60, on: [.voice])
    late.goes(seconds: 19, on: [.voice, .picture])
    check("a camera turned on later has its own", late.connections == 1)
    late.goes(on: [.voice, .picture])
    check("also beside a voice that gets out", late.connections == 2)
}

do {
    var one = HalfBack()
    check("all is published", (0 ..< 100).allSatisfy { _ in !one.look(signals: true, missing: 0) })
    check("a slow microphone has its time", (1 ..< HalfBack.times).allSatisfy { _ in !one.look(signals: true, missing: 1) })
    check("then the connection is given up", one.look(signals: true, missing: 1))
    var two = HalfBack()
    for _ in 1 ..< HalfBack.times { _ = two.look(signals: true, missing: 2) }
    check("one that comes gives the other its time", !two.look(signals: true, missing: 1) && !two.look(signals: true, missing: 1))
    var three = HalfBack()
    for _ in 1 ..< HalfBack.times { _ = three.look(signals: true, missing: 1) }
    three.anew()
    check("a loss begins it anew", !three.look(signals: true, missing: 1))
    var four = HalfBack()
    check("a line that is away for a moment is not missed", (1 ..< HalfBack.deafTimes).allSatisfy { _ in !four.look(signals: false, missing: 0) })
    check("one that stays away is", four.look(signals: false, missing: 0))
}

do {
    var one = devices()
    one.hold(true, bySystem: true)
    one.refuse(.microphone, .unavailable)
    check("what a hold turned off is not refused", one.refused.isEmpty)
    one.refuse(.microphone, .blocked)
    one.hold(false, bySystem: true)
    check("what is not allowed stays off after a hold", !one.on(.microphone))
    one.chooseSound(false)
    check("who turns the sound off is not asked for a microphone again", one.refused.isEmpty)
}

do {
    var one = devices()
    one.muteOutside()
    check("a mute outside the page turns the microphone off", !one.on(.microphone) && one.mutes == 1)
    check("an unmute from before it does not count", !one.counts(knowing: 0))
    check("one that knew of it does", one.counts(knowing: 1) && one.counts(knowing: nil))
    one.choose(.microphone, true)
    one.muteOutside()
    check("the next mute again counts more", !one.counts(knowing: 1))
}

do {
    let gate = Gate()
    gate.turn(.voice, true)
    gate.turn(.picture, true)
    let mute = Hush.taken(by: "microphone", on: false)
    Hush.shared.begin(mute)
    check("a mute counts before the call has done it", !gate.isOpen(.voice) && gate.isOpen(.picture))
    Hush.shared.begin(mute)
    Hush.shared.end(mute)
    check("and as long as one is not done", !gate.isOpen(.voice))
    Hush.shared.end(mute)
    check("a word for no call leaves nothing shut", gate.isOpen(.voice) && gate.isOpen(.picture))
    // The unmute after it is done in its turn.
    Hush.shared.begin(mute)
    gate.turn(.voice, false)
    Hush.shared.end(mute)
    check("the call has done it", !gate.isOpen(.voice))
    gate.turn(.voice, true)
    check("and undone it", gate.isOpen(.voice))
    // An unmute still waits for the main thread as the next mute comes.
    Hush.shared.begin(mute)
    gate.turn(.voice, true)
    check("an unmute that is done late opens nothing", !gate.isOpen(.voice))
    gate.turn(.voice, false)
    Hush.shared.end(mute)
    check("and the mute stays", !gate.isOpen(.voice))
    gate.turn(.voice, true)
    Hush.shared.end(mute)
    let word = ProcessInfo.processInfo.systemUptime
    Hush.shared.begin(mute)
    check("an end too many takes nothing from the next mute", !gate.isOpen(.voice))
    check("when it was said", (Hush.shared.since(mute) ?? 0) >= word && Hush.shared.since([.picture]) == nil)
    Hush.shared.end(mute)
    check("and then no more", Hush.shared.since(mute) == nil && gate.isOpen(.voice))
    let both: Set<Gate.Kind> = [.voice, .picture]
    check("what takes sound and picture away", Hush.taken(by: "hold", on: true) == both
        && Hush.taken(by: "hangUp", on: false) == both && Hush.taken(by: "close", on: false) == both)
    check("what takes one", Hush.taken(by: "sound", on: false) == [.voice] && Hush.taken(by: "camera", on: false) == [.picture])
    check("and outside the page", Hush.taken(outside: "hold") == both && Hush.taken(outside: "end") == both
        && Hush.taken(outside: "mute") == [.voice] && Hush.taken(outside: "unmute").isEmpty && Hush.taken(outside: "resume").isEmpty)
    check("turning on takes nothing", ["microphone", "camera", "sound"].allSatisfy { Hush.taken(by: $0, on: true).isEmpty }
        && Hush.taken(by: "hold", on: false).isEmpty && Hush.taken(by: "flip", on: false).isEmpty)
}

do {
    var main = Turns()
    for i in 0 ... 20 { main.turn(at: 10 + Double(i) * 0.05, worked: Double(i) * 0.001) }
    let fine = main.longest(until: 11.02, worked: 0.021)
    check("a thread that turns is on time", fine.took < 0.06)
    // It stands for 0.4 s, and its turn is taken just before the word.
    main.turn(at: 11.4, worked: 0.03)
    let held = main.longest(until: 11.401, worked: 0.031)
    check("a standstill shows although a turn came before the word", abs(held.took - 0.4) < 0.001)
    check("and that it was over just before", held.ended < 0.002)
    check("and that it was not at work", abs(held.worked - 0.01) < 0.001)
    let lasts = main.longest(until: 12, worked: 0.6)
    check("one that still lasts shows too", abs(lasts.took - 0.6) < 0.001 && lasts.ended == 0)
    check("one that was over before a press is told as that", abs(main.longest(until: 11.7, worked: 0.03).ended - 0.3) < 0.001)
    for i in 1 ... 30 { main.turn(at: 11.4 + Double(i) * 0.05, worked: 0.03) }
    check("one from long before does not", main.longest(until: 12.91, worked: 0.03).took < 0.06)
}

// A server that is slow to be told of a picture, as LiveKit has it: it refuses what is asked meanwhile.
@MainActor final class Slow {
    var on = true, busy = false, refusals = 0, told = 0
    func tell(_ on: Bool) async -> Bool {
        guard !busy else { refusals += 1; return false }
        busy = true
        try? await Task.sleep(nanoseconds: 20_000_000)
        (self.on, busy, told) = (on, false, told + 1)
        return true
    }
}
let (slow, turns) = (Slow(), InTurn<Int>(pause: 5_000_000))
var wanted = false
let act: @MainActor (Bool) async -> Bool = { _ in await slow.tell(wanted) }
turns.ask(1, act)
await Task.yield()
wanted = true
for _ in 0 ..< 5 { turns.ask(1, act) }
try? await Task.sleep(nanoseconds: 200_000_000)
check("somebody who is back at once is asked for", slow.on && slow.refusals == 0)
check("and once, however often that is said", slow.told == 2)
var tries: [Bool] = []
turns.ask(2, again: true) { again in tries.append(again); return tries.count == 3 }
try? await Task.sleep(nanoseconds: 200_000_000)
check("what fails is tried again, as it was asked", tries == [true, true, true])
tries = []
turns.ask(3) { again in tries.append(again); return false }
try? await Task.sleep(nanoseconds: 50_000_000)
turns.close()
let sofar = tries.count
try? await Task.sleep(nanoseconds: 100_000_000)
check("until the connection ends", sofar > 1 && tries.count <= sofar + 1)

print(failed == 0 ? "ok" : "\(failed) failed")
exit(failed == 0 ? 0 : 1)
