mod common;
use common::*;
mod cluster;
mod docker;
mod processes;
mod programs;
mod service;
mod site_certs;
mod store;
mod system;
use anyhow::{Result, bail};
use serde_json::{Value, json};

fn execute(cmd: &str, args: &[String]) -> Result<Value> {
    match cmd {
        "version" => Ok(version()),
        "system-info" => Ok(system::info()),
        "overview" => system::overview(args.first().is_some_and(|s| s == "--details")),
        "process-list" => Ok(processes::list()),
        "process-kill" => processes::kill(args),
        "programs" => programs::run(args),
        "docker" => docker::run(args),
        "cluster" => cluster::run(args),
        "site-certs" => site_certs::run(args),
        "app-store" => store::run(args),
        "" => bail!("usage: star-ssh-helper system-info --json"),
        _ => bail!("unknown command: {cmd}"),
    }
}
fn main() {
    let mut argv = std::env::args().skip(1);
    let cmd = argv.next().unwrap_or_default();
    match execute(&cmd, &argv.collect::<Vec<_>>()) {
        Ok(v) => {
            if !v.is_null() {
                println!("{v}");
            }
        }
        Err(err) => {
            let msg = format!("{err:#}");
            let usage = (cmd == "process-kill" && err.downcast_ref::<std::io::Error>().is_none())
                || msg.starts_with("usage:")
                || msg.starts_with("unknown command:")
                || msg.starts_with("unknown docker command:")
                || msg.starts_with("missing site-certs")
                || msg.starts_with("unknown site-certs");
            if cmd == "docker" && !usage {
                println!("{}", json!({"error":msg}));
            } else {
                eprintln!("{msg}");
            }
            std::process::exit(if usage { 2 } else { 1 });
        }
    }
}
