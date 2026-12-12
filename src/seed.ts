import { db } from "./db/index.js";
import { projects } from "./db/schema/index.js";

const TEST_PROJECTS = [
  {
    name: "Landcare",
    apiKey: "lc-test-api-key-convohub-2024",
    webhookUrl: null,
  },
];

for (const p of TEST_PROJECTS) {
  const [inserted] = await db
    .insert(projects)
    .values(p)
    .onConflictDoUpdate({ target: projects.apiKey, set: { name: p.name } })
    .returning();

  console.log(`✓ Project: ${inserted.name}`);
  console.log(`  API Key : ${inserted.apiKey}`);
  console.log(`  ID      : ${inserted.id}`);
}

process.exit(0);
