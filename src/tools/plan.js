// Plan tool: a visible checklist so long tasks do not drift.
const STATES = ["pending", "active", "done", "dropped"];

export function createPlan() {
  return { steps: [], revision: 0 };
}

export function renderPlan(plan) {
  if (!plan?.steps?.length) return "(no plan yet)";
  const mark = { pending: "[ ]", active: "[>]", done: "[x]", dropped: "[-]" };
  return plan.steps
    .map((step, index) => `${String(index + 1).padStart(2)}. ${mark[step.status] || "[ ]"} ${step.title}`)
    .join("\n");
}

export const updatePlan = {
  name: "update_plan",
  title: "Plan",
  group: "plan",
  risk: "safe",
  description: "Record or update the task checklist. Call it once at the start of any task that needs more than two steps, then again whenever a step finishes. Send the whole list every time; exactly one step should be 'active'.",
  parameters: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        description: "The complete checklist, in order",
        items: {
          type: "object",
          required: ["title", "status"],
          properties: {
            title: { type: "string", description: "Short imperative description of the step" },
            status: { type: "string", enum: STATES, description: "pending, active, done or dropped" },
          },
        },
      },
      note: { type: "string", description: "Optional one-line note about the current state of the work" },
    },
  },
  summarize: (args) => {
    const steps = Array.isArray(args?.steps) ? args.steps : [];
    const done = steps.filter((step) => step?.status === "done").length;
    return `${done}/${steps.length} steps`;
  },
  async preview() { return null; },
  async run(args, ctx) {
    const incoming = Array.isArray(args?.steps) ? args.steps : null;
    if (!incoming) return { ok: false, summary: "failed", output: "steps must be an array.", error: "steps must be an array." };
    if (!incoming.length) return { ok: false, summary: "failed", output: "steps cannot be empty.", error: "steps cannot be empty." };
    const steps = incoming.slice(0, 40).map((step) => ({
      title: String(step?.title ?? "").trim().slice(0, 120) || "(untitled step)",
      status: STATES.includes(step?.status) ? step.status : "pending",
    }));
    const plan = ctx.plan || createPlan();
    plan.steps = steps;
    plan.revision += 1;
    plan.note = String(args?.note ?? "").trim().slice(0, 200) || plan.note;
    ctx.onPlan?.(plan);
    const done = steps.filter((step) => step.status === "done").length;
    const active = steps.find((step) => step.status === "active");
    return {
      ok: true,
      summary: `${done}/${steps.length} done`,
      output: [renderPlan(plan), active ? `\nCurrent step: ${active.title}` : ""].join("").trim(),
      data: { total: steps.length, done },
    };
  },
};

export const planTools = [updatePlan];
export default planTools;
