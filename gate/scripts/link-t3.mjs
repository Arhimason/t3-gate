// Build against the fork's actual (patched) Effect and private source packages.
// Only development and bundling need this checkout. The deployed file is standalone.
import { mkdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.env.T3_CLIENT_SOURCE || "../../t3code");
mkdirSync("node_modules/@t3tools", { recursive: true });
for (const [name, subpath] of Object.entries({
  "@t3tools/contracts": "packages/contracts",
  "@t3tools/shared": "packages/shared",
  effect: "packages/contracts/node_modules/effect",
})) {
  const target = realpathSync(resolve(root, subpath));
  const link = resolve("node_modules", name);
  try {
    if (readlinkSync(link) === target) continue;
    unlinkSync(link); // readlink above rejects any non-symlink.
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  symlinkSync(target, link, "dir");
}
