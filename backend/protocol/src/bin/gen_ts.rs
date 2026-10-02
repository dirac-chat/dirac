//! Writes the generated TypeScript to the path given, or to standard output.

fn main() -> std::io::Result<()> {
    let ts = dirac_protocol::typescript::generate();
    match std::env::args().nth(1) {
        Some(path) => std::fs::write(path, ts),
        None => {
            print!("{ts}");
            Ok(())
        }
    }
}
