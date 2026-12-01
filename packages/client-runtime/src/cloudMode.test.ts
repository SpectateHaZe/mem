import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  disambiguateEnvironmentLabel,
  isCloudModeActive,
  resolveComputeAutoLinkStep,
  resolveHomeEnvironmentId,
  resolveLocalComputeWorkerState,
  toggleComputeEnvironmentId,
} from "./cloudMode.ts";

const LOCAL = EnvironmentId.make("env-local-win");
const MAC = EnvironmentId.make("env-local-mac");
const VDS = EnvironmentId.make("env-cloud-vds");

const sampleLink = (environmentId: EnvironmentId): PeerLinkSummary => ({
  environmentId,
  label: "spec",
  urls: ["https://spec-win.tail.ts.net"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-30T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
});

describe("cloudMode helpers", () => {
  it("resolves home environment to Cloud VDS when configured and saved, else local primary", () => {
    const environments = [{ environmentId: LOCAL }, { environmentId: VDS }];
    expect(
      resolveHomeEnvironmentId({
        cloudEnvironmentId: null,
        primaryEnvironmentId: LOCAL,
        environments,
      }),
    ).toBe(LOCAL);
    expect(
      resolveHomeEnvironmentId({
        cloudEnvironmentId: VDS,
        primaryEnvironmentId: LOCAL,
        environments,
      }),
    ).toBe(VDS);
    expect(
      resolveHomeEnvironmentId({
        cloudEnvironmentId: "env-removed",
        primaryEnvironmentId: LOCAL,
        environments,
      }),
    ).toBe(LOCAL);
    expect(isCloudModeActive({ cloudEnvironmentId: VDS, environments })).toBe(true);
    expect(isCloudModeActive({ cloudEnvironmentId: "env-removed", environments })).toBe(false);
  });

  it("disambiguates two machines sharing the same label using platform and host", () => {
    const winSpec = {
      environmentId: LOCAL,
      label: "spec",
      platform: "win32",
      displayUrl: "http://127.0.0.1:3773",
    };
    const macSpec = {
      environmentId: MAC,
      label: "spec",
      platform: "darwin",
      displayUrl: "https://spec-mac.tail.ts.net",
    };
    const vds = {
      environmentId: VDS,
      label: "mem-vds",
      platform: "linux",
      displayUrl: "https://mem-vds.tail.ts.net",
    };
    const all = [winSpec, macSpec, vds];
    expect(disambiguateEnvironmentLabel(vds, all)).toBe("mem-vds");
    expect(disambiguateEnvironmentLabel(winSpec, all)).toBe("spec (Windows)");
    expect(disambiguateEnvironmentLabel(macSpec, all)).toBe("spec (macOS)");
  });

  it("classifies local compute worker linkage state and toggles compute membership", () => {
    const link = sampleLink(LOCAL);
    expect(
      resolveLocalComputeWorkerState({
        cloudEnvironmentId: VDS,
        localEnvironmentId: null,
        vdsLinks: [],
        computeEnvironmentIds: [],
      }),
    ).toEqual({ kind: "no-local" });
    expect(
      resolveLocalComputeWorkerState({
        cloudEnvironmentId: VDS,
        localEnvironmentId: LOCAL,
        vdsLinks: [],
        computeEnvironmentIds: [],
      }),
    ).toEqual({ kind: "not-linked" });
    expect(
      resolveLocalComputeWorkerState({
        cloudEnvironmentId: VDS,
        localEnvironmentId: LOCAL,
        vdsLinks: [link],
        computeEnvironmentIds: [],
      }),
    ).toEqual({ kind: "linked-not-compute", link });
    expect(
      resolveLocalComputeWorkerState({
        cloudEnvironmentId: VDS,
        localEnvironmentId: LOCAL,
        vdsLinks: [link],
        computeEnvironmentIds: [LOCAL],
      }),
    ).toEqual({ kind: "linked-compute", link });
    expect(toggleComputeEnvironmentId([], LOCAL, true)).toEqual([LOCAL]);
    expect(toggleComputeEnvironmentId([LOCAL, MAC], LOCAL, false)).toEqual([MAC]);
  });

  it("auto-links only an unlinked computer, and only at an address the VDS can reach", () => {
    const tailnet = "https://specs-macbook-air.tail.ts.net/";
    expect(
      resolveComputeAutoLinkStep({
        workerState: { kind: "not-linked" },
        localUrls: ["http://127.0.0.1:3773/", "http://localhost:3773", tailnet, "not a url"],
      }),
    ).toEqual({ kind: "link", urls: [tailnet] });
    expect(
      resolveComputeAutoLinkStep({
        workerState: { kind: "not-linked" },
        localUrls: ["http://127.0.0.1:3773/"],
      }),
    ).toEqual({ kind: "needs-address" });
    expect(
      resolveComputeAutoLinkStep({
        workerState: { kind: "linked-not-compute", link: sampleLink(MAC) },
        localUrls: [tailnet],
      }),
    ).toEqual({ kind: "done" });
  });
});
