// Command-line agents that speak the Agent Client Protocol. Commands and
// arguments follow the public ACP registry (agentclientprotocol.com) and each package's bin name.
export interface AcpPreset { id: string; name: string; command: string; args: string[] }

export const ACP_PRESETS: readonly AcpPreset[] = [
  { id: "gemini", name: "Gemini CLI", command: "gemini", args: ["--acp"] },
  { id: "copilot", name: "GitHub Copilot", command: "copilot", args: ["--acp"] },
  { id: "cursor", name: "Cursor", command: "cursor-agent", args: ["acp"] },
  { id: "qwen", name: "Qwen Code", command: "qwen", args: ["--acp"] },
  { id: "grok", name: "Grok", command: "grok", args: ["agent", "stdio"] },
  { id: "kimi", name: "Kimi Code", command: "kimi", args: ["acp"] },
  { id: "goose", name: "goose", command: "goose", args: ["acp"] },
  { id: "kiro", name: "Kiro", command: "kiro-cli", args: ["acp"] },
  { id: "cline", name: "Cline", command: "cline", args: ["--acp"] },
  { id: "kilo", name: "Kilo", command: "kilo", args: ["acp"] },
  { id: "auggie", name: "Auggie", command: "auggie", args: ["--acp"] },
  { id: "junie", name: "Junie", command: "junie", args: ["--acp=true"] },
  { id: "devin", name: "Devin", command: "devin", args: ["acp"] },
  { id: "vibe", name: "Mistral Vibe", command: "vibe-acp", args: [] },
];

/** Splits typed arguments on spaces; double or single quotes keep one together. */
export function splitArgs(text: string): string[] {
  return [...text.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)].map(([part]) => part.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
}

/** An unused id the host accepts, made from the name. */
export function agentIdFor(name: string, taken: readonly string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 34) || "agent";
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!taken.includes(id)) return id;
  }
}
