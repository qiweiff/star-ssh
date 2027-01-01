use anyhow::{ensure, Context, Result};
use reqwest::{blocking::Client, redirect};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::Barrier,
    thread,
    time::{Duration, Instant},
};
use sync_interop::{crypto, field, Server, Session, User};

// Per-process CPU, including all server threads, without accounting for the
// benchmark process. /proc/pid/stat ticks are too coarse for small requests.
fn cpu_ns(pid: u32) -> Result<u64> {
    let mut clock = 0;
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: Both output pointers refer to initialized, writable locals.
    unsafe {
        ensure!(
            libc::clock_getcpuclockid(pid as _, &mut clock) == 0,
            "no process clock"
        );
        ensure!(
            libc::clock_gettime(clock, &mut t) == 0,
            "process clock read failed"
        );
    }
    Ok(t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64)
}

fn memory(pid: u32, file: &str, label: &str) -> Result<u64> {
    let text = fs::read_to_string(format!("/proc/{pid}/{file}"))?;
    let line = text
        .lines()
        .find_map(|l| l.strip_prefix(label))
        .context("missing memory field")?;
    Ok(line
        .split_whitespace()
        .next()
        .context("missing memory value")?
        .parse()?)
}

struct Trial {
    name: &'static str,
    round: usize,
}

impl Trial {
    fn emit(&self, case: &str, metrics: Value) {
        println!(
            "{}",
            json!({"server":self.name,"round":self.round,"case":case,"metrics":metrics})
        );
    }

    fn measure(
        &self,
        server: &Server,
        case: &str,
        n: usize,
        mut op: impl FnMut(usize) -> Result<()>,
    ) -> Result<()> {
        let mut samples = Vec::with_capacity(n);
        let cpu = cpu_ns(server.pid())?;
        let start = Instant::now();
        for i in 0..n {
            let before = Instant::now();
            op(i).with_context(|| format!("{case} sample {i}"))?;
            samples.push(before.elapsed().as_nanos() as u64);
        }
        self.report(server.pid(), case, start, cpu, samples)
    }

    fn report(
        &self,
        pid: u32,
        case: &str,
        start: Instant,
        cpu: u64,
        samples: Vec<u64>,
    ) -> Result<()> {
        let wall = start.elapsed().as_nanos() as u64;
        let used = cpu_ns(pid)? - cpu;
        self.emit(
            case,
            json!({
                "wall_ns":wall,"cpu_ns":used,"samples_ns":samples,
                "rss_kib":memory(pid,"smaps_rollup","Rss:")?,
                "hwm_kib":memory(pid,"status","VmHWM:")?,
            }),
        );
        Ok(())
    }

    fn run(&self) -> Result<()> {
        let exe = Path::new("/tmp").join(self.name);
        let mut start_ns = Vec::new();
        let mut startup_cpu = 0;
        // First invocation primes the executable's page cache. Each launch
        // creates its own directory, server master key and SQLite database.
        for i in 0..=7 {
            let dir = tempfile::tempdir_in("/work")?;
            let start = Instant::now();
            let server = Server::start_with_interval(&exe, dir.path(), Duration::from_micros(200))?;
            if i > 0 {
                start_ns.push(start.elapsed().as_nanos() as u64);
                startup_cpu += cpu_ns(server.pid())?;
            }
        }
        self.emit(
            "startup",
            json!({"samples_ns":start_ns,"cpu_ns":startup_cpu}),
        );

        let dir = tempfile::tempdir_in("/work")?;
        let server = Server::start(&exe, dir.path())?;
        let s = &server;
        self.measure(s, "idle", 1, |_| {
            thread::sleep(Duration::from_secs(2));
            Ok(())
        })?;
        let http = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()?;
        let url = format!("{}/health", s.url());
        let health = |_| {
            let r = http.get(&url).send()?;
            ensure!(
                r.status() == 200 && r.json::<Value>()? == json!({"status":200,"data":{"ok":true}}),
                "health"
            );
            Ok(())
        };
        for i in 0..32 {
            health(i)?;
        }
        self.measure(s, "health", 1000, health)?;

        let warm = User::new("warmup")?;
        warm.register(s)?;
        warm.login(s, "")?;
        let users = (0..12)
            .map(|i| User::new(&format!("bench-{i:02}")))
            .collect::<Result<Vec<_>>>()?;
        let mut sessions = Vec::new();
        self.measure(s, "register", users.len(), |i| {
            sessions.push(users[i].register(s)?);
            Ok(())
        })?;
        self.measure(s, "login", users.len(), |i| {
            let session = users[i].login(s, "")?;
            ensure!(session.uid == sessions[i].uid, "login user mismatch");
            sessions[i] = session;
            Ok(())
        })?;
        let session = &mut sessions[0];
        self.measure(s, "refresh", 64, |_| {
            let reply = s.ok("refresh", "", json!({"refresh":session.refresh}))?;
            let next = field(&reply, "token")?;
            ensure!(next != session.token, "access token not rotated");
            session.token = next.into();
            Ok(())
        })?;
        let token = &session.token;
        let user = &users[0];
        let mut revision = 0;
        let mut complete = Value::Object(Default::default());
        let mut previous = Value::Null;
        let mut last = Value::Null;
        for (case, items, n) in [("push_100", 100, 20), ("push_1", 1, 80)] {
            let bodies = (0..=n)
                .map(|i| batch(user, revision + i, items))
                .collect::<Result<Vec<_>>>()?;
            // First commit primes this batch size. Never benchmark replayed batches.
            push(s, token, &bodies[0])?;
            self.measure(s, case, n, |i| push(s, token, &bodies[i + 1]))?;
            for body in bodies {
                previous = complete.clone();
                last = body["changes"].clone();
                for (key, value) in last.as_object().unwrap() {
                    complete[key] = value.clone();
                }
                revision += 1;
            }
        }
        for (case, path, query, rev, expected, n) in [
            (
                "pull_clean",
                "pull",
                json!({"since":revision}),
                revision,
                json!({}),
                500,
            ),
            (
                "pull_delta",
                "pull",
                json!({"since":revision-1}),
                revision,
                last,
                300,
            ),
            (
                "pull_full",
                "pull",
                json!({"since":0}),
                revision,
                complete,
                80,
            ),
            (
                "version",
                "version",
                json!({"revision":revision-1}),
                revision - 1,
                previous,
                80,
            ),
        ] {
            let read = |_| {
                let reply = s.ok(path, token, query.clone())?;
                ensure!(
                    reply["revision"] == rev && reply["changes"] == expected,
                    "wrong snapshot"
                );
                Ok(())
            };
            read(0)?;
            self.measure(s, case, n, read)?;
        }
        self.measure(s, "history", 300, |_| {
            let reply = s.ok("history", token, json!({}))?;
            ensure!(
                reply.as_array().is_some_and(|v| v.len() == 5),
                "history size"
            );
            for i in 0..5 {
                ensure!(
                    reply[i]["revision"] == revision - i && reply[i]["stamp"].is_number(),
                    "history entry"
                );
            }
            Ok(())
        })?;
        self.concurrent(s, &users[1..5], &sessions[1..5])
    }

    fn concurrent(&self, s: &Server, users: &[User], sessions: &[Session]) -> Result<()> {
        let lanes = users
            .iter()
            .zip(sessions)
            .map(|(u, t)| {
                let bodies = (0..20)
                    .map(|i| batch(u, i, 1))
                    .collect::<Result<Vec<_>>>()?;
                s.ok("pull", &t.token, json!({"since":0}))?;
                Ok((&t.token, bodies))
            })
            .collect::<Result<Vec<_>>>()?;
        let barrier = Barrier::new(lanes.len() + 1);
        thread::scope(|scope| {
            let threads = lanes
                .into_iter()
                .map(|(token, bodies)| {
                    let gate = &barrier;
                    scope.spawn(move || -> Result<Vec<u64>> {
                        let mut samples = Vec::with_capacity(200);
                        gate.wait();
                        for (base, body) in bodies.iter().enumerate() {
                            let start = Instant::now();
                            push(s, token, body)?;
                            samples.push(start.elapsed().as_nanos() as u64);
                            for i in 0..9 {
                                let start = Instant::now();
                                let since = if i == 0 { base } else { base + 1 };
                                let reply = s.ok("pull", token, json!({"since":since}))?;
                                ensure!(reply["revision"] == base + 1, "concurrent revision");
                                if i == 0 {
                                    ensure!(
                                        reply["changes"] == body["changes"],
                                        "concurrent delta"
                                    );
                                } else {
                                    ensure!(reply["changes"] == json!({}), "concurrent clean");
                                }
                                samples.push(start.elapsed().as_nanos() as u64);
                            }
                        }
                        Ok(samples)
                    })
                })
                .collect::<Vec<_>>();
            // Always release the barrier, even if the child has exited.
            let cpu = cpu_ns(s.pid());
            let start = Instant::now();
            barrier.wait();
            let mut samples = Vec::with_capacity(800);
            for t in threads {
                samples.extend(
                    t.join()
                        .map_err(|_| anyhow::anyhow!("load worker failed"))??,
                );
            }
            self.report(s.pid(), "mixed_4", start, cpu?, samples)
        })
    }
}

fn batch(user: &User, base: usize, count: usize) -> Result<Value> {
    let mut changes = Value::Object(Default::default());
    // Each synthetic JSON string is 1024 bytes before nonce + authentication tag.
    let doc = serde_json::to_vec(&format!("{base:06}{}", "x".repeat(1016)))?;
    for i in 0..count {
        let id = format!("script:{i:04}");
        let body = crypto::encrypt(&user.key, &id, &doc).map_err(anyhow::Error::msg)?;
        changes[&id] = Value::String(body);
    }
    Ok(json!({"base":base,"batch":format!("{base:032x}"),"changes":changes}))
}

fn push(s: &Server, token: &str, body: &Value) -> Result<()> {
    let reply = s.ok("push", token, body.clone())?;
    ensure!(
        reply["revision"] == body["base"].as_u64().unwrap() + 1,
        "wrong push revision"
    );
    Ok(())
}

pub fn run() -> Result<()> {
    ensure!(
        Path::new("/.dockerenv").exists(),
        "use backend/bench/run.sh"
    );
    let smoke = std::env::args().nth(1).as_deref() == Some("smoke");
    for round in 1..=if smoke { 1 } else { 6 } {
        let order = if round % 2 == 1 {
            ["go", "rust"]
        } else {
            ["rust", "go"]
        };
        for name in order {
            Trial { name, round }
                .run()
                .with_context(|| format!("{name} round {round}"))?;
            if smoke {
                return Ok(());
            }
        }
    }
    Ok(())
}
