import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createCloudHostEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    discoverSsh: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:cloud-host:discover-ssh",
      tag: WS_METHODS.cloudHostDiscoverSsh,
      staleTimeMs: 10_000,
    }),
    inspect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:cloud-host:inspect",
      tag: WS_METHODS.cloudHostInspect,
    }),
    provision: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:cloud-host:provision",
      tag: WS_METHODS.cloudHostProvision,
    }),
  };
}
