
import mysql from "mysql2/promise";
import dotenv from "dotenv";

// Load environment variables from .env
dotenv.config();

// Create a reusable MySQL connection pool
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,

  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,

  // Optional TLS for hosted MySQL (TiDB Cloud requires it). Off by
  // default so local MySQL keeps working unchanged. Set DB_SSL=false
  // to force-disable, or DB_SSL_VERIFY=false only if the host's cert
  // chain cannot be verified with the system CA store.
  ...(process.env.DB_SSL === 'true'
    ? {
        ssl: {
          minVersion: 'TLSv1.2',
          rejectUnauthorized: process.env.DB_SSL_VERIFY !== 'false',
        },
      }
    : {}),
});

// Export the pool so other files can use it
export default pool;
