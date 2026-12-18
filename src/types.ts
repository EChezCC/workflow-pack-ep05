export interface KVNamespaceLike {
  get(key: string, type?: "text" | "json"): Promise<any>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  OAUTH_KV: KVNamespaceLike;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN: string;
  OAUTH_CLIENT_ID: string;
  OAUTH_CLIENT_SECRET: string;
  OWNER_PASSPHRASE: string;
  TOKEN_SIGNING_SECRET: string;
}

export interface HandoffMeta {
  path: string;
  sha: string;
  to: string | null;
  from: string | null;
  status: string | null;
  due: string | null;
  doneWhen: string | null;
  created: string | null;
  title: string | null;
}

export interface AccessTokenPayload {
  jti: string;
  sub: string;
  client_id: string;
  scope: string;
  aud: string;
  iat: number;
  exp: number;
}
