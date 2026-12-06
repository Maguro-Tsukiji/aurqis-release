export interface McpModelInfo {
  id: string;
  efforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface McpProjectRef {
  id: string;
  name: string;
  folder: string;
  archived: boolean;
}

export interface McpChatRef {
  id: string;
  title: string;
  projectId: string | null;
  dmAgent: string | null;
  archived?: boolean;
  participants?: string[];
  responder: string;
  sessions: Record<string, string>;
}

export interface McpAgentRef {
  id: string;
}

export type SessionPrefValue = { model?: string; effort?: string };

export interface SessionPrefPatch {
  agentId: string;
  model?: string;
  effort?: string;
}

export function defaultProjectNameFromFolder(folder: string): string {
  const cleaned = folder.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return folder.trim();
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.pop() || cleaned;
}

export function parseOptionalNonEmptyString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  if (value === "") return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must not be empty`);
  }
  return trimmed;
}

export function validatePostMessageText(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("text is required");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("text must not be empty or whitespace");
  }
  return trimmed;
}

export interface CreateThreadPlan<TChat extends McpChatRef = McpChatRef> {
  existingDm?: TChat;
  projectId: string | null;
  cwdProjectFolder?: string;
  dmAgent: string | null;
  participants?: string[];
  responder: string;
  title: string;
}

export function planCreateThread<
  TProject extends McpProjectRef,
  TChat extends McpChatRef,
  TAgent extends McpAgentRef,
>(opts: {
  args: Record<string, unknown>;
  projects: TProject[];
  chats: TChat[];
  agents: TAgent[];
  agentOff?: Record<string, boolean>;
  defaultAgent?: string;
  isStandaloneOnly: (agentId: string) => boolean;
  getAgentName: (agentId: string) => string;
}): CreateThreadPlan<TChat> {
  const projectId = parseOptionalNonEmptyString(opts.args.projectId, "projectId") ?? null;
  const dmAgent = parseOptionalNonEmptyString(opts.args.dmAgent, "dmAgent") ?? null;
  const customTitle = parseOptionalNonEmptyString(opts.args.title, "title");

  let participants: string[] | undefined;
  if (opts.args.participants !== undefined && opts.args.participants !== null) {
    if (!Array.isArray(opts.args.participants)) {
      throw new Error("participants must be an array of agent ids");
    }
    const seen = new Set<string>();
    const list: string[] = [];
    for (const entry of opts.args.participants) {
      const id = parseOptionalNonEmptyString(entry, "participants item");
      if (!id) {
        throw new Error("participants must not contain empty strings");
      }
      if (!seen.has(id)) {
        seen.add(id);
        list.push(id);
      }
    }
    if (list.length === 0) {
      throw new Error("participants must not be empty");
    }
    participants = list;
  }

  if (dmAgent && participants) {
    throw new Error("cannot specify both dmAgent and participants");
  }
  if (dmAgent && projectId) {
    throw new Error("cannot specify projectId for a DM thread");
  }

  let project: TProject | undefined;
  if (projectId) {
    project = opts.projects.find((p) => p.id === projectId && !p.archived);
    if (!project) {
      throw new Error(`project not found: ${projectId}`);
    }
  }

  const validIds = new Set(opts.agents.map((a) => a.id));

  if (dmAgent) {
    if (!validIds.has(dmAgent)) {
      throw new Error(`unknown agent: ${dmAgent}`);
    }
    const existing = opts.chats.find((c) => c.dmAgent === dmAgent);
    if (existing) {
      return {
        existingDm: existing,
        projectId: existing.projectId,
        dmAgent,
        responder: existing.responder,
        title: existing.title,
      };
    }
  }

  if (participants) {
    for (const id of participants) {
      if (!validIds.has(id)) {
        throw new Error(`unknown agent: ${id}`);
      }
    }
    if (participants.length > 1) {
      const solo = participants.find((id) => opts.isStandaloneOnly(id));
      if (solo) {
        throw new Error(
          `standalone-only agent ${solo} cannot participate in a multi-agent thread`,
        );
      }
    }
  }

  const responder = resolveDefaultResponder({
    dmAgent,
    participants,
    agents: opts.agents,
    agentOff: opts.agentOff,
    defaultAgent: opts.defaultAgent,
    isStandaloneOnly: opts.isStandaloneOnly,
  });

  const title =
    customTitle ??
    (dmAgent ? `${opts.getAgentName(dmAgent)} とのチャット` : "新しいスレッド");

  return {
    projectId: project ? project.id : null,
    cwdProjectFolder: project?.folder,
    dmAgent,
    ...(participants ? { participants } : {}),
    responder,
    title,
  };
}

function resolveDefaultResponder(opts: {
  dmAgent: string | null;
  participants?: string[];
  agents: McpAgentRef[];
  agentOff?: Record<string, boolean>;
  defaultAgent?: string;
  isStandaloneOnly: (agentId: string) => boolean;
}): string {
  if (opts.dmAgent) return opts.dmAgent;
  if (opts.participants && opts.participants.length > 0) {
    if (opts.defaultAgent && opts.participants.includes(opts.defaultAgent)) {
      return opts.defaultAgent;
    }
    if (opts.participants.includes("claude-code")) {
      return "claude-code";
    }
    return opts.participants[0];
  }
  const off = opts.agentOff ?? {};
  const eligible = opts.agents
    .map((a) => a.id)
    .filter((id) => !off[id] && !opts.isStandaloneOnly(id));
  if (opts.defaultAgent && eligible.includes(opts.defaultAgent)) {
    return opts.defaultAgent;
  }
  if (eligible.includes("claude-code")) return "claude-code";
  if (eligible.length > 0) return eligible[0];
  return opts.agents[0]?.id ?? "";
}

export function planSetThreadModel(opts: {
  chat: McpChatRef;
  args: Record<string, unknown>;
  agents: McpAgentRef[];
  participantsOfChat: (chat: McpChatRef) => string[];
  modelsForAgent: (agentId: string) => McpModelInfo[];
  sessionPrefs?: Record<string, SessionPrefValue>;
  agentPrefs?: Record<string, SessionPrefValue>;
}): {
  chatId: string;
  agentId: string | null;
  appliedAgents: string[];
  model: string | null;
  effort: string | null;
  nextSessionPrefs: Record<string, SessionPrefValue>;
} {
  const model = parseOptionalNonEmptyString(opts.args.model, "model");
  const effort = parseOptionalNonEmptyString(opts.args.effort, "effort");
  const agentId = parseOptionalNonEmptyString(opts.args.agentId, "agentId");

  if (!model && !effort) {
    throw new Error("model or effort is required");
  }

  const validIds = new Set(opts.agents.map((a) => a.id));

  let candidateAgents: string[];
  if (agentId) {
    if (!validIds.has(agentId)) {
      throw new Error(`unknown agent: ${agentId}`);
    }
    if (opts.chat.dmAgent && opts.chat.dmAgent !== agentId) {
      throw new Error(`agent ${agentId} is not part of DM thread ${opts.chat.id}`);
    }
    if (
      !opts.chat.dmAgent &&
      opts.chat.participants &&
      opts.chat.participants.length > 0 &&
      !opts.chat.participants.includes(agentId)
    ) {
      throw new Error(`agent ${agentId} is not a participant of thread ${opts.chat.id}`);
    }
    candidateAgents = [agentId];
  } else {
    const targets = opts.chat.dmAgent
      ? [opts.chat.dmAgent]
      : opts.participantsOfChat(opts.chat);
    candidateAgents = [...new Set(targets)].filter((id) => validIds.has(id));
    if (candidateAgents.length === 0) {
      throw new Error(`no active target agents in thread ${opts.chat.id}`);
    }
  }

  const checkAgentCompatibility = (
    targetId: string,
  ): { ok: true } | { ok: false; reason: string } => {
    const models = opts.modelsForAgent(targetId);
    if (models.length === 0) {
      return { ok: false, reason: `agent ${targetId} does not declare selectable models` };
    }
    const prefKey = `${opts.chat.id}:${targetId}`;
    let chosenModel: McpModelInfo | undefined;
    if (model) {
      chosenModel = models.find((m) => m.id === model);
      if (!chosenModel) {
        return {
          ok: false,
          reason: `unknown model '${model}' for agent ${targetId} (available: ${models.map((m) => m.id).join(", ")})`,
        };
      }
    } else {
      const activeModelId =
        opts.sessionPrefs?.[prefKey]?.model ||
        opts.agentPrefs?.[targetId]?.model ||
        models.find((m) => m.isDefault)?.id;
      chosenModel =
        models.find((m) => m.id === activeModelId) ??
        models.find((m) => m.isDefault) ??
        models[0];
    }

    if (effort) {
      const supportedEfforts = chosenModel?.efforts ?? [];
      if (supportedEfforts.length === 0 || !supportedEfforts.includes(effort)) {
        return {
          ok: false,
          reason: `invalid effort '${effort}' for agent ${targetId} model '${chosenModel?.id ?? ""}' (supported: ${supportedEfforts.join(", ") || "none"})`,
        };
      }
    }
    return { ok: true };
  };

  let matchedAgents: string[];
  if (agentId) {
    const check = checkAgentCompatibility(agentId);
    if (!check.ok) {
      throw new Error(check.reason);
    }
    matchedAgents = [agentId];
  } else {
    const failures: string[] = [];
    matchedAgents = [];
    for (const id of candidateAgents) {
      const check = checkAgentCompatibility(id);
      if (check.ok) matchedAgents.push(id);
      else failures.push(check.reason);
    }
    if (matchedAgents.length === 0) {
      throw new Error(
        failures[0] ?? `no target agent in thread ${opts.chat.id} supports requested model/effort`,
      );
    }
  }

  const nextSessionPrefs = applySessionModelPatches(
    opts.sessionPrefs,
    opts.chat.id,
    matchedAgents,
    { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
    opts.modelsForAgent,
  );

  return {
    chatId: opts.chat.id,
    agentId: agentId ?? null,
    appliedAgents: matchedAgents,
    model: model ?? null,
    effort: effort ?? null,
    nextSessionPrefs,
  };
}

export function applySessionModelPatches(
  prevSessionPrefs: Record<string, SessionPrefValue> | undefined,
  chatId: string,
  agentIds: string[],
  patch: { model?: string; effort?: string },
  modelsForAgent: (agentId: string) => McpModelInfo[],
): Record<string, SessionPrefValue> {
  const nextAll = { ...(prevSessionPrefs ?? {}) };
  for (const id of agentIds) {
    const key = `${chatId}:${id}`;
    const cur = nextAll[key] ?? {};
    const nextPref: SessionPrefValue = { ...cur, ...patch };
    if (patch.model && !patch.effort) {
      const chosen = modelsForAgent(id).find((m) => m.id === patch.model);
      if (chosen && nextPref.effort && chosen.efforts && !chosen.efforts.includes(nextPref.effort)) {
        delete nextPref.effort;
      }
    }
    nextAll[key] = nextPref;
  }
  return nextAll;
}

export function isLoopbackAddressUrl(addr: string): boolean {
  try {
    const u = new URL(addr);
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return addr.includes("127.0.0.1") || addr.includes("localhost") || addr.includes("::1");
  }
}

export function selectMcpUrls(addresses: string[]): {
  primaryUrl: string;
  tailscaleUrls: string[];
  localUrls: string[];
  usingTailscale: boolean;
} {
  const tailscaleUrls = addresses.filter((a) => !isLoopbackAddressUrl(a));
  const localUrls = addresses.filter((a) => isLoopbackAddressUrl(a));
  const primaryUrl = tailscaleUrls[0] ?? localUrls[0] ?? "";
  return {
    primaryUrl,
    tailscaleUrls,
    localUrls,
    usingTailscale: tailscaleUrls.length > 0,
  };
}
