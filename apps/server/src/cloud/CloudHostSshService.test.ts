import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  parseInspectOutput,
  rewritePairingUrlOrigin,
  shellQuote,
  validateSshHost,
} from "./CloudHostSshService.ts";

describe("CloudHostSshService helpers", () => {
  it("validates SSH host aliases and rejects flags or shell injection", () => {
    expect(validateSshHost("vds")).toBe("vds");
    expect(validateSshHost("root@100.64.0.10")).toBe("root@100.64.0.10");
    expect(validateSshHost("mem-vds.taila38a5e.ts.net")).toBe("mem-vds.taila38a5e.ts.net");
    expect(validateSshHost("  vds  ")).toBe("vds");
    expect(validateSshHost("-oProxyCommand=evil")).toBeNull();
    expect(validateSshHost("vds; rm -rf /")).toBeNull();
    expect(validateSshHost("vds $(whoami)")).toBeNull();
    expect(validateSshHost("")).toBeNull();
  });

  it("single-quotes remote shell values safely", () => {
    expect(shellQuote("/opt/mem/src")).toBe("'/opt/mem/src'");
    expect(shellQuote("it's ok")).toBe("'it'\\''s ok'");
  });

  it("rewrites loopback pairing URLs to the VDS Tailscale origin", () => {
    expect(
      rewritePairingUrlOrigin(
        "http://127.0.0.1:3773/pair#token=abc123",
        "https://mem-vds.taila38a5e.ts.net",
      ),
    ).toBe("https://mem-vds.taila38a5e.ts.net/pair#token=abc123");
  });

  it("parses inspect output from a running Linux Mem VDS", () => {
    const parsed = parseInspectOutput(
      "vds",
      { port: 3773, serviceName: "mem", installDir: "/opt/mem/src", baseDir: "/home/mem/.mem" },
      [
        "MEM_OS=Linux",
        "MEM_ARCH=x86_64",
        "MEM_SSH_USER=root",
        "MEM_NODE_PATH=/opt/mem/node/bin/node",
        "MEM_NODE_VERSION=v24.22.3",
        "MEM_SERVICE_STATUS=running",
        'MEM_DESCRIPTOR_JSON={"environmentId":"env-vds-1","label":"mem-vds"}',
        "MEM_GIT_COMMIT=628a2f69",
        "MEM_GIT_BRANCH=mem-features",
        "MEM_TAILSCALE_INSTALLED=1",
        "MEM_PUBLIC_URL=https://mem-vds.taila38a5e.ts.net",
      ].join("\n"),
    );

    expect(parsed).toMatchObject({
      host: "vds",
      reachable: true,
      os: "Linux",
      arch: "x86_64",
      sshUser: "root",
      serviceStatus: "running",
      nodePath: "/opt/mem/node/bin/node",
      nodeVersion: "v24.22.3",
      gitCommit: "628a2f69",
      gitBranch: "mem-features",
      publicUrl: "https://mem-vds.taila38a5e.ts.net",
      environmentId: EnvironmentId.make("env-vds-1"),
      environmentLabel: "mem-vds",
      tailscaleInstalled: true,
    });
  });
});
