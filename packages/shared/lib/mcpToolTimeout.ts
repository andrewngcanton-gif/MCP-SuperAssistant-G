// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Layered timeout budget for MCP tool calls so inner timeouts settle cleanly
 * before outer transport or UI-queue guards fire:
 *
 *   SDK callTool (120s) + post-error health check (8s) < IPC bridge (133s) < auto-exec queue (138s)
 *
 * An upstream proxy (such as @srbhptl39/mcp-superassistant-proxy) may still
 * enforce a shorter request timeout (e.g. 60s) and return an MCP -32001 error
 * before these ceilings are reached. Keeping the bridge above the SDK timeout
 * ensures real proxy/SDK timeout errors propagate cleanly instead of tripping
 * a premature 30s IPC timer.
 */
export const MCP_TOOL_CALL_TIMEOUT_MS = 120_000;
export const MCP_HEALTH_PING_TIMEOUT_MS = 8_000;
export const MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS = MCP_TOOL_CALL_TIMEOUT_MS + MCP_HEALTH_PING_TIMEOUT_MS + 5_000;
export const MCP_TOOL_CALL_SETTLE_TIMEOUT_MS = MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS + 5_000;
