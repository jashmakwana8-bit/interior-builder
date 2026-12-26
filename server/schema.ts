import { integer, primaryKey, sqliteTable, text } from "./db";

// Server-side backup of projects (JSON). The editor autosaves locally first;
// this copy lets a project survive a cleared browser on the same account.
export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  data: text("data").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Async 2D-plan reading jobs. Vision takes 30-60s+, longer than a single
// action call can confirm back to the page, so reading runs as a background
// job: start -> background task completes it -> page polls for the result.
// The result is persisted here, so it survives a page reload.
export const planReads = sqliteTable("plan_reads", {
  id: text("id").primaryKey(),
  status: text("status", { enum: ["queued", "running", "done", "error", "cancelled"] }).notNull(),
  stage: text("stage").notNull(),
  imageBase64: text("image_base64").notNull(),
  mimeType: text("mime_type").notNull(),
  result: text("result"),
  error: text("error"),
  imageHash: text("image_hash"),
  meta: text("meta"),
  // Who started the job ("owner" or a pilot id) so an
  // in-progress reading can be resumed after a reload from the server.
  createdBy: text("created_by"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Pilot sign-in sessions (Darshit / Neel). PINs are verified server-side
// only; the client holds an opaque token, stored here as a SHA-256 hash.
export const pilotSessions = sqliteTable("pilot_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Pilot workspaces: projects owned by one pilot user, enforced in actions
// from the session token — never from a client-supplied user id.
export const pilotProjects = sqliteTable("pilot_projects", {
  userId: text("user_id").notNull(),
  id: text("id").notNull(),
  name: text("name").notNull(),
  data: text("data").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (t) => [primaryKey({ columns: [t.userId, t.id] })]);

// Sign-in attempts for rate limiting (per typed name, success or failure).
export const loginAttempts = sqliteTable("login_attempts", {
  id: text("id").primaryKey(),
  nameKey: text("name_key").notNull(),
  success: integer("success").notNull(),
  attemptedAt: integer("attempted_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Legacy demo accounts table (sign-in and creation removed — only the
// two pilot users Darshit / Neel sign in now). The table is kept so
// existing rows are not destroyed; no action reads or writes it.
export const demoAccounts = sqliteTable("demo_accounts", {
  id: text("id").primaryKey(),
  nameKey: text("name_key").notNull().unique(),
  name: text("name").notNull(),
  mobile: text("mobile").notNull().default(""),
  saltB64: text("salt_b64").notNull(),
  hashB64: text("hash_b64").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Imported mesh geometry (GLB/OBJ/FBX/DAE vertex data, base64), owned by
// "owner" or a pilot id, so imported models survive
// reloads and work in a shared copy.
export const meshes = sqliteTable("meshes", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull(),
  data: text("data").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Legacy render settings row. Renders go with the queue only (bridge
// queue, no API key); this table is kept so old rows are not
// destroyed, and any previously saved key is wiped on status read.
export const renderSettings = sqliteTable("render_settings", {
  id: integer("id").primaryKey(),
  // Always "bridge" now (the service queue). Legacy paid modes unused.
  mode: text("mode").notNull().default("bridge"),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  quality: text("quality").notNull(),
  apiKey: text("api_key").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Async image-edit render jobs: scene snapshot + labelled reference
// images + mapping prompt in, photoreal image out. Stepped job:
// render -> vision mistake-check -> at most ONE auto-fix re-render ->
// re-check -> best of the two. Payload (refs+prompt) is cleared once
// the job finishes; snapshot + final image + check result stay for the
// before/after slider and per-project render history (last 12 kept
// per user+project).
export const renderJobs = sqliteTable("render_jobs", {
  id: text("id").primaryKey(),
  // queued/running/error = paid-API stepped job; pending/processing/
  // failed/cancelled/expired = Render queue queue job.
  status: text("status", { enum: ["queued", "running", "done", "error", "pending", "processing", "failed", "cancelled", "expired"] }).notNull(),
  createdBy: text("created_by").notNull(),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  payload: text("payload"),
  resultImage: text("result_image"),
  resultMime: text("result_mime"),
  error: text("error"),
  projectId: text("project_id"),
  projectName: text("project_name"),
  // rendering | checking | fixing | rechecking | done | error
  stage: text("stage"),
  snapshotImage: text("snapshot_image"),
  snapshotMime: text("snapshot_mime"),
  refsMeta: text("refs_meta"),
  cameraMeta: text("camera_meta"),
  attemptImage: text("attempt_image"),
  attemptMime: text("attempt_mime"),
  attemptCheck: text("attempt_check"),
  secondImage: text("second_image"),
  secondMime: text("second_mime"),
  checkResult: text("check_result"),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  sceneSummary: text("scene_summary"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
