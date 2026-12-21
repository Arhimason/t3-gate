import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { hash, Problem, type Config, type Grant } from "./config.ts";

const count = z.int().positive().optional();
const schema = z.strictObject({
  name: z.string().trim().min(1).max(160),
  profile: z.string().min(1).max(80),
  clientCertSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  limits: z
    .strictObject({
      maxDevices: count,
      maxLaunches: count,
      maxLaunchesPerDevice: count,
      maxConcurrentSessions: count,
      maxSessionDuration: z.int().positive().max(31536000).optional(),
    })
    .prefault({}),
});
type Spec = z.output<typeof schema>;
type Row = {
  id: string;
  digest: string;
  spec: string;
  createdAt: string;
  revokedAt: string | null;
};
export type Device = { digest: string; fingerprint?: string };
export type Access = Pick<Grant, "id" | "profiles" | "limits"> & {
  device?: Device;
};
export type Credentials = { deviceKey?: string; certificate?: string };

function deviceDigest(id: string, key?: string) {
  if (!key || !/^[\w-]{43}$/.test(key))
    throw new Problem(401, "invalid_device_key");
  return hash(id + ":" + key);
}

function checkCertificate(spec: Spec, credentials: Credentials) {
  if (
    spec.clientCertSha256 &&
    spec.clientCertSha256 !== credentials.certificate
  )
    throw new Problem(403, "certificate_mismatch");
}

export class Invitations {
  private readonly db: DatabaseSync;
  onRevoke?: (id: string) => void;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, spec TEXT NOT NULL,
        createdAt TEXT NOT NULL, revokedAt TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS invitation_sessions (
        id TEXT PRIMARY KEY REFERENCES sessions(id), invitation TEXT NOT NULL REFERENCES invitations(id),
        device TEXT NOT NULL, fingerprint TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_device ON invitation_sessions(invitation,device);
    `);
  }
  issue(config: Config, body: unknown) {
    const result = schema.safeParse(body);
    if (!result.success) throw new Problem(422, "invalid_invitation");
    const spec = result.data;
    if (config.profiles[spec.profile]?.mode !== "session")
      throw new Problem(422, "invalid_profile");
    if (spec.expiresAt && Date.parse(spec.expiresAt) <= Date.now())
      throw new Problem(422, "invalid_expiry");
    if (
      Boolean(config.listen.tls?.clientCaFile) !==
      Boolean(spec.clientCertSha256)
    )
      throw new Problem(422, "invalid_certificate_binding");
    // ':' cannot occur in static grant names.
    const id = "invite:" + randomUUID();
    const token = "invite:" + randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO invitations VALUES (?,?,?,?,NULL)")
      .run(id, hash(token), JSON.stringify(spec), new Date().toISOString());
    const seconds = Math.min(
      spec.limits.maxSessionDuration ?? Infinity,
      config.profiles[spec.profile]!.session?.maxDurationSeconds ?? Infinity,
    );
    return { version: 1, id, profile: spec.profile, token,
      sessionDurationSeconds: Number.isFinite(seconds) ? seconds : null };
  }
  private get(id: string) {
    const row = this.db
      .prepare("SELECT * FROM invitations WHERE id=?")
      .get(id) as Row | undefined;
    if (!row) throw new Problem(404, "invitation_not_found");
    return row;
  }
  private active(id: string) {
    const row = this.get(id);
    if (row.revokedAt) throw new Problem(403, "invitation_revoked");
    return { ...row, spec: JSON.parse(row.spec) as Spec };
  }
  authorize(
    token: string,
    credentials: Credentials,
    fingerprint: unknown,
  ): Access {
    const row = this.db
      .prepare("SELECT id FROM invitations WHERE digest=?")
      .get(hash(token));
    if (!row) throw new Problem(401, "unauthorized");
    const id = String(row.id);
    const { spec } = this.active(id);
    checkCertificate(spec, credentials);
    if (
      fingerprint !== undefined &&
      (typeof fingerprint !== "string" ||
        !fingerprint.length ||
        fingerprint.length > 256)
    )
      throw new Problem(422, "invalid_fingerprint");
    return {
      id,
      profiles: [spec.profile],
      limits: {
        launches: spec.limits.maxLaunches,
        concurrent: spec.limits.maxConcurrentSessions,
      },
      device: { digest: deviceDigest(id, credentials.deviceKey), fingerprint },
    };
  }
  // Re-read after asynchronous preflight, inside the reservation transaction.
  check(id: string, device: Device, existing?: string) {
    const { spec } = this.active(id);
    if (existing) {
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM invitation_sessions WHERE id=? AND invitation=? AND device=?",
          )
          .get(existing, id, device.digest)
      )
        throw new Problem(409, "key_conflict");
      return;
    }
    if (spec.expiresAt && Date.parse(spec.expiresAt) <= Date.now())
      throw new Problem(403, "invitation_expired");
    const { maxDevices, maxLaunchesPerDevice, maxSessionDuration } =
      spec.limits;
    const usage = this.db
      .prepare(
        "SELECT count(DISTINCT device) AS devices,count(*) FILTER(WHERE device=?) AS launches FROM invitation_sessions WHERE invitation=?",
      )
      .get(device.digest, id)!;
    if (!usage.launches && maxDevices && Number(usage.devices) >= maxDevices)
      throw new Problem(429, "device_limit");
    if (maxLaunchesPerDevice && Number(usage.launches) >= maxLaunchesPerDevice)
      throw new Problem(429, "device_launch_limit");
    return maxSessionDuration;
  }
  token(id: string, session: string, credentials?: Credentials) {
    const { spec, digest } = this.active(id);
    if (credentials) {
      checkCertificate(spec, credentials);
      const device = deviceDigest(id, credentials.deviceKey);
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM invitation_sessions WHERE id=? AND invitation=? AND device=?",
          )
          .get(session, id, device)
      )
        throw new Problem(401, "unauthorized");
    }
    return createHmac("sha256", Buffer.from(digest, "hex"))
      .update(session)
      .digest("base64url");
  }
  list() {
    return (
      this.db
        .prepare("SELECT * FROM invitations ORDER BY createdAt DESC")
        .all() as Row[]
    ).map(({ id, spec, createdAt, revokedAt }) => ({
      id,
      ...JSON.parse(spec),
      createdAt,
      revokedAt,
    }));
  }
  inspect(id: string) {
    const { spec, createdAt, revokedAt } = this.get(id);
    const sessions = this.db
      .prepare(
        `SELECT i.id,i.device,i.fingerprint,r.acceptedAt,s.state,s.expires
      FROM invitation_sessions i JOIN runs r USING(id) JOIN sessions s USING(id)
      WHERE invitation=? ORDER BY r.acceptedAt`,
      )
      .all(id);
    return { id, ...JSON.parse(spec), createdAt, revokedAt, sessions };
  }
  revoke(id: string) {
    this.get(id);
    this.db
      .prepare(
        "UPDATE invitations SET revokedAt=coalesce(revokedAt,?) WHERE id=?",
      )
      .run(new Date().toISOString(), id);
    this.onRevoke?.(id);
    return this.inspect(id);
  }
}
