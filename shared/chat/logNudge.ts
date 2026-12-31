// Matches log_entry with or without an MCP server prefix (e.g. mcp__openwizard__log_entry).
export const isLogEntryTool = (name: string): boolean => name.toLowerCase().endsWith('log_entry')
