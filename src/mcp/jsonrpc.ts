export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type FramingMode = 'ndjson' | 'content-length';

export class JsonRpcStdioTransport {
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private buffer: Buffer = Buffer.alloc(0);
  private framingMode: FramingMode | null = null;
  private onMessageHandler?: (msg: JsonRpcRequest) => Promise<void> | void;
  private onCloseHandler?: () => void;

  constructor(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ) {
    this.input = input;
    this.output = output;
  }

  onMessage(handler: (msg: JsonRpcRequest) => Promise<void> | void): void {
    this.onMessageHandler = handler;
  }

  onClose(handler: () => void): void {
    this.onCloseHandler = handler;
  }

  start(): void {
    this.input.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.drainBuffer();
    });

    this.input.on('end', () => {
      this.onCloseHandler?.();
    });

    this.input.on('error', () => {
      this.onCloseHandler?.();
    });
  }

  send(message: JsonRpcResponse): void {
    const serialized = JSON.stringify(message);
    const mode = this.framingMode ?? 'ndjson';
    if (mode === 'content-length') {
      const byteLength = Buffer.byteLength(serialized, 'utf8');
      this.output.write(`Content-Length: ${byteLength}\r\n\r\n${serialized}`);
    } else {
      this.output.write(`${serialized}\n`);
    }
  }

  getDetectedFraming(): FramingMode {
    return this.framingMode ?? 'ndjson';
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0) {
      // Trim leading whitespace before detecting frame header if not inside Content-Length body
      let firstNonWs = 0;
      while (
        firstNonWs < this.buffer.length &&
        (this.buffer[firstNonWs] === 0x20 ||
          this.buffer[firstNonWs] === 0x09 ||
          this.buffer[firstNonWs] === 0x0d ||
          this.buffer[firstNonWs] === 0x0a)
      ) {
        firstNonWs++;
      }

      if (firstNonWs === this.buffer.length) {
        this.buffer = Buffer.alloc(0);
        return;
      }

      if (firstNonWs > 0) {
        this.buffer = this.buffer.subarray(firstNonWs);
      }

      const startsWithHeader = this.buffer
        .subarray(0, Math.min(20, this.buffer.length))
        .toString('ascii')
        .toLowerCase()
        .startsWith('content-length:');

      if (startsWithHeader) {
        if (!this.framingMode) {
          this.framingMode = 'content-length';
        }
        const crlfIdx = this.buffer.indexOf('\r\n\r\n');
        const lfIdx = this.buffer.indexOf('\n\n');
        let headerEnd = -1;
        let sepLen = 0;

        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
          headerEnd = crlfIdx;
          sepLen = 4;
        } else if (lfIdx !== -1) {
          headerEnd = lfIdx;
          sepLen = 2;
        }

        if (headerEnd === -1) {
          // Wait for complete header
          return;
        }

        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
        const match = headerText.match(/content-length:\s*(\d+)/i);
        if (!match) {
          // Malformed header, drop up to separator
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          continue;
        }

        const contentLength = Number(match[1]);
        const bodyStart = headerEnd + sepLen;
        const bodyEnd = bodyStart + contentLength;
        if (this.buffer.length < bodyEnd) {
          // Wait for complete body bytes
          return;
        }

        const jsonText = this.buffer.subarray(bodyStart, bodyEnd).toString('utf8');
        this.buffer = this.buffer.subarray(bodyEnd);
        this.dispatchJson(jsonText);
        continue;
      }

      // Otherwise treat as newline-delimited JSON
      if (!this.framingMode) {
        this.framingMode = 'ndjson';
      }

      const newlineIdx = this.buffer.indexOf(0x0a); // '\n'
      if (newlineIdx === -1) {
        return;
      }

      const line = this.buffer.subarray(0, newlineIdx).toString('utf8').trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        this.dispatchJson(line);
      }
    }
  }

  private dispatchJson(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const req = parsed as JsonRpcRequest;
    void Promise.resolve(this.onMessageHandler?.(req)).catch((err) => {
      if (req.id !== undefined) {
        this.send({
          jsonrpc: '2.0',
          id: req.id ?? null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    });
  }
}
