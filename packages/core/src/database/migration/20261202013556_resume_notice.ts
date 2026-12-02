import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261202013556_resume_notice",
  statements: [`ALTER TABLE \`session_v2\` ADD \`resume_notice\` integer;`],
}

export default migration
