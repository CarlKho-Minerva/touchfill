// Turn an approval helper's output into an answer. Anything unexpected becomes a denial.

/** Normalise a helper's JSON answer. Anything unexpected becomes a denial. */
export function parseAnswer(stdout, fallbackDetail) {
  const line = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  let a;
  try { a = JSON.parse(line); } catch { return { decision: "error", itemIds: [], detail: fallbackDetail || "the approval prompt gave no answer" }; }
  const decision = ["approve", "deny", "timeout", "unavailable", "available", "error"].includes(a.decision) ? a.decision : "deny";
  const ids = Array.isArray(a.itemIds) ? a.itemIds : typeof a.itemIds === "string" ? [a.itemIds] : [];
  return { decision, itemIds: ids.filter((x) => typeof x === "string"), detail: typeof a.detail === "string" ? a.detail.slice(0, 200) : "" };
}
