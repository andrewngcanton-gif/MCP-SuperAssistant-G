// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

export interface RuntimeIdentity {
  id: string;
  getURL(path: string): string;
}

/**
 * Gate privileged MCP profile reads/mutations and legacy mcp:update-server-config
 * strictly to the extension's own Options page.
 */
export function isTrustedExtensionPageSender(
  sender: chrome.runtime.MessageSender,
  runtime: RuntimeIdentity = chrome.runtime,
): boolean {
  return (
    sender.id === runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(runtime.getURL('options/'))
  );
}
