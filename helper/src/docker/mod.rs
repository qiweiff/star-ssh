mod apt;
mod command;
mod engine;
mod rows;
#[cfg(test)]
mod tests;

use anyhow::{Result, bail, ensure};
use command::output;
pub(crate) use engine::{default_context, inspect_engine};
use rows::*;
use serde_json::{Value, json};
const FORMAT: &str = "{{json .}}";

fn flag<'a>(args: &'a [String], name: &str, fallback: &'a str) -> &'a str {
    args.windows(2)
        .find(|p| p[0] == name)
        .map_or(fallback, |p| &p[1])
}
fn action(args: &[&str]) -> Result<Value> {
    Ok(json!({"ok":true,"output":output(args)?.trim()}))
}
fn creation(args: &[&str], key: &str) -> Result<Value> {
    let v = output(args)?;
    Ok(json!({"ok":true,"output":v.trim(),(key):v.trim()}))
}
fn argument<'a>(args: &'a [String], usage: &str) -> Result<&'a str> {
    let name = args.first().map(String::as_str).unwrap_or_default();
    ensure!(
        !name.trim().is_empty() && !name.starts_with('-'),
        "usage: star-ssh-helper docker {usage}"
    );
    Ok(name)
}
pub fn run(args: &[String]) -> Result<Value> {
    let Some((cmd, args)) = args.split_first() else {
        bail!("usage: star-ssh-helper docker <subcommand> [--json]")
    };
    let name = || argument(args, &format!("{cmd} <name>"));
    let forced = args.iter().any(|a| a == "--force");
    match cmd.as_str() {
        "engine-status" => Ok(inspect_engine()?.0),
        "engine-versions" => apt::versions(),
        "engine-apply" => engine::apply(),
        "dashboard" => dashboard(),
        "container-list" => containers(!args.iter().any(|a| a == "--no-stats")),
        "container-inspect" => inspect("container", name()?),
        "network-inspect" => inspect("network", name()?),
        "volume-inspect" => inspect("volume", name()?),
        "container-logs" => Ok(
            json!({"logs":output(&["logs","--tail",flag(args,"--tail","200"),argument(args,"container-logs <name> --tail N")?])?}),
        ),
        "container-control" => {
            let target = argument(args, "container-control <name> --action <action>")?;
            let op = flag(args, "--action", "");
            ensure!(
                matches!(
                    op,
                    "start" | "stop" | "restart" | "kill" | "pause" | "unpause"
                ),
                "unsupported container action: {op}"
            );
            action(&[op, target])
        }
        "container-delete" | "image-delete" => {
            let op = if cmd == "container-delete" {
                "rm"
            } else {
                "rmi"
            };
            if forced {
                action(&[op, "-f", name()?])
            } else {
                action(&[op, name()?])
            }
        }
        "container-run" | "network-create" => {
            let request = serde_json::from_str::<Value>(argument(args, &format!("{cmd} <json>"))?)?;
            creation(&create_args(&request, cmd == "container-run")?, "id")
        }
        "image-list" => list("image"),
        "image-prune" => action(&["image", "prune", "-f"]),
        "prune" => {
            let kind = flag(args, "--kind", "");
            let resource = match kind {
                "containers" | "container" => "container",
                "image" | "images" => "image",
                "volumes" | "volume" => "volume",
                "networks" | "network" => "network",
                "system" => "system",
                _ => bail!("unsupported prune kind: {kind}"),
            };
            action(&[resource, "prune", "-f"])
        }
        "system-df" => Ok(df(&output(&["system", "df", "--format", FORMAT])?)),
        "network-list" => list("network"),
        "network-delete" => action(&["network", "rm", name()?]),
        "network-connect" | "network-disconnect" => {
            let container = flag(args, "--container", "");
            ensure!(
                !container.is_empty() && !container.starts_with('-'),
                "container is required"
            );
            action(&["network", &cmd[8..], name()?, container])
        }
        "volume-list" => list("volume"),
        "volume-create" => {
            let driver = flag(args, "--driver", "");
            if driver.is_empty() {
                creation(&["volume", "create", name()?], "name")
            } else {
                creation(&["volume", "create", "--driver", driver, name()?], "name")
            }
        }
        "volume-delete" => action(&["volume", "rm", name()?]),
        "compose-list" => compose_list(),
        "compose-ps" | "compose-control" | "compose-logs" => compose(cmd, args),
        _ => bail!("unknown docker command: {cmd}"),
    }
}

fn create_args(request: &Value, container: bool) -> Result<Vec<&str>> {
    let mut args = if container {
        vec!["run", "-d"]
    } else {
        vec!["network", "create"]
    };
    let fields: &[(&str, &str)] = if container {
        &[
            ("name", "--name"),
            ("hostname", "--hostname"),
            ("network", "--network"),
            ("workingDir", "-w"),
            ("entrypoint", "--entrypoint"),
            ("cpus", "--cpus"),
            ("memory", "--memory"),
        ]
    } else {
        &[
            ("driver", "--driver"),
            ("subnet", "--subnet"),
            ("gateway", "--gateway"),
        ]
    };
    for &(key, option) in fields {
        let val = &request[key];
        ensure!(val.is_null() || val.is_string(), "invalid {key}");
        if let Some(value) = val.as_str().filter(|v| !v.is_empty()) {
            args.extend([option, value]);
        }
    }
    if !container {
        let name = string(&request["name"]);
        ensure!(
            !name.trim().is_empty() && !name.starts_with('-'),
            "network name is required"
        );
        args.push(name);
        return Ok(args);
    }
    let image = string(&request["image"]);
    ensure!(
        !image.trim().is_empty() && !image.starts_with('-'),
        "image is required"
    );
    for (key, option) in [
        ("ports", "-p"),
        ("env", "-e"),
        ("volumes", "-v"),
        ("command", ""),
    ] {
        if key == "command" {
            let restart = string(&request["restartPolicy"]);
            if !restart.is_empty() && restart != "no" {
                args.extend(["--restart", restart]);
            }
            args.push(image);
        }
        let values = &request[key];
        ensure!(values.is_null() || values.is_array(), "invalid {key}");
        for item in array(values) {
            let value = item
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("invalid {key}"))?;
            if value.trim().is_empty() {
                continue;
            }
            if !option.is_empty() {
                args.push(option);
            }
            args.push(value);
        }
    }
    Ok(args)
}

fn dashboard() -> Result<Value> {
    use std::thread::spawn;
    let containers = spawn(|| output(&["ps", "-a", "--format", "{{.State}}"]));
    let images = spawn(|| output(&["images", "-q"]));
    let projects = spawn(compose_list);
    let networks = spawn(|| list("network"));
    let volumes = spawn(|| list("volume"));
    let count = |h: std::thread::JoinHandle<Result<Value>>| {
        h.join().unwrap().map(|v| array(&v).len()).unwrap_or(0)
    };
    let (c, i) = (containers.join().unwrap(), images.join().unwrap());
    let (pc, nc, vc) = (count(projects), count(networks), count(volumes));
    let c = c?;
    Ok(
        json!({"containerTotal":lines(&c).count(),"containerRunning":lines(&c).filter(|s|s.eq_ignore_ascii_case("running")).count(),"imageCount":lines(&i?).count(),"composeCount":pc,"networkCount":nc,"volumeCount":vc}),
    )
}
fn containers(stats: bool) -> Result<Value> {
    let stats =
        stats.then(|| std::thread::spawn(|| output(&["stats", "--no-stream", "--format", FORMAT])));
    let rows = output(&["ps", "-a", "--format", FORMAT]);
    let stats = stats.and_then(|h| h.join().ok()?.ok()).unwrap_or_default();
    Ok(container_rows(&rows?, &stats))
}
fn list(kind: &str) -> Result<Value> {
    let rows = if kind == "image" {
        output(&["images", "--format", FORMAT])?
    } else {
        output(&[kind, "ls", "--format", FORMAT])?
    };
    Ok(list_rows(kind, &rows))
}
fn inspect(kind: &str, name: &str) -> Result<Value> {
    let data = if kind == "container" {
        output(&["inspect", name])?
    } else {
        output(&[kind, "inspect", name])?
    };
    let rows: Vec<Value> = serde_json::from_str(&data)?;
    let item = rows
        .first()
        .ok_or_else(|| anyhow::anyhow!("{kind} not found: {name}"))?;
    Ok(detail(kind, item))
}
fn compose_list() -> Result<Value> {
    Ok(projects(&output(&[
        "compose", "ls", "--all", "--format", "json",
    ])?))
}
fn compose_args<'a>(cmd: &str, args: &'a [String]) -> Result<Vec<&'a str>> {
    let files = args
        .first()
        .filter(|s| !s.starts_with("--"))
        .map_or("", String::as_str);
    let project = flag(args, "--project", "");
    let op = flag(args, "--action", "");
    let service = flag(args, "--service", "").trim();
    let mut result = vec!["compose"];
    if !project.trim().is_empty() {
        result.extend(["-p", project]);
    }
    if project.trim().is_empty() || (cmd == "compose-control" && matches!(op, "up" | "recreate")) {
        for file in csv(files) {
            result.extend(["-f", file]);
        }
    }
    ensure!(
        result.len() > 1,
        "usage: star-ssh-helper docker {cmd} [<file>] [--project <name>]"
    );
    match cmd {
        "compose-control" => {
            match op {
                "up" => result.extend(["up", "-d"]),
                "recreate" => result.extend(["up", "-d", "--force-recreate"]),
                "down" | "restart" | "stop" | "kill" | "pause" | "unpause" => result.push(op),
                _ => bail!("unsupported compose action: {op}"),
            }
            if !service.is_empty() {
                ensure!(
                    op != "down",
                    "compose down does not support a single service"
                );
                ensure!(!service.starts_with('-'), "invalid service");
                result.push(service);
            }
        }
        "compose-ps" => result.extend(["ps", "-a", "--format", "json"]),
        "compose-logs" => result.extend(["logs", "--tail", flag(args, "--tail", "500")]),
        _ => unreachable!(),
    }
    Ok(result)
}
fn compose(cmd: &str, args: &[String]) -> Result<Value> {
    let project = flag(args, "--project", "");
    if cmd == "compose-ps" && !project.trim().is_empty() {
        let out = output(&[
            "ps",
            "-a",
            "--filter",
            &format!("label=com.docker.compose.project={project}"),
            "--format",
            FORMAT,
        ])?;
        return Ok(services(&out, false));
    }
    let out = output(&compose_args(cmd, args)?)?;
    Ok(match cmd {
        "compose-ps" => services(&out, true),
        "compose-logs" => json!({"logs":out}),
        _ => json!({"ok":true,"output":out}),
    })
}
