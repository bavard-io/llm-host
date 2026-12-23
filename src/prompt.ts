// Prompt assembly ported from classic src/bun/llama/prompt.ts (spec 004 T021).

export interface PromptTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface PromptResult {
  prompt: string;
  turns: PromptTurn[];
  truncated: boolean;
}

export interface BuildPromptOpts {
  chatml: boolean;
  budget: number;
  costOf?: (turn: PromptTurn) => number;
  system?: string;
}

const OVERHEAD_CHARS = 32;
const defaultCost = (turn: PromptTurn) => turn.content.length + OVERHEAD_CHARS;

export const TOOL_INSTRUCTIONS = `You may request read-only filesystem access inside the user's sandbox by emitting exactly one fenced block per request:

\`\`\`tool_call
{"tool":"read_file","path":"<path inside the sandbox>"}
\`\`\`

Tools: "read_file" (returns file contents) and "list_dir" (returns entry names, "/" suffix for directories). After the block, stop writing — the result arrives in a \`\`\`tool_result\`\`\` block, then continue your answer. Do not emit more than one block per reply.`;

export function scriptInstructions(
  scripts: { id: string; description: string; params: { name: string; type: string; required: boolean }[] }[],
): string {
  const listing = scripts
    .map((script) => {
      const params = script.params.map((p) => `${p.name}:${p.type}${p.required ? "(req)" : ""}`).join(", ");
      return `- ${script.id}${script.description ? ` — ${script.description}` : ""}${params ? ` | params: ${params}` : ""}`;
    })
    .join("\n");
  return `You may also run registered local scripts (Python or R) by emitting one fenced block per request:

\`\`\`tool_call
{"tool":"run_script","script":"<script id>","args":{"<param>":<value>}}
\`\`\`

Available scripts:
${listing}

Scripts keep state between calls (variables persist within a session). After the block, stop writing — output arrives in a \`\`\`tool_result\`\`\` block, then continue your answer.`;
}

export function composeSystem(
  persona: string | undefined,
  toolsActive: boolean,
  scripts?: Parameters<typeof scriptInstructions>[0],
): string | undefined {
  const parts = [persona, toolsActive ? TOOL_INSTRUCTIONS : null, scripts && scripts.length > 0 ? scriptInstructions(scripts) : null].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

// history is newest-first; the current user message is always kept.
export function buildPrompt(history: PromptTurn[], current: string, opts: BuildPromptOpts): PromptResult {
  const costOf = opts.costOf ?? defaultCost;
  const cur: PromptTurn = { role: "user", content: current };
  const selected: PromptTurn[] = [cur];
  let used = costOf(cur);
  let truncated = false;
  let systemTurn: PromptTurn | null = null;
  if (opts.system !== undefined) {
    const unit = costOf({ role: "system", content: "" });
    const room = Math.max(0, opts.budget - used - unit);
    const content = opts.system.length > room ? opts.system.slice(0, room) : opts.system;
    if (content.length < opts.system.length) truncated = true;
    systemTurn = { role: "system", content };
    used += unit + content.length;
  }
  for (const turn of history) {
    const cost = costOf(turn);
    if (used + cost > opts.budget) {
      truncated = true;
      break;
    }
    used += cost;
    selected.unshift(turn);
  }
  if (systemTurn !== null) selected.unshift(systemTurn);
  return { prompt: render(selected, opts.chatml), turns: selected, truncated };
}

export function render(turns: PromptTurn[], chatml: boolean): string {
  const open = "<" + "|im_start|>";
  const close = "<" + "|im_end|>";
  const labels: Record<PromptTurn["role"], string> = { system: "System: ", user: "User: ", assistant: "Assistant: " };
  return chatml
    ? turns.map((turn) => open + turn.role + "\n" + turn.content + close + "\n").join("") + open + "assistant\n"
    : turns.map((turn) => labels[turn.role] + turn.content + "\n").join("") + "Assistant: ";
}

export interface ChatTemplateResult {
  prompt: string;
}

export type ChatTemplateRenderer = (requestJson: string) => Promise<string>;

// Prefer the model's embedded template through the addon (T017); callers fall back to render() when absent or failing.
export async function renderWithChatTemplate(turns: PromptTurn[], renderer: ChatTemplateRenderer): Promise<string> {
  const raw = await renderer(
    JSON.stringify({
      messages: turns.map((turn) => ({ role: turn.role, content: turn.content })),
      addGenerationPrompt: true,
      useJinja: true,
    }),
  );
  const parsed = JSON.parse(raw) as ChatTemplateResult;
  if (typeof parsed.prompt !== "string") throw new Error("chat template renderer returned no prompt");
  return parsed.prompt;
}
