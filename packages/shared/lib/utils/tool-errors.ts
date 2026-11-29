/**
 * Shared classifiers for MCP tool execution cancellation and timeout outcomes.
 *
 * Intentionally strict so ordinary tool/business errors containing words like
 * "git rebase aborted", "order already cancelled", or "Invalid argument: timeout must be > 0"
 * are NOT misclassified as user cancellations or transport/request timeouts.
 */

export function isCancelledToolError(message: string): boolean {
  return /cancelled by user|aborterror|the operation was aborted|this operation was aborted|the user aborted a request|signal (?:is|has been) aborted|^request cancel(?:l)?ed\b/i.test(
    message.trim(),
  );
}

export function isTimeoutToolError(message: string): boolean {
  return /mcp error -32001|request timed out|\btimed[_\s]?out\b|\btimeout after\b|\betimedout\b/i.test(message);
}

const STRUCTURED_TOOL_ERROR_PATTERN =
  /MCP error -?\d+|"jsonrpc"|Expected input_schema|invalid arguments|Unknown tool\b/i;

export function formatToolErrorMessage(rawErrorMessage: string): string {
  if (STRUCTURED_TOOL_ERROR_PATTERN.test(rawErrorMessage)) {
    return rawErrorMessage;
  }
  if (rawErrorMessage.includes('not connected') || rawErrorMessage.includes('connection')) {
    return 'Connection lost. Please check your MCP server connection.';
  }
  if (rawErrorMessage.includes('timeout')) {
    return 'Request timed out. Please try again.';
  }
  if (rawErrorMessage.includes('server unavailable') || rawErrorMessage.includes('SERVER_UNAVAILABLE')) {
    return 'MCP server is unavailable. Please check the server status.';
  }
  return rawErrorMessage;
}
