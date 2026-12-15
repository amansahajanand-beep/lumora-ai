import { config } from "./config.js";
import { connectDB, disconnectDB } from "./db.js";
import { seedCatalog } from "./catalog.js";
import { ensureV1Indexes, failStaleTasks } from "./v1/routes.js";
import { createApp } from "./app.js";
import { ensureTokenIndexes } from "./usage.js";

await connectDB();
await seedCatalog();
if (config.mongoUri) { await ensureTokenIndexes(); await ensureV1Indexes(); await failStaleTasks(); }
const app = createApp();

if (!config.mockAi && !config.ailab.apiKey) {
  console.warn("AILAB_API_KEY is not set: generation requests will fail (or set MOCK_AI=true).");
}

if (config.mongoUri && !config.admin.password) console.warn("ADMIN_PASSWORD is not set: the /admin dashboard is disabled.");

const server = app.listen(config.port, () => {
  console.log(`lumora-ai-backend listening on :${config.port}${config.mockAi ? " (MOCK_AI)" : ""}`);
});

const shutdown = () => server.close(async () => { await disconnectDB(); process.exit(0); });
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
