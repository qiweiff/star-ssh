// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    match args.first().and_then(|value| value.to_str()) {
        Some("mcp") => run_mcp_mode(&args[1..]),
        Some("ssh-service") => run_ssh_service_mode(&args[1..]),
        _ => star_ssh_lib::run(),
    }
}

fn run_ssh_service_mode(args: &[std::ffi::OsString]) {
    let result = required_path_argument(args, "--data-dir").and_then(star_ssh_lib::run_ssh_service);
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run_mcp_mode(args: &[std::ffi::OsString]) {
    let result = required_path_argument(args, "--data-dir").and_then(star_ssh_lib::run_mcp_server);
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn required_path_argument(
    args: &[std::ffi::OsString],
    name: &str,
) -> Result<std::path::PathBuf, String> {
    let index = args
        .iter()
        .position(|value| value == name)
        .ok_or_else(|| format!("Missing required argument: {name}"))?;
    args.get(index + 1)
        .map(std::path::PathBuf::from)
        .ok_or_else(|| format!("Missing value for argument: {name}"))
}
