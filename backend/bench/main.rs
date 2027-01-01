//! Linux-only comparison driver. Built as a binary of the interop client.
#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
fn main() -> anyhow::Result<()> {
    linux::run()
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("Use backend/bench/run.sh in a Linux environment.");
    std::process::exit(2);
}
