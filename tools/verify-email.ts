/**
 * Marks an account's address as verified in a Dotflowy database.
 *
 * Both runtimes gate sign-in on `user.emailVerified` (worker/auth.ts sets
 * `requireEmailVerification: true`), and neither has a mail transport in these
 * test setups. Clicking the emailed link is equivalent to this one UPDATE.
 *
 *   bun tools/verify-email.ts <db> <email>
 */
import { Database } from "bun:sqlite";

const [file, email] = process.argv.slice(2);
if (!file || !email) {
  console.error("usage: bun tools/verify-email.ts <db> <email>");
  process.exit(2);
}

const db = new Database(file, { create: false });
const result = db
  .prepare("UPDATE user SET emailVerified = 1 WHERE email = ?")
  .run(email);
db.close();

console.log(`emailVerified rows updated: ${result.changes}`);
process.exit(Number(result.changes) === 1 ? 0 : 1);
