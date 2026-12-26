/**
 * Our tools that run without a permission prompt. `add_mcp_server` is left out:
 * it can install a program that every future session starts, so a person says yes.
 */
export const PREAPPROVED_TOOLS = [
  "budget_status",
  "checkpoint_handoff",
  "recommend_next",
  "post_to_parent",
  "send_to_child",
  "close_child",
  "children_status",
  "spawn_child",
];
