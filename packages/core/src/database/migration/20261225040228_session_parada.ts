import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261225040228_session_parada",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_aviso\` (
          \`session_id\` text NOT NULL,
          \`id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`session_aviso_pk\` PRIMARY KEY(\`session_id\`, \`id\`),
          CONSTRAINT \`fk_session_aviso_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_parada\` (
          \`session_id\` text PRIMARY KEY,
          \`corte\` integer NOT NULL,
          \`hora\` integer NOT NULL,
          CONSTRAINT \`fk_session_parada_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
} satisfies DatabaseMigration.Migration
