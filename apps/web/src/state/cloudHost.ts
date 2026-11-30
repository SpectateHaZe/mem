import { createCloudHostEnvironmentAtoms } from "@t3tools/client-runtime/state/cloudHost";

import { connectionAtomRuntime } from "../connection/runtime";

export const cloudHostEnvironment = createCloudHostEnvironmentAtoms(connectionAtomRuntime);
