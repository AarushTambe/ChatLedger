import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createProjectContextSnapshot } from "./project-context-snapshot";

const maxInputBytes = 256 * 1024;

function readExport(filePath: string): unknown {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxInputBytes) {
      throw new Error("Expected a regular JSON input file of at most 256 KiB.");
    }
    const bytes = Buffer.alloc(maxInputBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > maxInputBytes) throw new Error("Input exceeds 256 KiB.");
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    } catch {
      throw new Error("Input is not valid UTF-8 JSON.");
    }
  } finally {
    closeSync(fd);
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length !== 1) throw new Error("Usage: npm run --silent export:context -- <input.json>");
  const output = JSON.stringify(createProjectContextSnapshot(readExport(args[0])));
  if (Buffer.byteLength(output, "utf8") + 1 > 16 * 1024) {
    throw new Error("Snapshot exceeds Framer's 16 KiB limit.");
  }
  process.stdout.write(`${output}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Unable to produce snapshot.");
  process.exitCode = 1;
}
