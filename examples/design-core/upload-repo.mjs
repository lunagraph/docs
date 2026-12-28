import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export async function uploadRepo(base, headers, file, state = file + ".upload.json", request = fetch, target) {
  if (new URL(base).protocol !== "https:") throw Error("Use the HTTPS API address.");
  const { size } = await fs.stat(file);
  if (size < 2 || size > 1_000_000_000) throw Error("Expected an archive up to 1 GB.");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  const sha256 = digest.digest("hex");
  const identityFields = [base, headers, sha256];
  if (target) {
    if (!target.repository || !target.commit || !target.tree) throw Error("Supply repository, commit and tree.");
    identityFields.push(target.repository, target.commit, target.tree);
  }
  const identity = createHash("sha256").update(JSON.stringify(identityFields)).digest("hex");
  const input = await fs.readFile(state, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  let upload;
  if (input) {
    const saved = JSON.parse(input);
    if (saved.identity === identity && /^[a-f0-9-]{36}$/.test(saved.upload)) upload = saved.upload;
  }
  const send = async (url, options) => {
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await request(url, { ...options, redirect: "error", signal: AbortSignal.timeout(180000) });
        if (response.ok || response.status < 500 && response.status !== 429) return response;
        await response.body?.cancel();
      } catch {}
      if (attempt === 4) throw Error("Connection interrupted. Rerun the upload to resume.");
      await wait(Math.max(Number(response?.headers.get("Retry-After")) * 1000 || 0, 500 * 2 ** attempt));
    }
  };
  const url = new URL("/v1/codebases/uploads", base).href;
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await send(upload ? url + "/" + upload : url, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(upload ? {} : { ...target, size, sha256 }),
    });
    if (upload && response.status === 404) { upload = undefined; continue; }
    if (!response.ok) throw Error("Upload request failed (" + response.status + ").");
    const reply = await response.json();
    if (reply.size !== size || reply.sha256 !== sha256 || !/^[a-f0-9-]{36}$/.test(reply.upload) || upload && reply.upload !== upload)
      throw Error("Upload identity changed.");
    if (reply.status === "saved" && target) {
      if (!reply.codebase_id || reply.repository !== target.repository.toLowerCase() ||
        reply.commit !== target.commit.toLowerCase() || reply.tree !== target.tree.toLowerCase())
        throw Error("Saved commit differs from the requested commit.");
      return reply;
    }
    if (reply.status === "uploaded" && !target) return reply.upload;
    if (!Array.isArray(reply.parts) || !reply.parts.length) throw Error("Unexpected upload response.");
    upload = reply.upload;
    const temp = state + "." + crypto.randomUUID();
    await fs.writeFile(temp, JSON.stringify({ upload, identity }), { mode: 0o600, flag: "wx" });
    await fs.rename(temp, state);
    const handle = await fs.open(file, "r");
    const pending = reply.parts.slice();
    try {
      const workers = Array.from({ length: Math.min(4, pending.length) }, async () => {
        while (pending.length) {
          const part = pending.shift();
          if (new URL(part.url).protocol !== "https:" || !Number.isSafeInteger(part.size) || part.size < 1 ||
            part.size > 32 * 1024 * 1024 || !Number.isSafeInteger(part.offset) || part.offset < 0 || part.offset + part.size > size)
            throw Error("Invalid upload part.");
          const bytes = Buffer.alloc(part.size);
          let n = 0;
          while (n < part.size) {
            const { bytesRead } = await handle.read(bytes, n, part.size - n, part.offset + n);
            if (!bytesRead) throw Error("Archive changed while uploading.");
            n += bytesRead;
          }
          const put = await send(part.url, { method: "PUT", body: bytes });
          await put.body?.cancel();
          if (!put.ok && put.status !== 403) throw Error("Part " + part.number + " failed (" + put.status + ").");
        }
      });
      for (const result of await Promise.allSettled(workers)) if (result.status === "rejected") throw result.reason;
    } finally {
      await handle.close();
    }
  }
  throw Error("Upload incomplete. Rerun the command to resume.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , base, file, repository, commit, tree] = process.argv;
  if (![4, 7].includes(process.argv.length)) throw Error("Usage: upload-repo.mjs BASE FILE REPOSITORY COMMIT TREE");
  const fields = new Headers();
  for (const line of (await fs.readFile(process.env.LUNAGRAPH_HEADERS, "utf8")).split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  if (!fields.has("Authorization") || !fields.has("X-Customer-Id")) throw Error("Missing Authorization or X-Customer-Id header.");
  const target = process.argv.length === 7 ? { repository, commit, tree } : undefined;
  const result = await uploadRepo(base, Object.fromEntries(fields), file, undefined, fetch, target);
  console.log(target ? JSON.stringify(result) : result);
}
