package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestOverviewCPUStats(t *testing.T) {
	cpu := overviewCPUStats("cpu  60 3 15 400 6 2 3 1 21 2\ncpu0 1\ncpu1 2\nintr 1\n")
	if cpu.Count != 2 || cpu.Total != 490 || cpu.Idle != 400 || cpu.Wait != 6 || cpu.User != 63 || cpu.System != 15 {
		t.Fatalf("incorrect CPU totals (guest ticks must not count twice): %+v", cpu)
	}
	if overviewCPUStats("cpu 0\n").Total != 0 {
		t.Fatal("truncated aggregate")
	}
}

func TestOverviewNetworkStats(t *testing.T) {
	nets := overviewNetworkStats("Inter-| Receive | Transmit\n  lo: 21 1 2 3 4 5 6 7 21\n eth0: 123 5 0 0 0 0 0 0 456 6 0 0 0 0 0 0\n eth1: 10")
	if len(nets) != 1 || nets[0] != (overviewNet{Name: "eth0", RxBytes: 123, TxBytes: 456}) {
		t.Fatalf("unexpected network counters: %+v", nets)
	}
}

func TestOverviewDiskStats(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"nvme0n1/slaves", "loop0", "dm-0/slaves/nvme0n1p1"} {
		if err := os.MkdirAll(filepath.Join(dir, name), 0755); err != nil {
			t.Fatal(err)
		}
	}
	stats := overviewDiskStats(`259 0 nvme0n1 3 0 31 12 5 0 200 15 0 7 8 9 0 0 0
259 1 nvme0n1p1 2 0 20 5 2 0 50 3 0 0 0
7 0 loop0 1 0 10 5 4 0 20 3 0 0 0
253 0 dm-0 2 0 20 5 2 0 50 3 0 0 0
8 0 sda`, dir)
	want := overviewDisk{Name: "nvme0n1", ReadBytes: 31 * 512, WriteBytes: 200 * 512, Operations: 8, Millis: 27}
	if len(stats) != 2 || stats[0] != want || !stats[1].Stacked {
		t.Fatalf("unexpected device counters: %+v", stats)
	}
}
