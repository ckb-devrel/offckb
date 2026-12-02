import fs from 'fs';
import net from 'net';
import path from 'path';
import tls from 'tls';
import AdmZip from 'adm-zip';
import * as tar from 'tar';
import { gunzipSync, inflateRawSync } from 'zlib';
import { parseToolDescriptor, ToolAsset, toolUrl } from './tool-descriptor';
import { readJsonFile, readPluginManifest } from './manifest';
import { NativeSource, PluginLinkOptions, pluginNativeDir, PluginSource } from './store';
import { installNativeTool } from './native';
import { Request } from '../util/request';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { ClientRequest } from 'http';
import type { RequestInit } from 'node-fetch';

export const MAX_ARCHIVE = 128 * 1024 * 1024;
const MAX_BINARY = 256 * 1024 * 1024;
const MAX_EXPANDED = 512 * 1024 * 1024;

export function isToolSource(input: string): boolean {
  // Only local directories are binary install sources: a directory holding
  // an offckb-tool.json and its executable installs as a managed copy.
  // Remote descriptors and the retired tool:/.json spellings are gone.
  try {
    return fs.statSync(path.resolve(input)).isDirectory();
  } catch {
    return false;
  }
}

function discardBody(body: NodeJS.ReadableStream | Buffer | null | undefined): void {
  if (!body || Buffer.isBuffer(body)) return;
  if ('destroy' in body && typeof body.destroy === 'function') {
    body.destroy();
  } else if (typeof body.resume === 'function') {
    body.resume();
  }
}

const DOWNLOAD_TIMEOUT_MS = 120_000;

const SAFE_TRANSPORT_ERROR_CODES = new Set([
  'ABORT_ERR',
  'EACCES',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'EPROTO',
  'EPROXY',
  'ETIMEDOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
]);

function extractTransportErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { code?: unknown; cause?: unknown; name?: unknown; message?: unknown };
  if (typeof candidate.code === 'string' && SAFE_TRANSPORT_ERROR_CODES.has(candidate.code)) {
    return candidate.code;
  }
  if (candidate.cause) {
    const nested = extractTransportErrorCode(candidate.cause);
    if (nested) return nested;
  }
  if (candidate.name === 'AbortError' || candidate.name === 'TimeoutError') {
    return 'ABORT_ERR';
  }
  if (typeof candidate.message === 'string') {
    for (const code of SAFE_TRANSPORT_ERROR_CODES) {
      if (new RegExp(`\\b${code}\\b`).test(candidate.message)) return code;
    }
  }
  return undefined;
}

function formatDownloadTransportError(error: unknown, requestUrl: string, aborted = false): string {
  const host = new URL(requestUrl).host;
  const code = aborted ? 'ABORT_ERR' : extractTransportErrorCode(error);
  return code ? `Tool download failed for ${host} (${code})` : `Tool download failed for ${host}`;
}

/** Proxy agent whose pending CONNECT socket is destroyed immediately when signal aborts. */
class AbortableProxyAgent extends HttpsProxyAgent<string> {
  private readonly signal: AbortSignal;

  constructor(proxyUrl: string, signal: AbortSignal) {
    super(proxyUrl);
    this.signal = signal;
  }

  override async connect(
    _req: ClientRequest,
    opts: { host?: string; port?: number | string; secureEndpoint?: boolean },
  ): Promise<net.Socket> {
    if (this.signal.aborted) {
      throw Object.assign(new Error('Tool download timed out'), { code: 'ABORT_ERR' });
    }
    if (!opts.host) {
      throw new TypeError('No "host" provided');
    }

    const proxy = this.proxy;
    const proxyHost = (proxy.hostname || proxy.host).replace(/^\[|\]$/g, '');
    const proxyPort = proxy.port ? parseInt(proxy.port, 10) : proxy.protocol === 'https:' ? 443 : 80;
    const socket: net.Socket =
      proxy.protocol === 'https:'
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            servername: net.isIP(proxyHost) ? undefined : proxyHost,
            ALPNProtocols: ['http/1.1'],
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    const onAbort = () => {
      socket.destroy(Object.assign(new Error('Tool download timed out'), { code: 'ABORT_ERR' }));
    };
    this.signal.addEventListener('abort', onAbort, { once: true });
    if (this.signal.aborted) {
      onAbort();
    }

    const targetHost = net.isIPv6(opts.host) ? `[${opts.host}]` : opts.host;
    const targetPort = opts.port ?? (opts.secureEndpoint ? 443 : 80);
    const headers: string[] = [
      `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
      `Host: ${targetHost}:${targetPort}`,
      'Proxy-Connection: close',
    ];
    if (proxy.username || proxy.password) {
      const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers.push(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`);
    }

    try {
      const statusCode = await new Promise<number>((resolve, reject) => {
        let headerBuf = '';
        const cleanup = () => {
          socket.off('data', onData);
          socket.off('error', onError);
          socket.off('close', onClose);
          socket.off('end', onClose);
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(
            Object.assign(new Error('Proxy connection closed'), {
              code: this.signal.aborted ? 'ABORT_ERR' : 'ECONNRESET',
            }),
          );
        };
        const onData = (chunk: Buffer) => {
          headerBuf += chunk.toString('latin1');
          const endIdx = headerBuf.indexOf('\r\n\r\n');
          if (endIdx === -1) {
            if (headerBuf.length > 16 * 1024) {
              cleanup();
              reject(Object.assign(new Error('Proxy response header too large'), { code: 'EPROXY' }));
            }
            return;
          }
          cleanup();
          const statusLine = headerBuf.slice(0, headerBuf.indexOf('\r\n'));
          const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
          if (!match) {
            reject(Object.assign(new Error('Invalid proxy response'), { code: 'EPROXY' }));
            return;
          }
          resolve(parseInt(match[1], 10));
        };
        socket.on('data', onData);
        socket.on('error', onError);
        socket.on('close', onClose);
        socket.on('end', onClose);
        socket.write(`${headers.join('\r\n')}\r\n\r\n`);
      });

      if (statusCode !== 200) {
        socket.destroy();
        throw Object.assign(new Error(`Proxy CONNECT rejected (${statusCode})`), { code: 'EPROXY' });
      }
      if (this.signal.aborted) {
        socket.destroy();
        throw Object.assign(new Error('Tool download timed out'), { code: 'ABORT_ERR' });
      }

      this.signal.removeEventListener('abort', onAbort);
      if (opts.secureEndpoint) {
        return tls.connect({
          socket,
          servername: net.isIP(opts.host) ? undefined : opts.host,
        });
      }
      return socket;
    } catch (error) {
      this.signal.removeEventListener('abort', onAbort);
      socket.destroy();
      throw error;
    }
  }
}

/** Explicit redirects keep HTTPS validation on every hop. One deadline includes proxy setup and body reads. */
export async function downloadToolFile(
  input: string,
  limit: number,
  timeoutMs: number = DOWNLOAD_TIMEOUT_MS,
): Promise<Buffer> {
  let url = toolUrl(input).href;
  const deadline = AbortSignal.timeout(timeoutMs);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (deadline.aborted) throw new Error('Tool download timed out');
    const hopController = new AbortController();
    const onDeadline = () => hopController.abort(deadline.reason);
    if (deadline.aborted) {
      hopController.abort(deadline.reason);
    } else {
      deadline.addEventListener('abort', onDeadline, { once: true });
    }
    const proxy = Request.proxy;
    const agent = proxy ? new AbortableProxyAgent(Request.proxyConfigToUrl(proxy), hopController.signal) : undefined;
    const signal = hopController.signal as RequestInit['signal'];
    let finished = false;
    try {
      let response;
      try {
        response = await Request.fetch(url, {
          redirect: 'manual',
          signal,
          ...(agent ? { agent } : {}),
        });
      } catch (error) {
        throw new Error(formatDownloadTransportError(error, url, hopController.signal.aborted));
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        discardBody(response.body);
        hopController.abort();
        const location = response.headers.get('location');
        if (!location || redirects === 5) throw new Error('Invalid or excessive tool download redirects');
        // GitHub release assets redirect to signed HTTPS URLs. Credentials in userinfo are forbidden;
        // signed query parameters are permitted only on redirects and are never persisted/logged.
        const next = new URL(location, url);
        if (next.protocol !== 'https:' || next.username || next.password || next.hash)
          throw new Error('Unsafe tool download redirect');
        url = next.href;
        continue;
      }
      if (!response.ok || !response.body) {
        discardBody(response.body);
        throw new Error(`Tool download failed (HTTP ${response.status})`);
      }
      if (Buffer.isBuffer(response.body)) {
        if (response.body.byteLength > limit) throw new Error('Tool download exceeds size limit');
        finished = true;
        return response.body;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of response.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.byteLength;
          if (size > limit) throw new Error('Tool download exceeds size limit');
          chunks.push(buf);
        }
        finished = true;
        return Buffer.concat(chunks, size);
      } finally {
        discardBody(response.body);
      }
    } finally {
      deadline.removeEventListener('abort', onDeadline);
      if (!finished) hopController.abort();
      agent?.destroy();
    }
  }
  throw new Error('Tool download redirect limit exceeded');
}

/** Extract exactly the declared regular file; archive paths are never written to disk. */
export async function extractToolBinary(archive: Buffer, asset: ToolAsset): Promise<Buffer> {
  if (asset.format === 'raw') {
    if (!archive.length || archive.length > MAX_BINARY) throw new Error('Invalid binary size');
    return archive;
  }
  if (asset.format === 'zip') {
    const zip = new AdmZip(archive);
    const entries = zip.getEntries();
    if (entries.length > 10_000 || entries.reduce((sum, entry) => sum + entry.header.size, 0) > MAX_EXPANDED)
      throw new Error('Tool archive exceeds expanded size limit');
    const found = entries.filter((entry) => entry.entryName === asset.executable);
    const fileType = found.length === 1 ? (found[0].header.attr >>> 16) & 0o170000 : 0;
    if (
      found.length !== 1 ||
      found[0].isDirectory ||
      (fileType !== 0 && fileType !== 0o100000) ||
      found[0].header.size === 0 ||
      found[0].header.size > MAX_BINARY
    )
      throw new Error('Tool archive must contain one declared regular executable');
    const entry = found[0];
    const data =
      entry.header.method === 0
        ? entry.getCompressedData()
        : entry.header.method === 8
          ? inflateRawSync(entry.getCompressedData(), { maxOutputLength: MAX_BINARY })
          : undefined;
    if (!data || data.length !== entry.header.size) throw new Error('Invalid tool ZIP compression or size');
    return data;
  }
  let binary: Buffer | undefined;
  let expanded = 0;
  let count = 0;
  const chunks: Buffer[] = [];
  const parser = new tar.Parser({ strict: true, maxMetaEntrySize: 1024 * 1024 });
  await new Promise<void>((resolve, reject) => {
    parser.on('error', reject);
    parser.on('end', resolve);
    parser.on('entry', (entry: tar.ReadEntry) => {
      expanded += entry.size;
      count++;
      if (expanded > MAX_EXPANDED || count > 10_000) {
        parser.abort(new Error('Tool archive exceeds expanded size limit'));
        return;
      }
      if (entry.path !== asset.executable) {
        entry.resume();
        return;
      }
      if (
        binary ||
        chunks.length ||
        !['File', 'OldFile'].includes(entry.type) ||
        !entry.size ||
        entry.size > MAX_BINARY
      ) {
        parser.abort(new Error('Tool archive must contain one declared regular executable'));
        return;
      }
      entry.on('data', (chunk: Buffer) => chunks.push(chunk));
      entry.on('end', () => {
        binary = Buffer.concat(chunks);
      });
      entry.resume();
    });
    try {
      parser.end(gunzipSync(archive, { maxOutputLength: MAX_EXPANDED }));
    } catch (error) {
      reject(error);
    }
  });
  if (!binary) throw new Error('Declared executable is missing from tool archive');
  return binary;
}

export async function installBinaryTool(
  input: string,
  reserved: ReadonlySet<string>,
  options: PluginLinkOptions & { allowScripts?: boolean },
): Promise<{ plugin: ReturnType<typeof readPluginManifest>; source: PluginSource | NativeSource }> {
  if (options.allowScripts) throw new Error('Binary tools do not support installation scripts');
  const directory = fs.realpathSync(path.resolve(input));
  if (!fs.statSync(directory).isDirectory()) throw new Error(`Not a binary tool directory: ${input}`);
  const tool = parseToolDescriptor(readJsonFile(path.join(directory, 'offckb-tool.json')), false);
  if (tool.permissions.some((permission) => !options.allow?.includes(permission)))
    throw new Error(`Tool requires explicit grants: ${tool.permissions.map((p) => `--allow ${p}`).join(' ')}`);
  if (options.allow?.some((permission) => !tool.permissions.includes(permission as (typeof tool.permissions)[number])))
    throw new Error('Only permissions declared by this tool may be granted');
  if (reserved.has(tool.command)) throw new Error(`Tool command ${tool.command} conflicts with a core command`);
  const result = await installNativeTool(
    {
      name: tool.name,
      version: tool.version,
      command: tool.command,
      description: tool.description,
      permissions: tool.permissions,
      execution: tool.execution,
      platforms: {},
      entry: tool.entry,
      localDirectory: directory,
    },
    tool.version,
    {
      requested: input,
      sourceKind: 'descriptor',
      allow: tool.permissions,
      reserved,
    },
  );
  return {
    plugin: readPluginManifest(pluginNativeDir(result.command)),
    source: {
      kind: 'descriptor',
      id: tool.name,
      requested: input,
      resolved: result.version.includes('#') ? result.version : `${tool.name}@${result.version}`,
    },
  };
}
