// Optional DSH host integration. Use the SDK's account service, with a
// read-only record interface: no migrations, logins, token copies or revocations.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import DeepSeekAccount from "@deepseek-ai/dsh-deepseek-account";
import { CREDENTIALS_FILENAME, parseCredentialsDocument } from "@deepseek-ai/dsh-credentials-local";

export function localAccount(home = process.env.DSH_HOME || join(homedir(), ".dsh")) {
  const file = join(home, CREDENTIALS_FILENAME);
  const context = new Context();
  context.provide("credentials", {
    async readRecord(key) {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!handle) return undefined;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024 ||
          (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
          throw new Error("Unsafe DSH account storage");
        }
        const record = parseCredentialsDocument(await handle.readFile("utf8"), file).records.get(key);
        if (record && record.payload?.issuer !== "https://platform.deepseek.com") {
          throw new Error("Unsupported account issuer");
        }
        return record;
      } finally { await handle.close(); }
    },
  });
  // Login and logout stay in Harness. There is no interactive flow in this host.
  context.provide("authorization", { registerFlow: () => () => {} });
  const account = new DeepSeekAccount(context);
  return {
    async configured() { return (await account.getState()).status === "credential-stored"; },
    async forRequest(url) {
      if (!["https://api.deepseek.com/responses", "https://api.deepseek.com/models"].includes(url)) {
        throw new Error("Unexpected DSH request destination");
      }
      return account.resolveRequestCredential(url);
    },
  };
}
