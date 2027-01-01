"""Run with the original and candidate Linux binaries, only in benchmark.sh."""
import json
import statistics
import subprocess
from pathlib import Path


def check(binary, command):
    output = subprocess.check_output([binary, *command.split()], timeout=10)
    data = json.loads(output)
    if command.startswith("overview"):
        assert data["cpu"]["total"] > 0 and data["memory"]["total"] > 0
        assert ("details" in data) == ("--details" in command)
    if command.startswith("process-list"):
        assert data["processes"] and all(p["pid"] > 0 for p in data["processes"])
    return data


def populate_sites():
    # In benchmark.sh this directory only exists on a fresh, private tmpfs.
    assert Path("/.dockerenv").exists()
    sites = Path("/var/lib/star-ssh/websites")
    sites.mkdir(mode=0o700, exist_ok=True)
    assert not any(sites.iterdir())
    for i in range(100):
        name = f"static-{i:03d}"
        record = dict(name=name, type="static", domains=[f"{name}.example.org"],
                      staticRoot="/tmp", httpEnabled=True, httpPort=80,
                      httpsEnabled=False, enabled=True, nginxOptions={})
        with (sites / (name + ".json")).open("x") as out:
            json.dump(record, out)


binaries = ["./base", "./new"]
for exe in binaries:
    print(exe, Path(exe).stat().st_size, check(exe, "version"), flush=True)
print("command | helper | median ms | p95 ms | median CPU ms | median peak RSS KiB")
for command in ["version", "system-info --json", "overview --json", "overview --details --json",
                "process-list --json", "programs list", "site-certs nginx status",
                "site-certs cert list", "site-certs website list", "app-store xray status",
                "site-certs website list (100)"]:
    label = command
    if label.endswith(" (100)"):
        populate_sites()
        command = label.removesuffix(" (100)")
    responses = [check(exe, command) for exe in binaries]
    assert set(responses[0]) == set(responses[1]), label
    if label.endswith(" (100)"):
        def revisions(r):
            return {item["name"]: item["revision"] for item in r["websites"]}
        assert len(revisions(responses[0])) == 100 and revisions(responses[0]) == revisions(responses[1])
    samples = [[], []]
    for line in subprocess.check_output(["./bench", *binaries, *command.split()],
                                        timeout=180, text=True).splitlines():
        i, *row = line.split()
        samples[int(i)].append(list(map(float, row)))
    for exe, rows in zip(binaries, samples):
        assert len(rows) == 31
        wall, cpu, rss = zip(*rows)
        med = statistics.median
        print(f"{label} | {exe} | {med(wall):.3f} | {sorted(wall)[29]:.3f} | "
              f"{med(cpu):.3f} | {med(rss):.0f}", flush=True)
