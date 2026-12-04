//! How much stack the command router's functions reserve, read from this
//! test binary's own machine code. A debug build gives a function's frame
//! room for every value it ever holds; the router once matched every
//! command in one function and reserved 868 KB of a worker's 2 MiB each time
//! it was polled, before the command itself ran. Each function of the
//! router, and each that makes or polls one command, must stay under
//! [`FRAME_BUDGET`].
//!
//! Only on x86-64 Linux, in a debug build: the frames are read off the
//! instructions that reserve them, which differ elsewhere.

use std::collections::BTreeMap;

/// The most stack one function of the router may reserve.
const FRAME_BUDGET: usize = 128 * 1024;

/// A section of the binary: its address, size and place in the file.
struct Section {
    address: u64,
    size: u64,
    offset: u64,
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(bytes[at..at + 2].try_into().unwrap())
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}

fn name_at(bytes: &[u8], at: usize) -> &str {
    let end = bytes[at..].iter().position(|&b| b == 0).unwrap();
    std::str::from_utf8(&bytes[at..at + end]).unwrap_or("")
}

/// The functions of an ELF file whose (mangled) names pass `wanted`, with
/// the bytes they start with.
fn functions(elf: &[u8], wanted: impl Fn(&str) -> bool) -> Vec<(&str, &[u8])> {
    assert_eq!(&elf[..4], b"\x7fELF", "an ELF file");
    assert_eq!(elf[4], 2, "a 64-bit ELF file");
    let table = u64_at(elf, 0x28) as usize;
    let entry = u16_at(elf, 0x3a) as usize;
    let count = u16_at(elf, 0x3c) as usize;
    let header = |index: usize| &elf[table + index * entry..table + (index + 1) * entry];
    let sections: Vec<Section> = (0..count)
        .map(|index| {
            let h = header(index);
            Section {
                address: u64_at(h, 16),
                offset: u64_at(h, 24),
                size: u64_at(h, 32),
            }
        })
        .collect();
    let symbols = (0..count)
        .find(|&index| u32_at(header(index), 4) == 2)
        .expect("the test binary has its symbols");
    let symtab = header(symbols);
    let (start, size) = (u64_at(symtab, 24) as usize, u64_at(symtab, 32) as usize);
    let strings = &sections[u32_at(symtab, 40) as usize];
    let mut found = Vec::new();
    for symbol in elf[start..start + size].as_chunks::<24>().0 {
        // Functions only.
        if symbol[4] & 0xf != 2 {
            continue;
        }
        let name = name_at(elf, strings.offset as usize + u32_at(symbol, 0) as usize);
        let value = u64_at(symbol, 8);
        if value == 0 || !wanted(name) {
            continue;
        }
        let Some(section) = sections
            .iter()
            .find(|s| s.address <= value && value < s.address + s.size && s.offset != 0)
        else {
            continue;
        };
        let at = (value - section.address + section.offset) as usize;
        found.push((name, &elf[at..(at + 96).min(elf.len())]));
    }
    found
}

/// The stack an x86-64 function reserves in its prologue: what it
/// subtracts from `rsp`, page by page or in a probing loop that counts
/// down to `r11`, and then the rest.
fn reserved(code: &[u8]) -> usize {
    let imm32 = |at: usize| u32_at(code, at) as usize;
    let mut probed = 0;
    let mut subtracted = 0;
    let mut at = 0;
    while at + 7 <= code.len() {
        match code[at..] {
            // sub r11, imm32: the probing loop's end.
            [0x49, 0x81, 0xeb, ..] => {
                probed += imm32(at + 3);
                at += 7;
            }
            // sub rsp, imm32
            [0x48, 0x81, 0xec, ..] => {
                subtracted += imm32(at + 3);
                at += 7;
            }
            // sub rsp, imm8
            [0x48, 0x83, 0xec, imm, ..] => {
                subtracted += imm as usize;
                at += 4;
            }
            // The first call ends the prologue.
            [0xe8, ..] => break,
            _ => at += 1,
        }
    }
    if probed > 0 {
        // The loop subtracts one page per round up to `r11`; its own
        // subtraction is counted in `probed`.
        probed + subtracted - 4096
    } else {
        subtracted
    }
}

#[test]
fn the_router_reserves_little_stack() {
    let binary = std::fs::read(std::env::current_exe().unwrap()).unwrap();
    // `Inner::dispatch` and `Inner::stream` of `account`, the closures and
    // async blocks in them, and what is made for each of those.
    let router = |name: &str| {
        name.contains("7account")
            && (name.contains("5Inner8dispatch") || name.contains("5Inner6stream"))
    };
    let mut frames: BTreeMap<usize, Vec<&str>> = BTreeMap::new();
    for (name, code) in functions(&binary, router) {
        frames.entry(reserved(code)).or_default().push(name);
    }
    let (largest, names) = frames
        .last_key_value()
        .expect("the router is in the binary");
    let count: usize = frames.values().map(Vec::len).sum();
    eprintln!(
        "the router's {count} functions reserve at most {largest} bytes ({})",
        names[0]
    );
    assert!(
        *largest > 0,
        "no frame was read: the prologues were not understood"
    );
    let over: Vec<_> = frames.range(FRAME_BUDGET + 1..).collect();
    assert!(
        over.is_empty(),
        "these reserve more than {FRAME_BUDGET} bytes of stack each time they run: {over:#?}"
    );
}

#[test]
fn prologues_are_read() {
    // sub rsp, 0x88
    assert_eq!(
        reserved(&[0x48, 0x81, 0xec, 0x88, 0, 0, 0, 0xe8, 0, 0, 0, 0]),
        0x88
    );
    // sub rsp, 0x18
    assert_eq!(
        reserved(&[0x48, 0x83, 0xec, 0x18, 0xe8, 0, 0, 0, 0, 0, 0, 0]),
        0x18
    );
    // Probed page by page: two pages, then 0x28.
    let pages = [
        0x48, 0x81, 0xec, 0, 0x10, 0, 0, 0x48, 0xc7, 0x04, 0x24, 0, 0, 0, 0, //
        0x48, 0x81, 0xec, 0, 0x10, 0, 0, 0x48, 0xc7, 0x04, 0x24, 0, 0, 0, 0, //
        0x48, 0x83, 0xec, 0x28, 0xe8, 0, 0, 0, 0, 0, 0, 0,
    ];
    assert_eq!(reserved(&pages), 0x2028);
    // The router before it was split: 0xd3000 in a loop, then 0xd28.
    let looped = [
        0x49, 0x89, 0xe3, // mov r11, rsp
        0x49, 0x81, 0xeb, 0, 0x30, 0x0d, 0, // sub r11, 0xd3000
        0x48, 0x81, 0xec, 0, 0x10, 0, 0, // sub rsp, 0x1000
        0x48, 0xc7, 0x04, 0x24, 0, 0, 0, 0, // mov qword [rsp], 0
        0x4c, 0x39, 0xdc, // cmp rsp, r11
        0x75, 0xef, // jne
        0x48, 0x81, 0xec, 0x28, 0x0d, 0, 0, // sub rsp, 0xd28
        0xe8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ];
    assert_eq!(reserved(&looped), 867_624);
}
