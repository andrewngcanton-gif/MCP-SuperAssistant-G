(function () {
  // Avoid multiple listener registration
  if (window.__mcpDragListener) return;
  window.__mcpDragListener = true;

  function sendAck(requestId, status, reason) {
    if (!requestId) return;
    const payload = { type: 'MCP_DROP_FILE_ACK', requestId, status };
    if (reason) payload.reason = reason;
    window.postMessage(payload, window.location.origin);
  }

  function findDropZone(customSelector) {
    if (typeof customSelector === 'string' && customSelector.trim()) {
      try {
        const matched = document.querySelector(customSelector);
        if (matched) return matched;
      } catch {
        // Ignore invalid selector
      }
    }
    const selectors = [
      'div[xapfileselectordropzone]',
      'div[data-test-id="prompt-input"][data-lexical-editor="true"]',
      '[data-lexical-editor="true"]',
      '.text-input-field',
      '.input-area',
      '.ql-editor',
      '.chat-input-container',
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el) return el;
    }
    return null;
  }

  function createDragEvent(type, dataTransfer) {
    let evt;
    if (typeof DragEvent === 'function') {
      try {
        evt = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
      } catch {
        evt = new Event(type, { bubbles: true, cancelable: true });
      }
    } else {
      evt = new Event(type, { bubbles: true, cancelable: true });
    }
    if (!evt.dataTransfer) {
      Object.defineProperty(evt, 'dataTransfer', {
        value: dataTransfer,
        writable: false,
        configurable: true,
      });
    }
    return evt;
  }

  window.addEventListener('message', event => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.type !== 'MCP_DROP_FILE') return;

    const requestId = typeof data.requestId === 'string' ? data.requestId : '';

    try {
      const buffer = data.fileBuffer;
      const isBuffer =
        buffer instanceof ArrayBuffer ||
        (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(buffer));
      if (!isBuffer || typeof data.fileName !== 'string' || !data.fileName) {
        sendAck(requestId, 'rejected', 'invalid_payload');
        return;
      }

      const file = new File([buffer], data.fileName, {
        type: typeof data.fileType === 'string' ? data.fileType : '',
        lastModified: typeof data.lastModified === 'number' ? data.lastModified : Date.now(),
      });

      const dropZone = findDropZone(data.dropSelector);
      if (!dropZone) {
        sendAck(requestId, 'rejected', 'drop_zone_not_found');
        return;
      }

      if (typeof DataTransfer !== 'function') {
        sendAck(requestId, 'rejected', 'data_transfer_unavailable');
        return;
      }

      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);

      dropZone.dispatchEvent(createDragEvent('dragenter', dataTransfer));
      dropZone.dispatchEvent(createDragEvent('dragover', dataTransfer));
      dropZone.dispatchEvent(createDragEvent('drop', dataTransfer));

      sendAck(requestId, 'accepted');
    } catch (error) {
      sendAck(requestId, 'rejected', error instanceof Error ? error.message : String(error));
    }
  });
})();
