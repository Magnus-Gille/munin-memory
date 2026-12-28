/**
 * OAuth 2.1 server provider for Munin Memory.
 *
 * Implements the MCP SDK's OAuthServerProvider interface backed by SQLite.
 * Supports dual auth: legacy Bearer token (MUNIN_API_KEY) + OAuth access tokens.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Response } from "express";
import type Database from "better-sqlite3";
import type {
  OAuthServerProvider,
  AuthorizationParams,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { nowUTC } from "./db.js";
import {
  candidateTokenHashes,
  candidateTokenHashPlaceholders,
  isLegacyTokenHash,
  upgradedTokenHash,
} from "./token-hash.js";
import { renderConsentPage } from "./consent.js";
import type { AuthMethod, TransportType } from "./types.js";

// --- Configuration ---

const ACCESS_TOKEN_TTL = parseInt(
  process.env.MUNIN_OAUTH_ACCESS_TOKEN_TTL ?? "3600",
  10,
);
const REFRESH_TOKEN_TTL = parseInt(
  process.env.MUNIN_OAUTH_REFRESH_TOKEN_TTL ?? String(30 * 24 * 3600),
  10,
);
const AUTH_CODE_TTL = 600; // 10 minutes
const CLIENT_SECRET_WRAP_PREFIX = "enc:v1:";

// --- DB row types ---

interface OAuthClientRow {
  client_id: string;
  client_secret: string | null;
  client_id_issued_at: number | null;
  client_secret_expires_at: number | null;
  redirect_uris: string;
  client_name: string | null;
  client_uri: string | null;
  logo_uri: string | null;
  scope: string | null;
  token_endpoint_auth_method: string | null;
  grant_types: string;
  response_types: string;
  metadata: string;
  created_at: string;
  updated_at: string;
}

interface OAuthAuthCodeRow {
  code: string;
  client_id: string;
  code_challenge: string;
  redirect_uri: string;
  scopes: string;
  resource: string | null;
  state: string | null;
  expires_at: number;
  used: number;
  created_at: string;
  principal_id: string | null;
}

interface OAuthTokenRow {
  token: string;
  token_type: "access" | "refresh";
  client_id: string;
  scopes: string;
  resource: string | null;
  expires_at: number;
  revoked: number;
  created_at: string;
  refresh_token_ref: string | null;
  principal_id: string | null;
}

export type ExtendedAuthInfo = AuthInfo & {
  principalId?: string;
  authMethod?: AuthMethod;
  transportTypeHint?: TransportType;
};

export interface OAuthProviderOptions {
  legacyApiKey?: string;
  dpaApiKey?: string;
  consumerApiKey?: string;
}

// --- Clients Store ---

export class MuninClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private db: Database.Database,
    private clientSecretWrapKey?: Buffer,
  ) {
    this.upgradeLegacyClientSecrets();
  }

  async getClient(
    clientId: string,
  ): Promise<OAuthClientInformationFull | undefined> {
    const row = this.db
      .prepare("SELECT * FROM oauth_clients WHERE client_id = ?")
      .get(clientId) as OAuthClientRow | undefined;

    if (!row) return undefined;
    return rowToClientInfo(row, this.clientSecretWrapKey);
  }

  async registerClient(
    client: OAuthClientInformationFull,
  ): Promise<OAuthClientInformationFull> {
    const now = nowUTC();
    const storedClientSecret = client.client_secret
      ? encryptClientSecret(client.client_secret, this.clientSecretWrapKey)
      : null;

    this.db
      .prepare(
        `INSERT INTO oauth_clients
         (client_id, client_secret, client_id_issued_at, client_secret_expires_at,
          redirect_uris, client_name, client_uri, logo_uri, scope,
          token_endpoint_auth_method, grant_types, response_types, metadata,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        client.client_id,
        storedClientSecret,
        client.client_id_issued_at ?? null,
        client.client_secret_expires_at ?? null,
        JSON.stringify(client.redirect_uris.map((u) => u.toString())),
        client.client_name ?? null,
        client.client_uri?.toString() ?? null,
        client.logo_uri?.toString() ?? null,
        client.scope ?? null,
        client.token_endpoint_auth_method ?? null,
        JSON.stringify(client.grant_types ?? []),
        JSON.stringify(client.response_types ?? []),
        JSON.stringify({}),
        now,
        now,
      );

    return client;
  }

  private upgradeLegacyClientSecrets(): void {
    if (!this.clientSecretWrapKey) return;

    const rows = this.db
      .prepare("SELECT client_id, client_secret FROM oauth_clients WHERE client_secret IS NOT NULL")
      .all() as Array<{ client_id: string; client_secret: string }>;

    for (const row of rows) {
      if (isEncryptedClientSecret(row.client_secret)) continue;
      const encrypted = encryptClientSecret(row.client_secret, this.clientSecretWrapKey);
      this.db
        .prepare("UPDATE oauth_clients SET client_secret = ?, updated_at = ? WHERE client_id = ?")
        .run(encrypted, nowUTC(), row.client_id);
    }
  }
}

// --- Pending authorization transaction ---

interface PendingAuth {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  state?: string;
  resource?: string;
  expiresAt: number;
  /** Principal resolved at consent time. Set by the consent flow when identity is known. */
  resolvedPrincipalId?: string;
  /** Email verified at consent time. Used for TOCTOU check on POST. */
  resolvedEmail?: string;
}

function hashOpaqueValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function matchesBearerToken(token: string, expected: Buffer | undefined): boolean {
  if (!expected) return false;
  const tokenBuf = Buffer.from(token);
  return tokenBuf.length === expected.length && timingSafeEqual(tokenBuf, expected);
}

/** Identity resolved by the consent middleware and carried on `res.locals.consentIdentity`. */
interface ConsentIdentityBinding {
  email: string;
  principalId: string | null;
}

// --- OAuth Provider ---

export class MuninOAuthProvider implements OAuthServerProvider {
  public readonly clientsStore: MuninClientsStore;
  private readonly legacyApiKeyBuf: Buffer | undefined;
  private readonly dpaApiKeyBuf: Buffer | undefined;
  private readonly consumerApiKeyBuf: Buffer | undefined;
  private readonly clientSecretWrapKey: Buffer | undefined;
  private readonly pendingAuths = new Map<string, PendingAuth>();

  constructor(
    private db: Database.Database,
    legacyApiKeyOrOptions?: string | OAuthProviderOptions,
  ) {
    const options = typeof legacyApiKeyOrOptions === "string"
      ? { legacyApiKey: legacyApiKeyOrOptions }
      : (legacyApiKeyOrOptions ?? {});
    this.legacyApiKeyBuf = options.legacyApiKey ? Buffer.from(options.legacyApiKey) : undefined;
    this.dpaApiKeyBuf = options.dpaApiKey ? Buffer.from(options.dpaApiKey) : undefined;
    this.consumerApiKeyBuf = options.consumerApiKey ? Buffer.from(options.consumerApiKey) : undefined;
    this.clientSecretWrapKey = getClientSecretWrapKey(options.legacyApiKey);
    this.clientsStore = new MuninClientsStore(db, this.clientSecretWrapKey);
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    // Store validated params server-side, keyed by a nonce.
    // The consent page only receives the nonce — no security-critical
    // params in hidden form fields.
    const nonce = randomBytes(32).toString("hex");
    const pending: PendingAuth = {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: params.scopes ?? [],
      state: params.state,
      resource: params.resource?.toString(),
      expiresAt: Math.floor(Date.now() / 1000) + AUTH_CODE_TTL,
    };

    // Bind the identity the consent middleware resolved for THIS request. It
    // travels on res.locals (per request), never through provider state: the SDK
    // handler parses the body asynchronously before calling authorize(), so shared
    // state would let concurrent requests from different principals cross.
    const identity = (res.locals as { consentIdentity?: ConsentIdentityBinding } | undefined)
      ?.consentIdentity;
    if (identity) {
      pending.resolvedPrincipalId = identity.principalId ?? undefined;
      pending.resolvedEmail = identity.email;
    }

    this.pendingAuths.set(nonce, pending);

    const html = renderConsentPage({
      clientName: client.client_name ?? client.client_id,
      scopes: params.scopes ?? [],
      nonce,
      principalName: pending.resolvedPrincipalId ?? undefined,
    });

    res.setHeader("Content-Type", "text/html");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
    res.send(html);
  }

  /**
   * Look up a pending authorization by nonce. Returns and removes the
   * pending auth if found and not expired. Returns undefined otherwise.
   */
  consumePendingAuth(nonce: string): PendingAuth | undefined {
    const pending = this.pendingAuths.get(nonce);
    if (!pending) return undefined;

    this.pendingAuths.delete(nonce);

    const nowSecs = Math.floor(Date.now() / 1000);
    if (pending.expiresAt < nowSecs) return undefined;

    return pending;
  }

  /**
   * Called from the /authorize/approve POST handler after user consent.
   * Takes server-validated params from the pending auth lookup.
   * Generates an auth code and redirects back to the client.
   */
  completeAuthorization(
    pending: PendingAuth,
    res: Response,
  ): void {
    const code = randomBytes(32).toString("hex");
    const codeHash = hashOpaqueValue(code);
    const now = nowUTC();
    const expiresAt = Math.floor(Date.now() / 1000) + AUTH_CODE_TTL;

    const txn = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO oauth_auth_codes
           (code, client_id, code_challenge, redirect_uri, scopes, resource, state, expires_at, created_at, principal_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          codeHash,
          pending.clientId,
          pending.codeChallenge,
          pending.redirectUri,
          JSON.stringify(pending.scopes),
          pending.resource ?? null,
          pending.state ?? null,
          expiresAt,
          now,
          pending.resolvedPrincipalId ?? null,
        );

      // Auto-map OAuth client to principal (device inventory)
      if (pending.resolvedPrincipalId) {
        // Check for cross-principal conflicts
        const existing = this.db
          .prepare(
            "SELECT principal_id FROM principal_oauth_clients WHERE oauth_client_id = ? AND revoked_at IS NULL",
          )
          .get(pending.clientId) as { principal_id: string } | undefined;

        if (existing && existing.principal_id !== pending.resolvedPrincipalId) {
          // Cross-principal conflict — log and fail hard
          this.db
            .prepare(
              "INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail, entry_id) VALUES (?, ?, ?, ?, ?, ?, NULL)",
            )
            .run(
              now,
              "oauth",
              "mapping_conflict",
              "admin/oauth-clients",
              pending.clientId,
              `client_id already mapped to "${existing.principal_id}", attempted remap to "${pending.resolvedPrincipalId}"`,
            );
          // Don't create the mapping, but still issue the code (the token will carry principal_id)
        } else if (!existing) {
          this.db
            .prepare(
              `INSERT INTO principal_oauth_clients (oauth_client_id, principal_id, mapped_at, mapped_by)
               VALUES (?, ?, ?, 'consent')`,
            )
            .run(pending.clientId, pending.resolvedPrincipalId, now);
        }
        // If same principal — no-op (already mapped)
      }
    });

    txn();

    const targetUrl = new URL(pending.redirectUri);
    targetUrl.searchParams.set("code", code);
    if (pending.state) {
      targetUrl.searchParams.set("state", pending.state);
    }
    res.redirect(targetUrl.toString());
  }

  /**
   * Called from the /authorize/approve POST handler when user denies.
   * Takes server-validated params from the pending auth lookup.
   */
  denyAuthorization(
    pending: Pick<PendingAuth, "redirectUri" | "state">,
    res: Response,
  ): void {
    const targetUrl = new URL(pending.redirectUri);
    targetUrl.searchParams.set("error", "access_denied");
    targetUrl.searchParams.set(
      "error_description",
      "The user denied the authorization request",
    );
    if (pending.state) {
      targetUrl.searchParams.set("state", pending.state);
    }
    res.redirect(targetUrl.toString());
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const codeHash = hashOpaqueValue(authorizationCode);
    const row = this.db
      .prepare(
        "SELECT code_challenge FROM oauth_auth_codes WHERE code = ? AND used = 0",
      )
      .get(codeHash) as { code_challenge: string } | undefined;

    if (!row) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    _resource?: URL,
  ): Promise<OAuthTokens> {
    const codeHash = hashOpaqueValue(authorizationCode);

    // Claim, validate and issue in ONE immediate transaction. The admin CLI
    // runs in a separate process on the same database file; taking the write
    // lock up front means a concurrent clear/remove either completes first
    // (the code is invalidated or the client is gone) or waits until the
    // issued pair is committed and revokes it, never observing a claimed code
    // with no tokens yet.
    //
    // Validation failures must still burn the code (single use), so they are
    // returned and thrown after commit; only infrastructure errors roll back.
    const txn = this.db.transaction((): OAuthTokens | InvalidGrantError => {
      // Fail closed if the client has been removed since the code was issued.
      this.assertClientRegistered(client.client_id);

      // Atomically claim the code: UPDATE ... WHERE used = 0, check changes === 1
      const claimed = this.db
        .prepare("UPDATE oauth_auth_codes SET used = 1 WHERE code = ? AND used = 0")
        .run(codeHash);

      if (claimed.changes !== 1) {
        return new InvalidGrantError("Invalid or expired authorization code");
      }

      // Now read the code data (already marked used, safe from replay)
      const row = this.db
        .prepare("SELECT * FROM oauth_auth_codes WHERE code = ?")
        .get(codeHash) as OAuthAuthCodeRow | undefined;

      if (!row) {
        return new InvalidGrantError("Invalid or expired authorization code");
      }

      if (row.client_id !== client.client_id) {
        return new InvalidGrantError("Authorization code was not issued to this client");
      }

      const nowSecs = Math.floor(Date.now() / 1000);
      if (row.expires_at < nowSecs) {
        return new InvalidGrantError("Authorization code has expired");
      }

      // RFC 6749 Section 4.1.3: if redirect_uri was included in the authorization
      // request, it MUST be identical in the token request
      if (redirectUri && row.redirect_uri && redirectUri !== row.redirect_uri) {
        return new InvalidGrantError("redirect_uri does not match the authorization request");
      }

      const scopes: string[] = JSON.parse(row.scopes);
      // RFC 8707 section 2.2: a token request cannot widen the grant, so the token
      // carries the authorized resource whatever the token request names. The
      // server has one resource, so a differing value needs no rejection.
      const resourceStr = row.resource ?? undefined;

      return this.issueTokenPair(client.client_id, scopes, resourceStr, row.principal_id ?? undefined);
    });

    const result = txn.immediate();
    if (result instanceof InvalidGrantError) {
      throw result;
    }
    return result;
  }

  private assertClientRegistered(clientId: string): void {
    const row = this.db
      .prepare("SELECT 1 AS present FROM oauth_clients WHERE client_id = ?")
      .get(clientId);
    if (!row) {
      throw new InvalidGrantError("Client is no longer registered");
    }
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    _resource?: URL,
  ): Promise<OAuthTokens> {
    const refreshTokenHash = hashOpaqueValue(refreshToken);

    // Validate, consume and rotate atomically: a rejected request (wrong client,
    // expired token, scope escalation) rolls back and leaves the token usable.
    // IMMEDIATE so it serializes with the admin CLI's revocation (separate process).
    const txn = this.db.transaction((): OAuthTokens => {
      this.assertClientRegistered(client.client_id);

      const row = this.db
        .prepare(
          "SELECT * FROM oauth_tokens WHERE token = ? AND token_type = 'refresh' AND revoked = 0",
        )
        .get(refreshTokenHash) as OAuthTokenRow | undefined;

      if (!row) {
        throw new InvalidGrantError("Invalid refresh token");
      }

      if (row.client_id !== client.client_id) {
        throw new InvalidGrantError("Refresh token was not issued to this client");
      }

      const nowSecs = Math.floor(Date.now() / 1000);
      if (row.expires_at < nowSecs) {
        throw new InvalidGrantError("Refresh token has expired");
      }

      // RFC 6749 Section 6: requested scopes must not exceed the original grant.
      const grantedScopes: string[] = JSON.parse(row.scopes);
      let tokenScopes = grantedScopes;
      if (scopes && scopes.length > 0) {
        const granted = new Set(grantedScopes);
        if (!scopes.every((scope) => granted.has(scope))) {
          throw new InvalidScopeError(
            "Requested scope exceeds the scope granted to the refresh token",
          );
        }
        tokenScopes = [...new Set(scopes)];
      }

      // Atomically claim the refresh token (single use).
      const claimed = this.db
        .prepare(
          "UPDATE oauth_tokens SET revoked = 1 WHERE token = ? AND token_type = 'refresh' AND revoked = 0",
        )
        .run(refreshTokenHash);
      if (claimed.changes !== 1) {
        throw new InvalidGrantError("Invalid refresh token");
      }

      // Rotation retires the access token(s) issued alongside the consumed refresh token.
      this.db
        .prepare(
          "UPDATE oauth_tokens SET revoked = 1 WHERE refresh_token_ref = ? AND token_type = 'access' AND revoked = 0",
        )
        .run(refreshTokenHash);

      // The grant's resource, as in exchangeAuthorizationCode.
      const resourceStr = row.resource ?? undefined;
      return this.issueTokenPair(client.client_id, tokenScopes, resourceStr, row.principal_id ?? undefined);
    });

    return txn.immediate();
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const farFuture = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;

    const staticBearerAuth = this.verifyStaticBearerToken(token, farFuture);
    if (staticBearerAuth) {
      return staticBearerAuth;
    }

    // Check DB-managed bearer tokens
    const dbBearerAuth = this.verifyDbBearerToken(token, farFuture);
    if (dbBearerAuth) {
      return dbBearerAuth;
    }

    // Check agent service tokens (principals.token_hash)
    const agentTokenAuth = this.verifyAgentServiceToken(token, farFuture);
    if (agentTokenAuth) {
      return agentTokenAuth;
    }

    // Check OAuth tokens
    const accessTokenHash = hashOpaqueValue(token);
    const row = this.db
      .prepare(
        "SELECT * FROM oauth_tokens WHERE token = ? AND token_type = 'access' AND revoked = 0",
      )
      .get(accessTokenHash) as OAuthTokenRow | undefined;

    if (!row) {
      throw new InvalidTokenError("Invalid access token");
    }

    const nowSecs = Math.floor(Date.now() / 1000);
    if (row.expires_at < nowSecs) {
      throw new InvalidTokenError("Access token has expired");
    }

    const authInfo: ExtendedAuthInfo = {
      token,
      clientId: row.client_id,
      scopes: JSON.parse(row.scopes),
      expiresAt: row.expires_at,
      resource: row.resource ? new URL(row.resource) : undefined,
      authMethod: "oauth",
      transportTypeHint: "consumer",
    };

    // Attach principal_id for token-bound principal resolution (v6+)
    if (row.principal_id) {
      authInfo.principalId = row.principal_id;
    }

    return authInfo;
  }

  private verifyStaticBearerToken(token: string, farFuture: number): ExtendedAuthInfo | undefined {
    if (matchesBearerToken(token, this.dpaApiKeyBuf)) {
      return {
        token,
        clientId: "bearer-dpa",
        scopes: [],
        expiresAt: farFuture,
        authMethod: "bearer",
        transportTypeHint: "dpa_covered",
      } as ExtendedAuthInfo;
    }

    if (matchesBearerToken(token, this.consumerApiKeyBuf)) {
      return {
        token,
        clientId: "bearer-consumer",
        scopes: [],
        expiresAt: farFuture,
        authMethod: "bearer",
        transportTypeHint: "consumer",
      } as ExtendedAuthInfo;
    }

    if (matchesBearerToken(token, this.legacyApiKeyBuf)) {
      return {
        token,
        clientId: "legacy-bearer",
        scopes: [],
        expiresAt: farFuture,
        authMethod: "legacy_bearer",
      } as ExtendedAuthInfo;
    }

    return undefined;
  }

  private readonly tokenUpgradeWarned = new Set<string>();

  /**
   * Rewrite a legacy bare-hex token hash to the tagged form after the token authenticated
   * (MUNIN-459). Best effort and never blocks authentication: the row already matched, and a
   * failure (read-only DB, UNIQUE clash with an existing tagged row) only leaves it legacy.
   * The guarded UPDATE only touches the row if it still holds the exact legacy value.
   */
  private upgradeLegacyTokenHash(
    table: "bearer_tokens" | "principals",
    idColumn: "id" | "principal_id",
    id: string,
    storedHash: string,
  ): void {
    if (!isLegacyTokenHash(storedHash)) return;
    try {
      this.db
        .prepare(`UPDATE ${table} SET token_hash = ? WHERE ${idColumn} = ? AND token_hash = ?`)
        .run(upgradedTokenHash(storedHash), id, storedHash);
    } catch (err) {
      // Log once per row so a permanent failure (read-only DB, duplicate spelling) cannot flood the log.
      const key = `${table}:${id}`;
      if (!this.tokenUpgradeWarned.has(key)) {
        this.tokenUpgradeWarned.add(key);
        console.error(
          `[munin] token hash upgrade skipped for ${table}: ${err instanceof Error ? err.message : "unknown error"}`,
        );
      }
    }
  }

  private verifyDbBearerToken(token: string, farFuture: number): ExtendedAuthInfo | undefined {
    const dbBearerRow = this.db
      .prepare(
        `SELECT id, scope, token_hash FROM bearer_tokens
         WHERE token_hash IN (${candidateTokenHashPlaceholders()}) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(...candidateTokenHashes(token), new Date().toISOString()) as
      | { id: string; scope: string; token_hash: string }
      | undefined;

    if (!dbBearerRow) {
      return undefined;
    }

    this.upgradeLegacyTokenHash("bearer_tokens", "id", dbBearerRow.id, dbBearerRow.token_hash);

    const scopeClientId =
      dbBearerRow.scope === "owner" ? "legacy-bearer"
      : dbBearerRow.scope === "dpa" ? "bearer-dpa"
      : "bearer-consumer";
    const transportHint: TransportType | undefined =
      dbBearerRow.scope === "dpa" ? "dpa_covered"
      : dbBearerRow.scope === "consumer" ? "consumer"
      : undefined;
    // Owner-scope DB tokens use authMethod="legacy_bearer" so
    // normalizeTransportType() picks up the configured legacy bearer
    // transport (e.g. dpa_covered), matching the env-var owner path.
    const authMethodForScope: AuthMethod =
      dbBearerRow.scope === "owner" ? "legacy_bearer" : "bearer";
    return {
      token,
      clientId: scopeClientId,
      scopes: [],
      expiresAt: farFuture,
      authMethod: authMethodForScope,
      ...(transportHint ? { transportTypeHint: transportHint } : {}),
    } as ExtendedAuthInfo;
  }

  private verifyAgentServiceToken(token: string, farFuture: number): ExtendedAuthInfo | undefined {
    const principalRow = this.db
      .prepare(
        `SELECT principal_id, principal_type, revoked_at, expires_at, transport_type, token_hash
         FROM principals
         WHERE token_hash IN (${candidateTokenHashPlaceholders()})`,
      )
      .get(...candidateTokenHashes(token)) as
      | { principal_id: string; principal_type: string; revoked_at: string | null; expires_at: string | null; transport_type: string | null; token_hash: string }
      | undefined;

    if (!principalRow) {
      return undefined;
    }

    if (principalRow.revoked_at !== null) {
      throw new InvalidTokenError("Agent token has been revoked");
    }
    if (principalRow.expires_at !== null && principalRow.expires_at < new Date().toISOString()) {
      throw new InvalidTokenError("Agent token has expired");
    }
    this.upgradeLegacyTokenHash("principals", "principal_id", principalRow.principal_id, principalRow.token_hash);
    return {
      token,
      clientId: `principal:${principalRow.principal_id}`,
      scopes: [],
      expiresAt: farFuture,
      principalId: principalRow.principal_id,
      authMethod: "agent_token",
      transportTypeHint: (principalRow.transport_type as TransportType | null) ?? undefined,
    } as ExtendedAuthInfo;
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const tokenHash = hashOpaqueValue(request.token);

    // Revoke the token if it belongs to this client, together with the other half
    // of its access/refresh pair (RFC 7009 section 2.1: revoking a refresh token
    // SHOULD also invalidate its access tokens; the reverse keeps a client-side
    // "disconnect" from leaving a 30-day refresh token alive).
    const txn = this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT token, refresh_token_ref FROM oauth_tokens WHERE token = ? AND client_id = ?")
        .get(tokenHash, client.client_id) as
        | { token: string; refresh_token_ref: string | null }
        | undefined;
      if (!row) return;

      const refreshHash = row.refresh_token_ref ?? row.token;
      this.db
        .prepare(
          `UPDATE oauth_tokens SET revoked = 1
           WHERE client_id = ? AND (token = ? OR refresh_token_ref = ?)`,
        )
        .run(client.client_id, refreshHash, refreshHash);
    });
    txn();
  }

  /**
   * Clean up expired auth codes, revoked/expired tokens, and stale pending auths.
   * Piggybacks on the existing session sweep timer.
   */
  cleanupExpired(): { codes: number; tokens: number } {
    const nowSecs = Math.floor(Date.now() / 1000);

    const codesResult = this.db
      .prepare(
        "DELETE FROM oauth_auth_codes WHERE expires_at < ? OR used = 1",
      )
      .run(nowSecs);

    const tokensResult = this.db
      .prepare(
        "DELETE FROM oauth_tokens WHERE expires_at < ? OR revoked = 1",
      )
      .run(nowSecs);

    // Sweep expired pending authorization transactions
    for (const [nonce, pending] of this.pendingAuths) {
      if (pending.expiresAt < nowSecs) {
        this.pendingAuths.delete(nonce);
      }
    }

    return {
      codes: codesResult.changes,
      tokens: tokensResult.changes,
    };
  }

  // --- Private helpers ---

  private issueTokenPair(
    clientId: string,
    scopes: string[],
    resource?: string,
    principalId?: string,
  ): OAuthTokens {
    const now = nowUTC();
    const nowSecs = Math.floor(Date.now() / 1000);

    const accessToken = randomBytes(32).toString("hex");
    const refreshToken = randomBytes(32).toString("hex");
    const accessTokenHash = hashOpaqueValue(accessToken);
    const refreshTokenHash = hashOpaqueValue(refreshToken);

    const accessExpiresAt = nowSecs + ACCESS_TOKEN_TTL;
    const refreshExpiresAt = nowSecs + REFRESH_TOKEN_TTL;

    const scopesJson = JSON.stringify(scopes);

    const txn = this.db.transaction(() => {
      // Insert refresh token first
      this.db
        .prepare(
          `INSERT INTO oauth_tokens
           (token, token_type, client_id, scopes, resource, expires_at, created_at, principal_id)
           VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?)`,
        )
        .run(refreshTokenHash, clientId, scopesJson, resource ?? null, refreshExpiresAt, now, principalId ?? null);

      // Insert access token linked to refresh token
      this.db
        .prepare(
          `INSERT INTO oauth_tokens
           (token, token_type, client_id, scopes, resource, expires_at, created_at, refresh_token_ref, principal_id)
           VALUES (?, 'access', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          accessTokenHash,
          clientId,
          scopesJson,
          resource ?? null,
          accessExpiresAt,
          now,
          refreshTokenHash,
          principalId ?? null,
        );
    });

    txn();

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: ACCESS_TOKEN_TTL,
      scope: scopes.join(" "),
      refresh_token: refreshToken,
    };
  }
}

// --- Helpers ---

let warnedWrapKeyFallback = false;

function getClientSecretWrapKey(legacyApiKey?: string): Buffer | undefined {
  const dedicatedKey = process.env.MUNIN_OAUTH_CLIENT_SECRET_KEY?.trim();
  const configuredKey = dedicatedKey || legacyApiKey;
  if (!configuredKey) return undefined;
  if (!dedicatedKey && !warnedWrapKeyFallback) {
    warnedWrapKeyFallback = true;
    console.warn(
      "[oauth] MUNIN_OAUTH_CLIENT_SECRET_KEY is not set; OAuth client secrets are wrapped with MUNIN_API_KEY. " +
        "Rotating the bearer will then break confidential clients. Set a dedicated key " +
        "(see docs/oauth-wrap-key-rotation.md).",
    );
  }
  return deriveClientSecretWrapKey(configuredKey);
}

/**
 * Derive the AES-256 wrap key from raw key material, hashed exactly as given
 * (byte-identical to the runtime derivation; callers trim where the runtime does).
 */
export function deriveClientSecretWrapKey(rawKey: string): Buffer {
  return createHash("sha256").update(rawKey).digest();
}

export interface RewrapResult {
  total: number;
  rewrapped: number;
  alreadyOnNewKey: number;
  plaintextSkipped: number;
  dryRun: boolean;
}

/**
 * Re-encrypt every stored confidential client secret from oldKey to newKey in
 * ONE transaction. Idempotent: rows that already decrypt under newKey are left
 * alone. If any row decrypts under neither key, nothing is written and an error
 * naming the client_id (never the secret) is thrown. Each new ciphertext is
 * round-trip verified before commit. Plaintext legacy rows are left for the
 * server's startup upgrade.
 */
export function rewrapClientSecrets(
  db: Database.Database,
  oldKey: Buffer,
  newKey: Buffer,
  options: { dryRun?: boolean; audit?: (result: RewrapResult) => void } = {},
): RewrapResult {
  const dryRun = options.dryRun ?? false;
  if (oldKey.equals(newKey)) {
    throw new Error("Old and new wrap keys are identical; nothing to rotate.");
  }
  const result: RewrapResult = { total: 0, rewrapped: 0, alreadyOnNewKey: 0, plaintextSkipped: 0, dryRun };

  const txn = db.transaction(() => {
    const rows = db
      .prepare("SELECT client_id, client_secret FROM oauth_clients WHERE client_secret IS NOT NULL")
      .all() as Array<{ client_id: string; client_secret: string }>;
    result.total = rows.length;
    for (const row of rows) {
      if (!isEncryptedClientSecret(row.client_secret)) {
        result.plaintextSkipped++;
        continue;
      }
      let plaintext: string;
      try {
        plaintext = decryptClientSecret(row.client_secret, oldKey);
      } catch {
        try {
          decryptClientSecret(row.client_secret, newKey);
          result.alreadyOnNewKey++;
          continue;
        } catch {
          throw new Error(
            `Client ${row.client_id}: secret decrypts under neither the old nor the new key. Aborted; no changes written.`,
          );
        }
      }
      const rewrapped = encryptClientSecret(plaintext, newKey);
      if (decryptClientSecret(rewrapped, newKey) !== plaintext) {
        throw new Error(`Client ${row.client_id}: round-trip verification failed. Aborted; no changes written.`);
      }
      if (!dryRun) {
        db.prepare("UPDATE oauth_clients SET client_secret = ?, updated_at = ? WHERE client_id = ?")
          .run(rewrapped, nowUTC(), row.client_id);
      }
      result.rewrapped++;
    }
    if (!dryRun && result.rewrapped > 0) options.audit?.(result);
  });
  // A dry run may hold a read-only connection, which cannot take the write lock.
  if (dryRun) txn.deferred();
  else txn.immediate();
  return result;
}

function isEncryptedClientSecret(value: string): boolean {
  return value.startsWith(CLIENT_SECRET_WRAP_PREFIX);
}

function encryptClientSecret(secret: string, wrapKey?: Buffer): string {
  if (!wrapKey) {
    throw new Error(
      "Confidential OAuth clients require MUNIN_API_KEY or MUNIN_OAUTH_CLIENT_SECRET_KEY so client secrets can be encrypted at rest.",
    );
  }

  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrapKey, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [
    CLIENT_SECRET_WRAP_PREFIX.slice(0, -1),
    iv.toString("base64url"),
    authTag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

function decryptClientSecret(storedSecret: string, wrapKey?: Buffer): string {
  if (!isEncryptedClientSecret(storedSecret)) {
    return storedSecret;
  }

  if (!wrapKey) {
    throw new Error(
      "Encrypted OAuth client secrets require MUNIN_API_KEY or MUNIN_OAUTH_CLIENT_SECRET_KEY to decrypt.",
    );
  }

  const parts = storedSecret.split(":");
  if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") {
    throw new Error("Invalid encrypted OAuth client_secret format");
  }

  const [, , ivEncoded, authTagEncoded, ciphertextEncoded] = parts;
  const decipher = createDecipheriv(
    "aes-256-gcm",
    wrapKey,
    Buffer.from(ivEncoded, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(authTagEncoded, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextEncoded, "base64url")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

function rowToClientInfo(
  row: OAuthClientRow,
  wrapKey?: Buffer,
): OAuthClientInformationFull {
  const metadata = JSON.parse(row.metadata);
  return {
    client_id: row.client_id,
    client_secret: row.client_secret ? decryptClientSecret(row.client_secret, wrapKey) : undefined,
    client_id_issued_at: row.client_id_issued_at ?? undefined,
    client_secret_expires_at: row.client_secret_expires_at ?? undefined,
    // Return as strings, not URL objects. The SDK's authorize handler uses
    // .includes(string) for redirect_uri validation — URL objects never match.
    redirect_uris: JSON.parse(row.redirect_uris) as unknown as URL[],
    client_name: row.client_name ?? undefined,
    client_uri: row.client_uri ? new URL(row.client_uri) : undefined,
    logo_uri: row.logo_uri ? new URL(row.logo_uri) : undefined,
    scope: row.scope ?? undefined,
    token_endpoint_auth_method: row.token_endpoint_auth_method ?? undefined,
    grant_types: JSON.parse(row.grant_types),
    response_types: JSON.parse(row.response_types),
    ...metadata,
  };
}
