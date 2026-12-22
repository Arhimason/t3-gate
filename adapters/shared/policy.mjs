export const policyFlags = { settled: { type: "string" }, snoozed: { type: "string" } };
export const policyUsage = "[--settled allow|deny] [--snoozed allow|deny]";

export function policyOptions(command, values) {
  const policy = {};
  for (const [name, field] of [["settled", "allowSettled"], ["snoozed", "allowSnoozed"]]) {
    if (values[name] === undefined) continue;
    if (!["share", "attach", "policy"].includes(command) || !["allow", "deny"].includes(values[name]))
      throw Error("Use --" + name + " allow|deny with share, attach or policy");
    policy[field] = values[name] === "allow";
  }
  return Object.keys(policy).length ? policy : undefined;
}

export function policyText({ deliveryPolicy, inboundSuspended, threadDeleted }) {
  if (!deliveryPolicy) return "";
  const { allowSettled, allowSnoozed } = deliveryPolicy;
  return "settled=" + (allowSettled ? "allow" : "deny") +
    " snoozed=" + (allowSnoozed ? "allow" : "deny") +
    (threadDeleted ? " deleted" : inboundSuspended ? " suspended" : "");
}

export async function showPolicy(admin, binding, deliveryPolicy) {
  if (!binding.deliveryPolicy) throw Error("Update Gate to manage delivery policies");
  const updated = deliveryPolicy && await admin("policy", { id: binding.id, deliveryPolicy });
  console.log(policyText({ ...binding, ...updated }));
}
