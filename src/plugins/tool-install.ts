import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import * as tar from 'tar';
import { gunzipSync, inflateRawSync } from 'zlib';
import { parseToolDescriptor, ToolAsset, toolUrl } from './tool-descriptor';
import { readJsonFile, readPluginManifest } from './manifest';
import { NativeSource, PluginLinkOptions, pluginNativeDir, PluginSource } from './store';
import { installNativeTool } from './native';
import { Request } from '../util/request';
import { HttpsProxyAgent } from 'https-proxy-agent';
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

function formatDownloadTransportError(error: unknown, requestUrl: string): string {
  const host = new URL(requestUrl).host;
  const raw = error instanceof Error ? error.message : String(error);
  const sanitized = raw.replace(/https?:\/\/[^\s,'"]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return '<redacted-url>';
    }
  });
  return `Tool download failed for ${host}: ${sanitized}`;
}

/** Explicit redirects keep HTTPS validation on every hop. One deadline includes proxy setup and body reads. */
export async function downloadToolFile(input: string, limit: number): Promise<Buffer> {
  let url = toolUrl(input).href;
  const deadlineAt = Date.now() + DOWNLOAD_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const remainingMs = deadlineAt - Date.now();
    if (deadline.aborted || remainingMs <= 0) throw new Error('Tool download timed out');
    const proxy = Request.proxy;
    const agent = proxy ? new HttpsProxyAgent(Request.proxyConfigToUrl(proxy), { timeout: remainingMs }) : undefined;
    const hopController = new AbortController();
    const onAbort = () => agent?.destroy();
    const onDeadline = () => hopController.abort(deadline.reason);
    hopController.signal.addEventListener('abort', onAbort, { once: true });
    if (deadline.aborted) {
      hopController.abort(deadline.reason);
    } else {
      deadline.addEventListener('abort', onDeadline, { once: true });
    }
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
        throw new Error(formatDownloadTransportError(error, url));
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
      hopController.signal.removeEventListener('abort', onAbort);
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
