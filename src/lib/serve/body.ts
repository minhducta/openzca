// Request bodies: JSON with a size cap, or multipart/form-data whose files go to a private temp dir.
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import busboy from "busboy";
import { extensionForContentType } from "../media.js";
import { HttpError } from "./errors.js";

export type ParsedBody = {
  fields: Record<string, unknown>;
  /** Uploaded files by field name (multipart only). */
  files: Record<string, string[]>;
  /** Directory holding uploaded files; removed by cleanup(). */
  uploadDir?: string;
  cleanup(): Promise<void>;
};

const noCleanup = async () => undefined;

function mediaType(req: IncomingMessage): string {
  return String(req.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

async function readLimited(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number.parseInt(String(req.headers["content-length"] ?? ""), 10);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    throw new HttpError("payload_too_large", `Request body exceeds ${limit} bytes.`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      req.resume();
      throw new HttpError("payload_too_large", `Request body exceeds ${limit} bytes.`);
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** True when the request carries a raw file body (any type but JSON and multipart). */
export function isRawUpload(req: IncomingMessage): boolean {
  const type = mediaType(req);
  const length = Number.parseInt(String(req.headers["content-length"] ?? ""), 10);
  const hasBody = (Number.isFinite(length) && length > 0) || req.headers["transfer-encoding"] !== undefined;
  return hasBody && type !== "" && type !== "application/json" && type !== "multipart/form-data";
}

/**
 * Raw upload: the body is one file. Its name comes from the X-Openzca-Filename header (sanitised) or the
 * content type; fields come from the query string.
 */
export async function readRawUpload(req: IncomingMessage, uploadLimit: number): Promise<{ path: string; body: ParsedBody }> {
  const uploadDir = await fsp.mkdtemp(path.join(os.tmpdir(), "openzca-serve-"));
  await fsp.chmod(uploadDir, 0o700);
  const cleanup = async () => {
    await fsp.rm(uploadDir, { recursive: true, force: true });
  };
  try {
    const data = await readLimited(req, uploadLimit);
    const header = req.headers["x-openzca-filename"];
    const requested = Array.isArray(header) ? header[0] : header;
    const fallback = `upload${extensionForContentType(req.headers["content-type"])}`;
    let decoded = requested;
    try {
      decoded = requested ? decodeURIComponent(requested) : undefined;
    } catch {
      decoded = requested;
    }
    const target = path.join(uploadDir, safeFileName(decoded || fallback, 1));
    await fsp.writeFile(target, data, { mode: 0o600 });
    return { path: target, body: { fields: {}, files: {}, uploadDir, cleanup } };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function readBody(
  req: IncomingMessage,
  options: { bodyLimit: number; uploadLimit: number; allowMultipart: boolean },
): Promise<ParsedBody> {
  const type = mediaType(req);
  if (type === "multipart/form-data") {
    if (!options.allowMultipart) {
      req.resume();
      throw new HttpError("unsupported_media_type", "This endpoint does not accept multipart bodies.");
    }
    return readMultipart(req, options.uploadLimit, options.bodyLimit);
  }

  const raw = await readLimited(req, options.bodyLimit);
  if (raw.length === 0) return { fields: {}, files: {}, cleanup: noCleanup };
  if (type !== "application/json") {
    throw new HttpError("unsupported_media_type", "Send the body as application/json.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpError("bad_request", "Body is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError("bad_request", "Body must be a JSON object.");
  }
  return { fields: parsed as Record<string, unknown>, files: {}, cleanup: noCleanup };
}

function safeFileName(name: string | undefined, index: number): string {
  const base = path.basename(name ?? "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return `${index}-${base || "file"}`.slice(0, 120);
}

async function readMultipart(req: IncomingMessage, uploadLimit: number, fieldLimit: number): Promise<ParsedBody> {
  const uploadDir = await fsp.mkdtemp(path.join(os.tmpdir(), "openzca-serve-"));
  await fsp.chmod(uploadDir, 0o700);
  const cleanup = async () => {
    await fsp.rm(uploadDir, { recursive: true, force: true });
  };
  const fields: Record<string, unknown> = {};
  const files: Record<string, string[]> = {};

  try {
    await new Promise<void>((resolve, reject) => {
      let parser: busboy.Busboy;
      try {
        parser = busboy({
          headers: req.headers,
          limits: { fileSize: uploadLimit, files: 10, fields: 50, fieldSize: fieldLimit },
        });
      } catch {
        reject(new HttpError("bad_request", "Invalid multipart body."));
        return;
      }
      let failed: Error | null = null;
      let total = 0;
      let index = 0;
      const writes: Promise<void>[] = [];
      const fail = (error: Error) => {
        if (failed) return;
        failed = error;
        req.unpipe(parser);
        req.resume();
        reject(error);
      };

      parser.on("field", (name, value, info) => {
        if (info.valueTruncated) {
          fail(new HttpError("payload_too_large", `Field ${name} is too large.`));
          return;
        }
        const existing = fields[name];
        if (existing === undefined) fields[name] = value;
        else if (Array.isArray(existing)) existing.push(value);
        else fields[name] = [existing, value];
      });
      parser.on("file", (name, stream, info) => {
        index += 1;
        const target = path.join(uploadDir, safeFileName(info.filename, index));
        const out = fs.createWriteStream(target, { mode: 0o600 });
        writes.push(
          new Promise<void>((done, writeFailed) => {
            out.on("finish", done);
            out.on("error", writeFailed);
          }),
        );
        stream.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > uploadLimit) {
            stream.unpipe(out);
            out.destroy();
            fail(new HttpError("payload_too_large", `Uploads exceed ${uploadLimit} bytes.`));
          }
        });
        stream.on("limit", () => fail(new HttpError("payload_too_large", `Uploads exceed ${uploadLimit} bytes.`)));
        stream.pipe(out);
        (files[name] ??= []).push(target);
      });
      parser.on("filesLimit", () => fail(new HttpError("bad_request", "Too many files (max 10).")));
      parser.on("fieldsLimit", () => fail(new HttpError("bad_request", "Too many fields (max 50).")));
      parser.on("error", () => fail(new HttpError("bad_request", "Invalid multipart body.")));
      parser.on("close", () => {
        if (failed) return;
        Promise.all(writes).then(() => resolve(), (error) => fail(error as Error));
      });
      req.pipe(parser);
    });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { fields, files, uploadDir, cleanup };
}
