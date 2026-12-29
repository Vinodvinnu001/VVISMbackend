
import Database from "better-sqlite3";

const db = new Database("certificate_requests.db");

db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS certificate_requests (
    payment_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    student_name TEXT NOT NULL,
    reg_number TEXT NOT NULL,
    course TEXT NOT NULL,
    batch TEXT NOT NULL,
    applicant_name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    message TEXT NOT NULL,
    file_url TEXT NOT NULL,
    amount INTEGER NOT NULL,
    admin_email_status TEXT DEFAULT 'pending',
    applicant_email_status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

export default db;
