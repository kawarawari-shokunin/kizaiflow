export type Env = {
  DB: D1Database;
  ENVIRONMENT: string;
  ADMIN_SECRET: string;
};

export type Variables = {
  orgId: string;
};

export type AppType = { Bindings: Env; Variables: Variables };
