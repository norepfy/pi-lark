import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMissing, readPrivateJson, writePrivateJson } from "./storage.ts";
import type { Endpoint, WorkerResponse } from "./types.ts";

const MAX_FRAME_BYTES = 16 * 1024;
const failure = (text: string): WorkerResponse => ({ ok: false, text });

/** Ownership-check endpoint, owned by the process holding controller.lock. */
export async function servePush(stateDir: string, cwd: string, appId: string, ownerToken: string): Promise<() => Promise<void>> {
  const directory = await mkdtemp(join(tmpdir(), "pi-lark-push-"));
  await chmod(directory, 0o700);
  const endpoint: Endpoint = { cwd, appId, ownerToken, token: randomBytes(32).toString("hex"), socket: join(directory, "push.sock") };
  const manifest = join(stateDir, "push-endpoint.json");
  const server = createServer((socket) => {
    socket.setEncoding("utf8"); socket.setTimeout(45_000, () => socket.destroy());
    let input = "", handled = false;
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      if (handled) return;
      input += chunk;
      if (Buffer.byteLength(input) > MAX_FRAME_BYTES) { socket.destroy(); return; }
      const end = input.indexOf("\n");
      if (end < 0) return;
      handled = true;
      try {
        const request = JSON.parse(input.slice(0, end));
        const valid = request?.type === "ping" && request.token === endpoint.token && request.cwd === cwd && request.appId === appId;
        const response = valid ? { ok: true, type: "status", cwd, appId, socket: endpoint.socket, ownerToken }
          : failure("Unsupported request.");
        socket.end(JSON.stringify(response) + "\n");
      } catch { socket.end(JSON.stringify(failure("Invalid status request.")) + "\n"); }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint.socket, () => { server.off("error", reject); resolve(); });
    });
    await chmod(endpoint.socket, 0o600);
    await writePrivateJson(manifest, endpoint);
  } catch (error) {
    server.close(); await rm(directory, { recursive: true, force: true }); throw error;
  }
  return async () => {
    try {
      // Manifest is only removed by its owner; never delete a successor's endpoint.
      try {
        const current = await readPrivateJson(manifest) as Endpoint;
        if (current.token === endpoint.token) await rm(manifest);
      } catch (error) { if (!isMissing(error)) throw error; }
    } finally {
      try { await new Promise<void>((resolve) => server.close(() => resolve())); }
      finally { await rm(directory, { recursive: true, force: true }); }
    }
  };
}
