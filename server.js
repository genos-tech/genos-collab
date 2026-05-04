import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import pg from "pg";
import jwt from "jsonwebtoken";

const { Pool } = pg;

const PORT = parseInt(process.env.PORT || process.env.COLLAB_PORT || "8891", 10);
const JWT_SECRET = process.env.JWT_SECRET || "your_secret_key";

const pool = new Pool({
  host: process.env.PG_HOST || "pg",
  port: parseInt(process.env.PG_PORT || "5432", 10),
  database: process.env.PG_DATABASE || "chat_app",
  user: process.env.PG_USER || "postgres",
  password: process.env.PG_PASSWORD || "postgres",
});

async function ensureTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS yjs_documents (
      document_name VARCHAR(255) PRIMARY KEY,
      data BYTEA NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
  `);
  console.log("[collab] yjs_documents table ready");
}

const server = new Hocuspocus({
  port: PORT,
  address: "0.0.0.0",

  async onAuthenticate({ token }) {
    if (!token) {
      throw new Error("Authentication required");
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
      return {
        userId: decoded.user_id,
      };
    } catch {
      throw new Error("Invalid or expired token");
    }
  },

  extensions: [
    new Database({
      async fetch({ documentName }) {
        const result = await pool.query(
          "SELECT data FROM yjs_documents WHERE document_name = $1",
          [documentName]
        );
        if (result.rows.length > 0) {
          return new Uint8Array(result.rows[0].data);
        }
        return null;
      },

      async store({ documentName, state }) {
        await pool.query(
          `INSERT INTO yjs_documents (document_name, data, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (document_name)
           DO UPDATE SET data = $2, updated_at = NOW()`,
          [documentName, Buffer.from(state)]
        );
      },
    }),
  ],
});

async function start() {
  await ensureTable();
  await server.listen();
  console.log(`[collab] Hocuspocus server running on port ${PORT}`);
}

start().catch((err) => {
  console.error("[collab] Failed to start:", err);
  process.exit(1);
});
