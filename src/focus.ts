// Which chat is "open": the agents of the workspace the person has focused in Orca.
// Several agents can work at once in different workspaces; picking the most recently
// active one of all of them made the panel and the status bar jump between chats.

type Agent = { sessionId?: string | null }
type Host = { call(method: string, params?: unknown): Promise<unknown> }

const idsOf = (agents: Agent[]): string[] =>
  agents.map((a) => a.sessionId).filter((id): id is string => typeof id === 'string' && id.length > 0)

/** Session ids of the agents in the focused workspace. Falls back to every open agent when
 * Orca cannot name the workspace or reports no agent there. */
export async function focusedSessionIds(host: Host): Promise<string[]> {
  let workspaceId: string | undefined
  try {
    const context = (await host.call('workspace.readContext')) as { workspaceId?: string } | null
    workspaceId = context?.workspaceId
  } catch {
    workspaceId = undefined
  }
  if (workspaceId) {
    try {
      const { agents } = (await host.call('agents.list', { workspaceId })) as { agents: Agent[] }
      const ids = idsOf(agents)
      if (ids.length) return ids
    } catch {
      // Fall back to all open agents below.
    }
  }
  const { agents } = (await host.call('agents.list')) as { agents: Agent[] }
  return idsOf(agents)
}
