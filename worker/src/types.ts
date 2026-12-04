export type Env = {
  DB: D1Database;
  ENVIRONMENT: string;
  ADMIN_SECRET: string;
  DISCORD_WEBHOOK_BASE?: string;
};

export type Variables = {
  orgId: string;
};

export type AppType = { Bindings: Env; Variables: Variables };
