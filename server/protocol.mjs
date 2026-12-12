/**
 * Zero-dependency JSON-RPC 2.0 MCP stdio server.
 * Supports newline-delimited JSON (standard MCP stdio) and Content-Length framing on input,
 * writing single-line JSON + '\n' to stdout. All diagnostics go strictly to stderr.
 */
export class McpStdioServer {
  /**
   * @param {{ name: string, version: string, instructions?: string }} serverInfo
   */
  constructor(serverInfo) {
    this.serverInfo = {
      name: serverInfo.name,
      version: serverInfo.version,
    };
    this.instructions = serverInfo.instructions || '';
    this.tools = new Map();
    this._buffer = Buffer.alloc(0);
    this._started = false;
  }

  /**
   * Register an MCP tool definition and async handler.
   * @param {{ name: string, description: string, inputSchema: object }} definition
   * @param {(args: object) => Promise<any>} handler
   */
  registerTool(definition, handler) {
    this.tools.set(definition.name, { definition, handler });
  }

  /**
   * Start listening on stdin and writing responses to stdout.
   */
  start(input = process.stdin, output = process.stdout) {
    if (this._started) return;
    this._started = true;
    this._input = input;
    this._output = output;

    input.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      this._buffer = Buffer.concat([this._buffer, buf]);
      this._drainBuffer();
    });

    input.on('error', (err) => {
      process.stderr.write(`[magpie-swarm] stdin error: ${err?.message || err}\n`);
    });

    input.resume();
  }

  _send(payload) {
    this._output.write(JSON.stringify(payload) + '\n');
  }

  _sendResult(id, result) {
    this._send({ jsonrpc: '2.0', id, result });
  }

  _sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this._send({ jsonrpc: '2.0', id: id ?? null, error });
  }

  _drainBuffer() {
    while (this._buffer.length > 0) {
      // Trim leading whitespace/newlines between messages
      let start = 0;
      while (
        start < this._buffer.length &&
        (this._buffer[start] === 0x0d ||
          this._buffer[start] === 0x0a ||
          this._buffer[start] === 0x20 ||
          this._buffer[start] === 0x09)
      ) {
        start++;
      }
      if (start > 0) {
        this._buffer = this._buffer.subarray(start);
      }
      if (this._buffer.length === 0) break;

      // Check for LSP-style Content-Length header framing
      const headPreview = this._buffer.subarray(0, Math.min(this._buffer.length, 64)).toString('ascii');
      if (/^Content-Length:/i.test(headPreview)) {
        const headerEndCrlf = this._buffer.indexOf('\r\n\r\n');
        const headerEndLf = this._buffer.indexOf('\n\n');
        let sepIdx = -1;
        let sepLen = 0;
        if (headerEndCrlf !== -1 && (headerEndLf === -1 || headerEndCrlf < headerEndLf)) {
          sepIdx = headerEndCrlf;
          sepLen = 4;
        } else if (headerEndLf !== -1) {
          sepIdx = headerEndLf;
          sepLen = 2;
        }
        if (sepIdx === -1) break; // Wait for complete header

        const headerText = this._buffer.subarray(0, sepIdx).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          this._buffer = this._buffer.subarray(sepIdx + sepLen);
          this._sendError(null, -32700, 'Invalid Content-Length header');
          continue;
        }
        const contentLen = Number.parseInt(match[1], 10);
        const bodyStart = sepIdx + sepLen;
        if (this._buffer.length < bodyStart + contentLen) break; // Wait for full body

        const bodyText = this._buffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        this._buffer = this._buffer.subarray(bodyStart + contentLen);
        this._handleRawMessage(bodyText);
        continue;
      }

      // Standard newline-delimited JSON
      const nlIdx = this._buffer.indexOf(0x0a);
      if (nlIdx === -1) break; // Wait for newline
      const line = this._buffer.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '').trim();
      this._buffer = this._buffer.subarray(nlIdx + 1);
      if (line.length > 0) {
        this._handleRawMessage(line);
      }
    }
  }

  _handleRawMessage(rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch (err) {
      this._sendError(null, -32700, `Parse error: ${err.message}`);
      return;
    }

    if (Array.isArray(msg)) {
      if (msg.length === 0) {
        this._sendError(null, -32600, 'Invalid Request');
        return;
      }
      for (const item of msg) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          this._sendError(null, -32600, 'Invalid Request');
          continue;
        }
        Promise.resolve(this._dispatch(item)).catch((err) => {
          const itemId = Object.prototype.hasOwnProperty.call(item, 'id') ? item.id : null;
          this._sendError(itemId ?? null, -32603, err?.message || 'Internal error');
        });
      }
    } else if (msg && typeof msg === 'object') {
      Promise.resolve(this._dispatch(msg)).catch((err) => {
        const msgId = Object.prototype.hasOwnProperty.call(msg, 'id') ? msg.id : null;
        this._sendError(msgId ?? null, -32603, err?.message || 'Internal error');
      });
    } else {
      this._sendError(null, -32600, 'Invalid Request');
    }
  }

  async _dispatch(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      this._sendError(null, -32600, 'Invalid Request');
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const id = msg.id;
    const method = msg.method;
    const params = msg.params || {};

    if (typeof method !== 'string') {
      if (hasId) this._sendError(id, -32600, 'Invalid Request: missing method');
      return;
    }

    // Notifications have no id and expect no reply
    if (!hasId) {
      return;
    }

    try {
      switch (method) {
        case 'initialize': {
          const protocolVersion =
            typeof params.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : '2024-11-05';
          const result = {
            protocolVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: this.serverInfo,
          };
          if (this.instructions) {
            result.instructions = this.instructions;
          }
          this._sendResult(id, result);
          return;
        }

        case 'ping': {
          this._sendResult(id, {});
          return;
        }

        case 'tools/list': {
          const tools = Array.from(this.tools.values(), ({ definition }) => definition);
          this._sendResult(id, { tools });
          return;
        }

        case 'resources/list': {
          this._sendResult(id, { resources: [] });
          return;
        }

        case 'prompts/list': {
          this._sendResult(id, { prompts: [] });
          return;
        }

        case 'tools/call': {
          const toolName = params.name;
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          const entry = this.tools.get(toolName);
          if (!entry) {
            this._sendError(id, -32602, `Unknown tool: ${toolName}`);
            return;
          }
          try {
            const output = await entry.handler(args);
            const text = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
            this._sendResult(id, {
              content: [{ type: 'text', text }],
              isError: false,
            });
          } catch (toolErr) {
            const errMsg = toolErr?.message || String(toolErr);
            const details = toolErr?.details ? `\n${JSON.stringify(toolErr.details, null, 2)}` : '';
            this._sendResult(id, {
              content: [{ type: 'text', text: `Error: ${errMsg}${details}` }],
              isError: true,
            });
          }
          return;
        }

        default: {
          this._sendError(id, -32601, `Method not found: ${method}`);
          return;
        }
      }
    } catch (err) {
      process.stderr.write(`[magpie-swarm] dispatch error for ${method}: ${err?.stack || err}\n`);
      this._sendError(id, -32603, err?.message || 'Internal error');
    }
  }
}
