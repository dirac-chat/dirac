// The rules of a call that need neither LiveKit nor a phone, the same as in
// Android's `CallDevicesTest.kt` and `GivenTest.kt`. On a Mac:
//
//   swiftc ios/Sources/{CallDevices,Gate,Given,HalfBack}.swift ios/Tests/main.swift -o rules && ./rules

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
    var one = devices(camera: true)
    one.held = true
    check("a hold turns all off", are(one, false, false, false))
    check("a hold changes no choice", one.chosen(.microphone) && one.chosen(.camera) && one.soundChosen)
    one.held = false
    check("a hold brings back what was chosen", are(one, true, true, true))
}

do {
    var before = devices(camera: true)
    before.choose(.microphone, false)
    before.held = true
    before.held = false
    check("what is chosen right before a hold counts after it", are(before, false, true, true))

    var within = devices()
    within.held = true
    within.choose(.microphone, false)
    within.choose(.camera, true)
    check("nothing turns on in a hold", are(within, false, false, false))
    within.held = false
    check("what is chosen in a hold counts after it", are(within, false, true, true))
}

do {
    var one = devices(camera: true)
    one.away = true
    check("off the screen the camera alone is off", are(one, true, false, true) && one.chosen(.camera))
    one.held = true
    one.away = false
    check("a hold goes on when the app is back", are(one, false, false, false))
    one.held = false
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
    one.held = true
    one.held = false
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

/// What LiveKit has published, as the gate asks for it.
final class Shelf: @unchecked Sendable {
    var all: [Gate.Kind: [AnyObject]] = [:]
    func gate(encrypted: Bool = true) -> Gate { Gate(encrypted: encrypted) { self.all[$0] ?? [] } }
}

do {
    let (shelf, old, new) = (Shelf(), Picture(), Picture())
    let gate = shelf.gate()
    gate.turn(.voice, true)
    check("nothing leaves before it is published", !gate.isOpen(.voice))
    shelf.all[.voice] = [old]
    check("nothing leaves before its encryption works", !gate.isOpen(.voice))
    gate.secure(old, true)
    check("then it does, and nothing else", gate.isOpen(.voice) && !gate.isOpen(.picture))
    shelf.all[.voice] = []
    check("what LiveKit takes back is closed with no word of it", !gate.isOpen(.voice))
    shelf.all[.voice] = [new]
    check("what it publishes anew by itself stays closed", !gate.isOpen(.voice))
    shelf.all[.voice] = [new, old]
    check("one that is not encrypted closes all", !gate.isOpen(.voice))
    shelf.all[.voice] = [new]
    gate.secure(new, true)
    check("until its own encryption works", gate.isOpen(.voice))
    gate.secure(new, false)
    check("and as soon as that ends", !gate.isOpen(.voice))
}

do {
    let (shelf, one) = (Shelf(), Picture())
    let gate = shelf.gate()
    shelf.all = [.voice: [one], .picture: [one]]
    gate.secure(one, true)
    check("what is off is closed", !gate.isOpen(.voice) && !gate.isOpen(.picture))
    gate.turn(.voice, true)
    gate.turn(.picture, true)
    check("what is on is open", gate.isOpen(.voice) && gate.isOpen(.picture))
    gate.turn(.voice, false)
    check("off counts at once, for that one", !gate.isOpen(.voice) && gate.isOpen(.picture))
    gate.close()
    gate.turn(.voice, true)
    gate.secure(one, true)
    check("after the end it never opens", Gate.Kind.allCases.allSatisfy { !gate.isOpen($0) })
}

do {
    let shelf = Shelf()
    let gate = shelf.gate(encrypted: false)
    gate.turn(.voice, true)
    check("without encryption too only what is published", !gate.isOpen(.voice))
    shelf.all[.voice] = [Picture()]
    check("needs no encryption where the room has none", gate.isOpen(.voice))
}

do {
    var one = HalfBack()
    check("all is published", (0 ..< 100).allSatisfy { _ in !one.look(missing: 0) })
    check("a slow microphone has its time", (1 ..< HalfBack.times).allSatisfy { _ in !one.look(missing: 1) })
    check("then the connection is given up", one.look(missing: 1))
    var two = HalfBack()
    for _ in 1 ..< HalfBack.times { _ = two.look(missing: 2) }
    check("one that comes gives the other its time", !two.look(missing: 1) && !two.look(missing: 1))
    var three = HalfBack()
    for _ in 1 ..< HalfBack.times { _ = three.look(missing: 1) }
    three.anew()
    check("a loss begins it anew", !three.look(missing: 1))
}

do {
    var one = devices()
    one.held = true
    one.refuse(.microphone, .unavailable)
    check("what a hold turned off is not refused", one.refused.isEmpty)
    one.refuse(.microphone, .blocked)
    one.held = false
    check("what is not allowed stays off after a hold", !one.on(.microphone))
}

print(failed == 0 ? "ok" : "\(failed) failed")
exit(failed == 0 ? 0 : 1)
