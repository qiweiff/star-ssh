"""Validate complete JSONL trials and report medians across paired runs."""
import json
import sys
from math import ceil
from statistics import median


def load(path):
    with open(path, encoding="utf-8") as source:
        meta = json.loads(next(source))
        data = {}
        for line in source:
            row = json.loads(line)
            k = row["round"], row["server"], row["case"]
            if k in data:
                raise ValueError(f"duplicate trial {k}")
            data[k] = row["metrics"]
    return meta, data


counts = {
    "startup": 7, "idle": 1, "health": 1000, "register": 12, "login": 12,
    "refresh": 64, "push_100": 20, "push_1": 80, "pull_clean": 500, "pull_delta": 300,
    "pull_full": 80, "version": 80, "history": 300, "mixed_4": 800,
}


def main(path):
    meta, data = load(path)
    smoke = meta["mode"] == "smoke"
    rounds = 1 if smoke else 6
    servers = ["go"] if smoke else ["go", "rust"]
    if len(data) != rounds * len(servers) * len(counts):
        raise ValueError("incomplete experiment")

    def trials(measure):
        return [[measure(data[i, server, case]) for i in range(1, rounds + 1)]
                for server in servers]

    def pair(measure, precision=2):
        values = [median(series) for series in trials(measure)]
        return " → ".join(f"{v:.{precision}f}" for v in values)

    print(" | ".join(f"{s} {meta[s]['bytes']:,} bytes" for s in servers))
    print("| Case | Samples/server | p50 µs | p95 µs | Server CPU µs/op |")
    print("| --- | ---: | ---: | ---: | ---: |")
    for case, n in counts.items():
        for i in range(1, rounds+1):
            for server in servers:
                if len(data[i, server, case]["samples_ns"]) != n:
                    raise ValueError(f"incorrect sample count in {i} {server} {case}")
        if case == "idle":
            continue
        p50 = pair(lambda m: median(m["samples_ns"])/1000)
        p95 = pair(lambda m: sorted(m["samples_ns"])[ceil(0.95*n)-1]/1000)
        cpu = pair(lambda m: m["cpu_ns"]/n/1000)
        print(f"| {case} | {n * rounds} | {p50} | {p95} | {cpu} |")

    case = "idle"
    print("Idle RSS MiB", pair(lambda m: m["rss_kib"]/1024))
    print("2 s idle CPU ms", pair(lambda m: m["cpu_ns"]/1e6, 3))
    case = "mixed_4"
    def throughput(m):
        return len(m["samples_ns"])*1e9/m["wall_ns"]

    print("4 clients, requests/s", pair(throughput, 0))
    rates = trials(throughput)
    for server, series in zip(servers, rates):
        print(f"{server} requests/s by round", ", ".join(f"{v:.1f}" for v in series),
              f"(range {min(series):.1f}–{max(series):.1f})")
    if not smoke:
        wins = sum(new > old for old, new in zip(*rates))
        print(f"Rust had higher throughput in {wins}/{rounds} paired trials.")
    print("Final RSS MiB", pair(lambda m: m["rss_kib"]/1024))
    print("Peak RSS MiB", pair(lambda m: m["hwm_kib"]/1024))


if __name__ == "__main__":
    main(sys.argv[1])
