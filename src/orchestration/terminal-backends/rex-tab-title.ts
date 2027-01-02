/** Rex leftnav labels should fit without scrolling; keep them short. */
const MAX_CHARS = 52;

/** One brief line for a Rex window title, taken from the task text agents pass on spawn. */
export function rexTabTopic(text: string | undefined): string | null {
  const raw = text?.trim();
  if (!raw) return null;
  const line =
    raw
      .split(/\r?\n/)
      .map((row) => row.trim())
      .find((row) => row.length > 0) ?? "";
  let topic = line
    .replace(/^#+\s*/, "")
    .replace(/^\[(?:task|todo|fixme)\]\s*/i, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!topic) return null;
  if (topic.length <= MAX_CHARS) return topic;
  const head = topic.slice(0, MAX_CHARS - 1);
  const cut = head.lastIndexOf(" ");
  return `${cut > 24 ? head.slice(0, cut) : head}…`;
}

/** Sidebar title: task summary first, then an explicit label when there is no task text. */
export function rexWindowTopic(taskPrompt: string | undefined, explicitLabel: string | undefined): string | null {
  return rexTabTopic(taskPrompt) ?? rexTabTopic(explicitLabel);
}