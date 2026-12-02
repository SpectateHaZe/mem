import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";

import { withSenderDevice } from "./computeTargets.ts";

const mac = EnvironmentId.make("env-mac");
const targets = [
  { environmentId: EnvironmentId.make("env-pc"), label: "spec" },
  { environmentId: mac, label: "mac" },
];
const context = (environmentId: EnvironmentId) => ({
  version: 1 as const,
  records: [],
  origin: { environmentId },
});

describe("withSenderDevice", () => {
  it("names the compute machine the message was typed on", () => {
    const text = withSenderDevice("build it", context(mac), targets);
    assert.isTrue(text.startsWith("build it\n\n<t3_code_sender_device>"));
    assert.include(text, "mac (`env-mac`)");
    assert.notInclude(text, "env-pc");
    // Same-named machines: the sending client's label tells them apart.
    const labelled = withSenderDevice(
      "build it",
      {
        ...context(EnvironmentId.make("env-pc")),
        origin: { environmentId: EnvironmentId.make("env-pc"), label: "spec (Windows)" },
      },
      targets,
    );
    assert.include(labelled, "spec (Windows) (`env-pc`)");
  });

  it("adds nothing for a sender that is not a compute machine, or without one", () => {
    assert.equal(withSenderDevice("hi", context(EnvironmentId.make("env-phone")), targets), "hi");
    assert.equal(withSenderDevice("hi", { version: 1, records: [] }, targets), "hi");
    assert.equal(withSenderDevice("hi", context(mac), undefined), "hi");
  });
});
