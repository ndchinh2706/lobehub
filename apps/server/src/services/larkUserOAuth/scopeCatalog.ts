/**
 * Static catalog mapping every `lark-mcp` tool name we expose to the union of
 * Lark OAuth scopes a `user_access_token` must carry to call it.
 *
 * Source: the official lark-mcp tools list
 *   https://github.com/larksuite/lark-openapi-mcp/blob/main/docs/reference/tool-presets/tools-en.md
 * cross-referenced with each endpoint's "Required Permissions" section in the
 * Lark Open Platform docs (e.g. `im:message:send_v2` for
 * `im.v1.message.create`). For tools that accept multiple scopes (Lark's
 * "any one of" rule), we list the LEAST-PRIVILEGE option so the step-up
 * prompt asks for the smallest viable grant.
 *
 * **Never** edit a tool's scope list to add a broader scope just to silence a
 * runtime "scope insufficient" error. Add the narrow scope here and re-prompt.
 * Broadening retroactively grows the consent surface for every existing user
 * the next time they hit step-up.
 *
 * Coverage scope (v1): IM, Docs/Wiki/Drive, Calendar, Approval, Tasks,
 * Contacts. Bitable / Sheets / Slides / Mail land in a follow-up — they need
 * extra UI to be useful and we don't want to bloat the consent screen with
 * scopes the user can't actually drive yet.
 */

interface ToolScopeEntry {
  /** Required Lark OAuth scopes — the call needs ALL of these. */
  scopes: string[];
  /** lark-mcp tool name, e.g. `im.v1.message.create`. Lowercase, dotted. */
  tool: string;
}

const CATALOG: ToolScopeEntry[] = [
  // -------------------- IM (messaging) --------------------
  // Reading P2P + group chats and sending messages as the user, plus the
  // minimal chat-metadata reads needed to resolve chat names for inspector
  // chips and for the AI to disambiguate "which chat".
  { scopes: ['im:message:send_as_user'], tool: 'im.v1.message.create' },
  { scopes: ['im:message:readonly'], tool: 'im.v1.message.list' },
  { scopes: ['im:message:readonly'], tool: 'im.v1.message.get' },
  { scopes: ['im:message:send_as_user'], tool: 'im.v1.message.reply' },
  { scopes: ['im:message:send_as_user'], tool: 'im.v1.message.delete' },
  { scopes: ['im:message:send_as_user'], tool: 'im.v1.message.patch' },
  { scopes: ['im:message'], tool: 'im.v1.messageReaction.create' },
  { scopes: ['im:message'], tool: 'im.v1.messageReaction.delete' },
  { scopes: ['im:chat:readonly'], tool: 'im.v1.chat.list' },
  { scopes: ['im:chat:readonly'], tool: 'im.v1.chat.search' },
  { scopes: ['im:chat:readonly'], tool: 'im.v1.chat.get' },
  { scopes: ['im:chat'], tool: 'im.v1.chat.create' },
  { scopes: ['im:chat'], tool: 'im.v1.chat.update' },
  { scopes: ['im:chat:readonly'], tool: 'im.v1.chatMembers.get' },
  { scopes: ['im:chat'], tool: 'im.v1.chatMembers.create' },
  { scopes: ['im:chat'], tool: 'im.v1.chatMembers.delete' },

  // -------------------- Docs / Wiki / Drive --------------------
  // Read-side scopes (`drive:drive:readonly`, `docx:document:readonly`) cover
  // every list / search / read tool; write actions escalate to the broader
  // scope.
  { scopes: ['docx:document:readonly'], tool: 'docx.v1.document.rawContent' },
  { scopes: ['docx:document:readonly'], tool: 'docx.v1.document.get' },
  { scopes: ['drive:drive', 'docx:document'], tool: 'docx.builtin.import' },
  { scopes: ['drive:drive:readonly'], tool: 'docx.builtin.search' },
  { scopes: ['drive:drive:readonly'], tool: 'drive.v1.file.list' },
  { scopes: ['drive:drive:readonly'], tool: 'drive.v1.file.get' },
  { scopes: ['drive:drive'], tool: 'drive.v1.file.copy' },
  { scopes: ['drive:drive'], tool: 'drive.v1.file.delete' },
  { scopes: ['drive:drive'], tool: 'drive.v1.file.move' },
  { scopes: ['drive:drive'], tool: 'drive.v1.file.createFolder' },
  { scopes: ['drive:drive'], tool: 'drive.v1.permissionMember.create' },
  // Block-level docx edits (preset omits these — see lark-mcp README note).
  { scopes: ['docx:document'], tool: 'docx.v1.documentBlock.batchUpdate' },
  { scopes: ['docx:document'], tool: 'docx.v1.documentBlockChildren.create' },
  { scopes: ['docx:document'], tool: 'docx.v1.documentBlockChildren.batchDelete' },
  { scopes: ['docx:document:readonly'], tool: 'docx.v1.documentBlockChildren.get' },
  { scopes: ['wiki:wiki:readonly'], tool: 'wiki.v2.space.getNode' },
  { scopes: ['wiki:wiki:readonly'], tool: 'wiki.v1.node.search' },

  // -------------------- Calendar --------------------
  { scopes: ['calendar:calendar:readonly'], tool: 'calendar.v4.calendar.list' },
  { scopes: ['calendar:calendar:readonly'], tool: 'calendar.v4.calendar.primary' },
  { scopes: ['calendar:calendar:readonly'], tool: 'calendar.v4.calendarEvent.list' },
  { scopes: ['calendar:calendar:readonly'], tool: 'calendar.v4.calendarEvent.get' },
  { scopes: ['calendar:calendar:readonly'], tool: 'calendar.v4.freebusy.list' },
  { scopes: ['calendar:calendar'], tool: 'calendar.v4.calendarEvent.create' },
  { scopes: ['calendar:calendar'], tool: 'calendar.v4.calendarEvent.patch' },
  { scopes: ['calendar:calendar'], tool: 'calendar.v4.calendarEvent.delete' },
  { scopes: ['calendar:calendar'], tool: 'calendar.v4.calendarEventAttendee.create' },
  { scopes: ['calendar:calendar:readonly'], tool: 'calendar.v4.calendarEventAttendee.list' },

  // -------------------- Approval --------------------
  // The Approval scope is monolithic (`approval:approval`) — no readonly
  // split in Lark's catalog as of mid-2026.
  { scopes: ['approval:approval'], tool: 'approval.v4.approval.get' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instance.create' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instance.get' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instance.list' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instance.query' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instance.cancel' },
  { scopes: ['approval:approval'], tool: 'approval.v4.task.query' },
  { scopes: ['approval:approval'], tool: 'approval.v4.task.search' },
  { scopes: ['approval:approval'], tool: 'approval.v4.task.approve' },
  { scopes: ['approval:approval'], tool: 'approval.v4.task.reject' },
  { scopes: ['approval:approval'], tool: 'approval.v4.task.transfer' },
  { scopes: ['approval:approval'], tool: 'approval.v4.task.resubmit' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instance.cc' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instanceComment.create' },
  { scopes: ['approval:approval'], tool: 'approval.v4.instanceComment.list' },

  // -------------------- Tasks --------------------
  { scopes: ['task:task'], tool: 'task.v2.task.create' },
  { scopes: ['task:task'], tool: 'task.v2.task.patch' },
  { scopes: ['task:task'], tool: 'task.v2.task.get' },
  { scopes: ['task:task'], tool: 'task.v2.task.list' },
  { scopes: ['task:task'], tool: 'task.v2.task.delete' },
  { scopes: ['task:task'], tool: 'task.v2.task.addMembers' },
  { scopes: ['task:task'], tool: 'task.v2.task.addReminders' },
  { scopes: ['task:task'], tool: 'task.v2.task.addDependencies' },

  // -------------------- Contacts --------------------
  // `batchGetId` is the standard "look up a user by email / phone" route.
  { scopes: ['contact:user.base:readonly'], tool: 'contact.v3.user.batchGetId' },
  { scopes: ['contact:user.base:readonly'], tool: 'contact.v3.user.get' },
  { scopes: ['contact:user.base:readonly'], tool: 'contact.v3.user.list' },
];

const TOOL_INDEX = new Map<string, string[]>(CATALOG.map((entry) => [entry.tool, entry.scopes]));

/**
 * All tool names the catalog knows about. Used to subset the lark-mcp
 * `-t` flag — passing every tool would expose Lark APIs we haven't scope-
 * mapped yet, leaving the model free to call them and getting back opaque
 * `scope insufficient` errors with no consent URL.
 */
export const KNOWN_LARK_MCP_TOOLS: readonly string[] = CATALOG.map((entry) => entry.tool);

/**
 * Scopes required to call a single lark-mcp tool. Returns `null` for tools
 * not in the catalog (defensive: signals "we don't know how to step-up for
 * this tool — block the call upstream"); returns `[]` for tools that need
 * no user scope (none today, but the shape lets us add bot-only tools
 * later without changing the caller).
 */
export const scopesForTool = (tool: string): string[] | null => {
  const scopes = TOOL_INDEX.get(tool);
  return scopes ? [...scopes] : null;
};

/**
 * Subset of `KNOWN_LARK_MCP_TOOLS` whose required scopes are ALL covered by
 * the given granted-scope set. Used at lark-mcp spawn time to pick the
 * `-t <tool1>,<tool2>,...` list so the model only sees what it can actually
 * call right now.
 */
export const allowedToolsForGrantedScopes = (granted: string[]): string[] => {
  const grantedSet = new Set(granted);
  return CATALOG.filter((entry) => entry.scopes.every((s) => grantedSet.has(s))).map(
    (entry) => entry.tool,
  );
};

/**
 * Inverse lookup — given a tool the model wants to call, return the scopes
 * the user hasn't granted yet. Empty array means the call is good to go.
 * Same defensive `null` semantics as `scopesForTool` for unknown tools.
 */
export const missingScopesForTool = (tool: string, granted: string[]): string[] | null => {
  const required = scopesForTool(tool);
  if (required === null) return null;
  const grantedSet = new Set(granted);
  return required.filter((scope) => !grantedSet.has(scope));
};
