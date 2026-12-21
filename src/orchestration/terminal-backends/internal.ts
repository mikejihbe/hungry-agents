import { HungryPaths } from "../../paths.js";
import { supervisorNudge } from "../supervisor-client.js";
import { isSupervisorAlive } from "../supervisor.js";
import {
  TerminalBackend,
  TerminalNudgeInput,
  TerminalNudgeResult,
  TerminalSpawnHandle,
} from "./types.js";

/**
 * Built-in supervisor + PTY. Supervisor process must be running for the root lease.
 */
export const internalBackend: TerminalBackend = {
  id: "internal",
  label: "Hungry Agents supervisor (PTY)",
  available(paths: HungryPaths) {
    const root = process.env.HUNGRY_AGENTS_ROOT_LEASE_ID;
    if (!root) return false;
    return isSupervisorAlive(paths, root);
  },
  async deliverNudge(
    paths: HungryPaths,
    handle: TerminalSpawnHandle,
    input: TerminalNudgeInput,
  ): Promise<TerminalNudgeResult> {
    const root = process.env.HUNGRY_AGENTS_ROOT_LEASE_ID;
    if (!root) {
      return { delivered: false, detail: "HUNGRY_AGENTS_ROOT_LEASE_ID unset" };
    }
    if (!isSupervisorAlive(paths, root)) {
      return { delivered: false, detail: "supervisor is not running" };
    }
    const leaseFromHandle =
      typeof handle.handle_json.child_lease_id === "string"
        ? handle.handle_json.child_lease_id
        : input.child_lease_id;
    return supervisorNudge(paths, root, {
      child_lease_id: leaseFromHandle,
      body: input.body,
      submit: input.submit,
    });
  },
};