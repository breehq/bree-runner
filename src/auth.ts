import { importJWK, importSPKI, jwtVerify, type JWK } from "jose";

type VerifyKey = Awaited<ReturnType<typeof importSPKI>>;

export class AuthError extends Error {}

export type AuthOptions = {
  publicKey: string;
  alg: string;
  audience: () => string;
  issuer: string | undefined;
  maxLifetimeSec: number;
  clockToleranceSec: number;
};

export class Authenticator {
  private key: VerifyKey | undefined;
  private readonly seen = new Map<string, number>();

  constructor(private readonly opts: AuthOptions) {}

  async init(): Promise<void> {
    const raw = this.opts.publicKey.trim();
    if (raw.startsWith("{")) {
      const jwk = JSON.parse(raw) as JWK;
      const key = await importJWK(jwk, jwk.alg ?? this.opts.alg);
      if (key instanceof Uint8Array) throw new Error("core public key must be asymmetric");
      this.key = key;
    } else {
      this.key = await importSPKI(raw, this.opts.alg);
    }
  }

  /** Verifies a bearer token and burns its jti. Throws AuthError on any failure. */
  async verify(header: string | undefined): Promise<{ epoch: number | undefined }> {
    if (!this.key) throw new Error("Authenticator not initialized");
    const match = header?.match(/^Bearer\s+(\S+)$/i);
    if (!match?.[1]) throw new AuthError("missing bearer token");

    let payload;
    try {
      ({ payload } = await jwtVerify(match[1], this.key, {
        audience: this.opts.audience(),
        issuer: this.opts.issuer,
        algorithms: [this.opts.alg],
        clockTolerance: this.opts.clockToleranceSec,
        requiredClaims: ["exp", "jti", "aud"],
      }));
    } catch (err) {
      throw new AuthError(`invalid token: ${(err as Error).message}`);
    }

    const now = Math.floor(Date.now() / 1000);
    const exp = payload.exp as number;
    if (exp - now > this.opts.maxLifetimeSec + this.opts.clockToleranceSec) {
      throw new AuthError("token lifetime exceeds the maximum");
    }
    const jti = payload.jti as string;
    this.prune(now);
    if (this.seen.has(jti)) throw new AuthError("token reused");
    this.seen.set(jti, exp + this.opts.clockToleranceSec);
    if (payload.epoch !== undefined && !isEpoch(payload.epoch)) throw new AuthError("epoch must be a non-negative integer");
    return { epoch: payload.epoch as number | undefined };
  }

  private prune(now: number): void {
    for (const [jti, until] of this.seen) if (until < now) this.seen.delete(jti);
  }
}

export function isEpoch(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}
