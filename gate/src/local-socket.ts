import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createConnection, type Server } from "node:net";

// Different Gate databases may have the same parent directory. Never
// disconnect an existing owner or redirect its next subscription on startup.
export async function listenPrivate<T extends Server>(app: T, path: string, name: string) {
  const stale = lstatSync(path, { throwIfNoEntry: false });
  if (stale?.isSocket()) {
    const probe = createConnection(path);
    try {
      await once(probe, "connect");
      throw Error(name + " socket already in use");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw err;
      const current = lstatSync(path);
      if (!current.isSocket() || current.dev !== stale.dev || current.ino !== stale.ino)
        throw Error(name + " socket changed");
      unlinkSync(path);
    } finally {
      probe.destroy();
    }
  }
  app.listen(path);
  await once(app, "listening");
  try {
    chmodSync(path, 0o600);
  } catch (err) {
    app.close();
    throw err;
  }
  return app;
}
